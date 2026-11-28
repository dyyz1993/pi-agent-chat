/**
 * @vitest-environment node
 *
 * fd3 桥集成测试：真实上游 CLI（@earendil-works/pi-coding-agent dist/cli.js）
 * + 第 4 根 stdio 管道 + 探针扩展（test/fixtures/extensions/bridge-probe）+
 * mock 模型服务 + 隔离 PI_CODING_AGENT_DIR，验证：
 *  - channel("probe") 的 call/asyncEcho/fail（fork 语义：fail 不回包，按超时结束）；
 *  - onReceive 收到 agent-ended push；
 *  - getChannelCapabilities 以 hello 集合为准（probe 可用、file-review 不可用）；
 *  - dirs 返回的数据目录前缀等于隔离 agent dir；
 *  - 不加载探针扩展时：call 拒绝、probe 不可用、CLI 正常工作；
 *  - 结束按 PID 清理，SIGKILL 兜底，无残留子进程。
 *
 * 上游包不可达时整文件跳过。完全离线（mock 模型走本地 127.0.0.1），不消耗 token。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const PROBE_ENTRY = path.join(repoRoot, "test/fixtures/extensions/bridge-probe/index.ts");
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI) && existsSync(PROBE_ENTRY);

interface MockModelServer {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-bridge-live-${label}-`));
  workDirs.push(dir);
  return dir;
}

function makeAgentDir(root: string, mockBaseUrl: string): string {
  const agentDir = path.join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: mockBaseUrl,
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
  );
  return agentDir;
}

function makeSessionFile(root: string, projectPath: string): string {
  // 与 app 真实布局一致：session 落在 <agentDir>/sessions/<bucket>/ 下，
  // 这样扩展的 sessionDataDir 前缀才是隔离 agent dir
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: `bridge-it-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
}

function trackClient(client: UpstreamRpcClient): number {
  const pid = client.getProcessSnapshot().pid;
  if (pid) spawnedPids.push(pid);
  return pid ?? 0;
}

async function stopClientHard(client: UpstreamRpcClient): Promise<void> {
  await client.stop().catch(() => {});
  const pid = client.getProcessSnapshot().pid;
  if (pid) {
    // SIGKILL 兜底：卡死的扩展进程会忽略 SIGTERM
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

/** hello 通告到达前 call 会以 not available 拒绝：轮询直到可调用或超时。
 *  只对 "not available" 重试（channel 注册前）；attemptTimeoutMs 支持长等待
 *  （UI 请求会阻塞到回答）；超时视为真实结果向上抛。 */
