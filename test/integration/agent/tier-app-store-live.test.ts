/**
 * @vitest-environment node
 *
 * app 层档位存储 × 真实上游 CLI 集成测试：
 * app 层设映射（agent.setTierModels 的实现路径）→ manager.switchTier →
 * 真实上游 CLI 的当前模型确实变了（经 getState() 断言），并核对选中档位
 * 落在 app 配置里。
 *
 * 真实 CLI（@earendil-works/pi-coding-agent dist/cli.js）+ mock 模型服务 +
 * 隔离 PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR。上游包不可达时整文件跳过。
 * 完全离线（mock 模型走本地 127.0.0.1），不消耗 token。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI);

// 模块加载前把 app 配置 / agent 目录指到临时根（跳过时不创建目录）。
// 路径是纯字符串拼接，无 IO。
const testRoot = UPSTREAM_AVAILABLE ? mkdtempSync(path.join(tmpdir(), "pi-tier-app-live-")) : "";
const appConfigDir = path.join(testRoot, "chat");
const agentDir = path.join(testRoot, "agent");
const projectPath = path.join(testRoot, "project");

vi.mock("../../../src/server-config", () => ({
  config: {
    agentBackend: "upstream",
    piCliPath: UPSTREAM_CLI,
    piExtensionsDir: path.join(testRoot, "no-extensions"),
  },
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

type ProcessManagerModule = typeof import("../../../src/shared/agent/process-manager");
type TierStoreModule = typeof import("../../../src/shared/agent/tier-model-store");
type ProjectConfigModule = typeof import("../../../src/shared/lib/project-config");

interface ManagedClientShape {
  client: unknown;
  info: Record<string, unknown>;
  unsubscribe: () => void;
  _activeSessionId: string;
  lastActiveAt: number;
  activeBackgroundTools: Set<string>;
}

interface InternalAPM {
  clients: Map<string, ManagedClientShape>;
  sessionPaths: Map<string, string>;
}

const SESSION_ID = "tier-live-sess";

describe.skipIf(!UPSTREAM_AVAILABLE)("app 层档位存储 × 真实上游 CLI", () => {
  let managerModule: ProcessManagerModule;
  let store: TierStoreModule;
  let projectConfig: ProjectConfigModule;
  let manager: import("../../../src/shared/agent/process-manager").AgentProcessManager;
  let upstreamClient: import("../../../src/shared/agent/upstream-backend/upstream-rpc-client").UpstreamRpcClient;
  let sessionPath = "";
  let mock: { baseUrl: string; close: () => Promise<void> };

  beforeAll(async () => {
    const mockModule = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/pi-contract/mock-model-server.mjs")).href
    )) as { startMockModelServer: () => Promise<typeof mock> };
    mock = await mockModule.startMockModelServer();

    mkdirSync(appConfigDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(projectPath, { recursive: true });
    process.env.PI_APP_CONFIG_DIR = appConfigDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(path.join(appConfigDir, "config.json"), "{}\n", "utf-8");
    writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf-8");
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: mock.baseUrl,
            apiKey: "mock-key",
            api: "openai-completions",
            models: [
              {
                id: "mock-1",
                name: "Mock Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 8192,
              },
            ],
          },
        },
      }),
      "utf-8",
    );
    const sessionsDir = path.join(agentDir, "sessions", "--bucket--");
    mkdirSync(sessionsDir, { recursive: true });
    sessionPath = path.join(sessionsDir, `${SESSION_ID}.jsonl`);
    writeFileSync(
      sessionPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: SESSION_ID,
        timestamp: new Date().toISOString(),
        cwd: projectPath,
      })}\n`,
      "utf-8",
    );

    const { UpstreamRpcClient, asRpcClientAPI } =
      await import("../../../src/shared/agent/upstream-backend/upstream-rpc-client");
    upstreamClient = new UpstreamRpcClient({
      cliPath: UPSTREAM_CLI,
      cwd: projectPath,
      sessionPath,
      env: isolatedCliEnv(testRoot, agentDir),
      readyTimeoutMs: 90_000,
    });
    await upstreamClient.start();

    managerModule = await import("../../../src/shared/agent/process-manager");
    store = await import("../../../src/shared/agent/tier-model-store");
    projectConfig = await import("../../../src/shared/lib/project-config");
    manager = new managerModule.AgentProcessManager({
      emitEvent: async () => {},
    } as unknown as Parameters<typeof managerModule.AgentProcessManager>[0]);

    // 把真实 upstream client 注入 manager 的会话表：档位解析走 app 层存储，
    // setModel / getState 走真实 CLI 子进程。
    const internals = manager as unknown as InternalAPM;
    internals.clients.set(SESSION_ID, {
      client: asRpcClientAPI(upstreamClient),
      info: {
        sessionId: SESSION_ID,
        projectPath,
        sessionPath,
        status: "idle",
        holdEvents: [],
      },
      unsubscribe: () => {},
      _activeSessionId: SESSION_ID,
      lastActiveAt: Date.now(),
      activeBackgroundTools: new Set<string>(),
    });
    internals.sessionPaths.set(SESSION_ID, sessionPath);
  }, 120_000);

  afterAll(async () => {
    await upstreamClient?.stop().catch(() => {});
    await mock?.close().catch(() => {});
    rmSync(testRoot, { recursive: true, force: true });
  }, 30_000);

  it("app 层设映射 → switchTier → CLI 当前模型确实变了", async () => {
    // 1. app 层保存映射（前端 saveTierModelsForSession 走的同一 RPC 实现）
    await expect(manager.setTierModels(SESSION_ID, { pro: "mock/mock-1" })).resolves.toEqual({
      ok: true,
    });

    // 首次保存播种全局默认一次，同时会话保留自己的覆盖
    const rawConfig = JSON.parse(
      readFileSync(path.join(appConfigDir, "config.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(rawConfig.tierModels).toEqual({ pro: "mock/mock-1" });
    expect(await projectConfig.getSessionTierConfig(SESSION_ID)).toEqual({
      models: { pro: "mock/mock-1" },
    });

    // 2. 切换档位：app 层解析映射 → 真实 CLI set_model
    await expect(manager.switchTier(SESSION_ID, "pro")).resolves.toEqual({
      provider: "mock",
      id: "mock-1",
      tier: "pro",
    });

    // 3. 选中档位记录在 app 配置
    expect((await projectConfig.getSessionTierConfig(SESSION_ID))?.selectedTier).toBe("pro");

    // 4. 真实 CLI 的当前模型确实变了（经 getState 断言）
    const state = (await upstreamClient.getState()) as {
      model?: { provider?: string; id?: string };
    };
    expect(state.model?.provider).toBe("mock");
    expect(state.model?.id).toBe("mock-1");
  }, 60_000);

  it("映射缺档位时 switchTier 返回明确错误且不改 CLI 模型", async () => {
    await expect(manager.switchTier(SESSION_ID, "max")).rejects.toThrow(
      'Tier "max" is not configured',
    );
    const state = (await upstreamClient.getState()) as {
      model?: { provider?: string; id?: string };
    };
    expect(state.model?.id).toBe("mock-1");
  }, 60_000);

  it("全局默认保存（agent.setGlobalTierModels 路径）写 app 配置且不影响会话覆盖", async () => {
    await expect(
      manager.setGlobalTierModels(SESSION_ID, { pro: "mock/mock-1", fast: "mock/mock-1" }),
    ).resolves.toEqual({ ok: true });

    expect(await store.getGlobalTierModelDefaults()).toEqual({
      pro: "mock/mock-1",
      fast: "mock/mock-1",
    });
    expect(await projectConfig.getSessionTierConfig(SESSION_ID)).toEqual({
      models: { pro: "mock/mock-1" },
      selectedTier: "pro",
    });
  }, 30_000);
});