async function callWhenRegistered(
  client: UpstreamRpcClient,
  channel: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 30_000,
  attemptTimeoutMs = 5_000,
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await client.channel(channel).call(method, params, attemptTimeoutMs);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("not available")) throw err;
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** 轮询直到 fn 返回真值或超时。 */
async function waitFor<T>(
  fn: () => T | undefined | null,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * UI 探针需要 fork 形状 ctx（session_start/agent_start 捕获）：查 ctxStatus，
 * 未捕获时 prompt 一轮再轮询（单测过滤单独跑本文件用例时需要）。不产生多余的
 * UI 请求（不用 ask 探测，避免幽灵请求干扰事件断言）。
 */
async function ensureProbeCtx(client: UpstreamRpcClient): Promise<void> {
  const captured = async (): Promise<boolean> => {
    const state = (await callWhenRegistered(client, "probe", "ctxStatus", {})) as {
      captured?: boolean;
    };
    return state.captured === true;
  };
  if (await captured()) return;
  await client.prompt("hello");
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (await captured()) return;
    if (Date.now() > deadline) throw new Error("probe ctx not captured after prompt round");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe.skipIf(!UPSTREAM_AVAILABLE)("upstream fd3 桥 live（真实 CLI + 探针扩展）", () => {
  let mock: MockModelServer;
  let root: string;
  let projectPath: string;
  let agentDir: string;
  let sessionPath: string;
  let client: UpstreamRpcClient;
  let mockModule: { startMockModelServer: () => Promise<MockModelServer> };

  beforeAll(async () => {
    mockModule = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/pi-contract/mock-model-server.mjs")).href
    )) as { startMockModelServer: () => Promise<MockModelServer> };
    mock = await mockModule.startMockModelServer();
    root = makeWorkDir("main");
    projectPath = path.join(root, "project");
    mkdirSync(projectPath, { recursive: true });
    agentDir = makeAgentDir(root, mock.baseUrl);
    sessionPath = makeSessionFile(root, projectPath);
    client = new UpstreamRpcClient({
      cliPath: UPSTREAM_CLI,
      cwd: projectPath,
      sessionPath,
      env: isolatedCliEnv(root, agentDir),
      extraArgs: ["-ne", "-e", PROBE_ENTRY],
      readyTimeoutMs: 90_000,
    });
    await client.start();
    trackClient(client);
  }, 150_000);

  afterAll(async () => {
    await stopClientHard(client);
    await mock?.close().catch(() => {});
    for (const dir of workDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("echo：宿主 call 扩展方法，回包带 servedBy", async () => {
    const result = await callWhenRegistered(client, "probe", "echo", { a: 1 });
    expect(result).toMatchObject({ a: 1, servedBy: "probe" });
  }, 60_000);

  it("asyncEcho：异步处理器回包", async () => {
    const result = await callWhenRegistered(client, "probe", "asyncEcho", { b: 2 });
    expect(result).toMatchObject({ b: 2, servedBy: "probe-async" });
  }, 60_000);

  it("fail：处理器抛错不回包（fork 语义），调用按超时结束", async () => {
    // 先等 probe 注册完成（用 echo 确认），再测 fail
    await callWhenRegistered(client, "probe", "echo", {});
    const started = Date.now();
    await expect(client.channel("probe").call("fail", {}, 1_200)).rejects.toThrow(
      /timed out after 1200ms/,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_100);
  }, 60_000);

  it("onReceive：发一条消息触发 agent_end 后，宿主收到 agent-ended push（同时让 compat 捕获到 ctx）", async () => {
    const received: unknown[] = [];
    const off = client.channel("probe").onReceive((data) => received.push(data));
    const events: Array<{ type?: string }> = [];
    const offEvent = client.onEvent((event) => events.push(event as { type?: string }));
    try {
      await client.prompt("hello");
      const deadline = Date.now() + 60_000;
      for (;;) {
        if (received.some((item) => (item as { type?: string })?.type === "agent-ended")) break;
        if (Date.now() > deadline) {
          throw new Error(
            `timeout waiting for agent-ended push; events: ${events.map((e) => e.type).join(",")}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(events.some((event) => event.type === "agent_end")).toBe(true);
    } finally {
      off();
      offEvent();
    }
  }, 90_000);

  it("dirs：兼容层数据目录前缀等于隔离 agent dir（在事件分发捕获 ctx 之后）", async () => {
    // compat 的数据目录是懒 getter，ctx 由包装过的 on 在事件分发时刷新；
    // 前一条用例已经 prompt 过一轮（session_start/agent_end 均已分发）。
    const dirs = (await callWhenRegistered(client, "probe", "dirs", {})) as Record<string, string>;
    expect(dirs.cwdDataDir.startsWith(agentDir)).toBe(true);
    expect(dirs.projectDataDir.startsWith(agentDir)).toBe(true);
    expect(dirs.sessionDataDir.startsWith(agentDir)).toBe(true);
    expect(dirs.globalDataDir.startsWith(agentDir)).toBe(true);
    // 布局：<agentDir>/{cwd-data,project-data,extensions-data}/<encoded>/<扩展名>
    expect(dirs.cwdDataDir).toContain(`${path.sep}cwd-data${path.sep}`);
    expect(dirs.cwdDataDir.endsWith("bridge-probe")).toBe(true);
    expect(dirs.projectDataDir).toContain(`${path.sep}project-data${path.sep}`);
    expect(dirs.globalDataDir).toContain(`${path.sep}extensions-data${path.sep}`);
    // sessionDataDir 挂在真实 session 目录下：sessions/<bucket>/data/<sessionId>/bridge-probe
    expect(dirs.sessionDataDir).toContain(`${path.sep}data${path.sep}`);
    // 目录已真实创建（fork 语义：首次访问自动创建）
    expect(existsSync(dirs.globalDataDir)).toBe(true);
  }, 60_000);

  it("getChannelCapabilities：probe 可用（registered via bridge）、file-review 不可用", async () => {
    await callWhenRegistered(client, "probe", "echo", {});
    const caps = (await client.getChannelCapabilities()) as {
      backend: string;
      channels: Record<
        string,
        { available: boolean; mappedMethods: number; reason: string | null }
      >;
    };
    expect(caps.backend).toBe("upstream");
    expect(caps.channels["probe"]).toMatchObject({ available: true, mappedMethods: 0 });
    expect(caps.channels["probe"]?.reason).toContain("registered via bridge");
    expect(caps.channels["file-review"]).toMatchObject({
      available: false,
      mappedMethods: 0,
    });
    expect(caps.channels["file-review"]?.reason).toContain(
      "not registered by any loaded extension",
    );
  }, 60_000);

  it("未注册 channel 的 call 以 channel <name> not available 拒绝", async () => {
    await expect(client.channel("file-review").call("review.pending", {}, 2_000)).rejects.toThrow(
      /channel file-review not available/,
    );
  }, 30_000);

  it("桥 UI：ask 触发 extension_ui_request 事件，respondUI 注入回答并回包", async () => {
    const uiEvents: Array<Record<string, unknown>> = [];
    const offEvent = client.onEvent((event) => {
      const raw = event as { type?: string };
      if (raw.type === "extension_ui_request" || raw.type === "extension_ui_resolved") {
        uiEvents.push(event as unknown as Record<string, unknown>);
      }
    });
    try {
      await ensureProbeCtx(client);
      // ask 会阻塞到 UI 回答：per-attempt 超时放宽到 90s，注册等待照旧
      const askCall = callWhenRegistered(client, "probe", "ask", {}, 120_000, 90_000);
      const request = (await waitFor(
        () =>
          uiEvents.find(
            (event) => event.type === "extension_ui_request" && event.method === "askUserQuestion",
          ) as { id?: string } | undefined,
        30_000,
        "askUserQuestion request event",
      )) as { id: string; title?: string; questions?: unknown[]; timeout?: number };
      // 事件形状钉死（兼容层经桥发的载荷）
      expect(request).toMatchObject({
        type: "extension_ui_request",
        method: "askUserQuestion",
        title: "probe ask",
        questions: [
          {
            id: "q1",
            header: "Deploy",
            question: "Deploy to production?",
            options: expect.any(Array),
          },
        ],
        timeout: expect.any(Number),
      });
      // 界面回答（前端 agent.respondUI 的 app 侧入口）
      client.respondUI(request.id, {
        action: "responded",
        answers: { q1: { selected: ["Yes"] } },
      });
      // 探针拿到回答并回包（callOnce 的 90s 内完成）
      // reply 帧按桥契约携带 invokeId（见 bridge.test.ts），用 toMatchObject
      expect(await askCall).toMatchObject({
        answer: { action: "responded", answers: { q1: { selected: ["Yes"] } } },
      });
      // 扩展侧落定后 push resolved；app 不重复发（只允许一条）
      const resolved = await waitFor(
        () =>
          uiEvents.find(
            (event) =>
              event.type === "extension_ui_resolved" &&
              event.id === request.id &&
              event.reason === "responded",
          ),
        15_000,
        "extension_ui_resolved event",
      );
      expect(resolved).toMatchObject({ type: "extension_ui_resolved", id: request.id });
      expect(
        uiEvents.filter(
          (event) => event.type === "extension_ui_resolved" && event.id === request.id,
        ),
      ).toHaveLength(1);
    } finally {
      offEvent();
    }
  }, 180_000);

  it("原生 ctx.ui.confirm：stdout 子协议往返（confirmed / cancelled 两种回答）", async () => {
    const uiEvents: Array<Record<string, unknown>> = [];
    const offEvent = client.onEvent((event) => {
      const raw = event as { type?: string };
      if (raw.type === "extension_ui_request")
        uiEvents.push(event as unknown as Record<string, unknown>);
    });
    try {
      await ensureProbeCtx(client);
      const confirmCall = callWhenRegistered(
        client,
        "probe",
        "confirm",
        { title: "Allow rm -rf?", message: "danger zone" },
        120_000,
        90_000,
      );
      const request = (await waitFor(
        () =>
          uiEvents.find(
            (event) => event.method === "confirm" && event.title === "Allow rm -rf?",
          ) as { id?: string } | undefined,
        30_000,
        "confirm request event",
      )) as { id: string; title?: string; message?: string };
      expect(request).toMatchObject({
        type: "extension_ui_request",
        method: "confirm",
        title: "Allow rm -rf?",
        message: "danger zone",
      });
      client.respondUI(request.id, { confirmed: true });
      expect(await confirmCall).toMatchObject({ confirmed: true });

      // 再来一轮 cancelled 回答：上游 CLI 侧解析为 false
      const confirmCall2 = callWhenRegistered(
        client,
        "probe",
        "confirm",
        { title: "Allow second?", message: "again" },
        120_000,
        90_000,
      );
      const request2 = (await waitFor(
        () =>
          uiEvents.find(
            (event) => event.method === "confirm" && event.title === "Allow second?",
          ) as { id?: string } | undefined,
        30_000,
        "second confirm request event",
      )) as { id: string };
      client.respondUI(request2.id, { cancelled: true });
      expect(await confirmCall2).toMatchObject({ confirmed: false });
    } finally {
      offEvent();
    }
  }, 180_000);

  it("保留 channel __ui 不出现在能力表（hello 集合过滤）", async () => {
    // 前面的 ask 用例已让兼容层 hub 注册过 __ui（hello 通告包含它）
    const caps = (await client.getChannelCapabilities()) as {
      channels: Record<string, { available: boolean }>;
    };
    expect(Object.keys(caps.channels)).not.toContain("__ui");
    expect(caps.channels["probe"]).toMatchObject({ available: true });
  }, 60_000);
});

describe.skipIf(!UPSTREAM_AVAILABLE)("upstream fd3 桥 live（不加载探针扩展）", () => {
  let mock: MockModelServer;
  let root: string;
  let projectPath: string;
  let agentDir: string;
  let client: UpstreamRpcClient;
  let mockModule: { startMockModelServer: () => Promise<MockModelServer> };

  beforeAll(async () => {
    mockModule = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/pi-contract/mock-model-server.mjs")).href
    )) as { startMockModelServer: () => Promise<MockModelServer> };
    mock = await mockModule.startMockModelServer();
    root = makeWorkDir("bare");
    projectPath = path.join(root, "project");
    mkdirSync(projectPath, { recursive: true });
    agentDir = makeAgentDir(root, mock.baseUrl);
    client = new UpstreamRpcClient({
      cliPath: UPSTREAM_CLI,
      cwd: projectPath,
      env: isolatedCliEnv(root, agentDir),
      readyTimeoutMs: 90_000,
    });
    await client.start();
    trackClient(client);
  }, 150_000);

  afterAll(async () => {
    await stopClientHard(client);
    await mock?.close().catch(() => {});
    for (const dir of workDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("CLI 正常工作（get_state 可用），probe call 拒绝，能力表 probe 不可用", async () => {
    const state = (await client.getState()) as { isStreaming?: boolean };
    expect(state.isStreaming).toBe(false);
    await expect(client.channel("probe").call("echo", { a: 1 }, 2_000)).rejects.toThrow(
      /channel probe not available/,
    );
    const caps = (await client.getChannelCapabilities()) as {
      channels: Record<string, { available: boolean }>;
    };
    // probe 不在 app 静态 channel 清单里：无 hello 通告时能力表不收它（或在表内也不可用）
    expect(caps.channels["probe"]?.available ?? false).toBe(false);
    expect(caps.channels["file-review"]?.available).toBe(false);
  }, 60_000);
});

describe("fd3 桥 live 进程清理", () => {
  it("无残留子进程（按 PID 核对）", async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const leftover: number[] = [];
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 0);
        leftover.push(pid);
      } catch {
        // 进程已退出
      }
    }
    expect(leftover).toEqual([]);
  }, 15_000);
});
