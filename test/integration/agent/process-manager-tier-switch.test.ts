/**
 * @vitest-environment node
 *
 * AgentProcessManager 档位操作在 upstream 后端（默认）下的行为：
 * 档位映射的真相在 app 层 tier-model-store（<PI_APP_CONFIG_DIR>/config.json），
 * 不再向运行时发 get_tier_models / set_tier_models 命令。
 *
 * 环境隔离：PI_APP_CONFIG_DIR / PI_CODING_AGENT_DIR 在模块加载前指向临时目录
 * （vi.hoisted 先于 import 执行），测试不触碰 ~/.pi 下的真实文件。
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, it, expect, vi, beforeEach } from "vitest";

vi.hoisted(() => {
  const root = `/tmp/pi-tier-pm-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  process.env.PI_TIER_PM_TEST_ROOT = root;
  process.env.PI_APP_CONFIG_DIR = `${root}/chat`;
  process.env.PI_CODING_AGENT_DIR = `${root}/agent`;
});

vi.mock("../../../src/server-config", () => ({
  // agentBackend 未设置 → resolveAgentBackend 缺省 upstream → 走 app 层档位存储
  config: {
    piCliPath: "/fake/path/to/cli.js",
    piExtensionsDir: "/fake/path/to/extensions",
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

import type { AgentProcessManager as APM } from "../../../src/shared/agent/process-manager";
import { AgentProcessManager } from "../../../src/shared/agent/process-manager";
import {
  getGlobalTierModelDefaults,
  resetTierModelStoreCachesForTest,
  saveSessionTierModels,
  setGlobalTierModelDefaults,
} from "../../../src/shared/agent/tier-model-store";
import { getSessionTierConfig } from "../../../src/shared/lib/project-config";
import { readFileSync } from "node:fs";

interface ManagedClientShape {
  client: {
    send: ReturnType<typeof vi.fn>;
    setModel: ReturnType<typeof vi.fn>;
  };
  info: {
    sessionId: string;
    projectPath: string;
    sessionPath: string;
    status: string;
    holdEvents: unknown[];
  };
  _activeSessionId: string;
}

interface InternalAPM {
  clients: Map<string, ManagedClientShape>;
}

function internals(manager: APM): InternalAPM {
  return manager as unknown as InternalAPM;
}

class MockRPCServer {
  emitEvent = vi.fn().mockResolvedValue(undefined);
}

function makeManaged(sessionId: string): ManagedClientShape {
  return {
    client: {
      send: vi.fn().mockResolvedValue({ data: { models: {} } }),
      setModel: vi.fn().mockResolvedValue({ provider: "zhipuai", id: "glm-5.1" }),
    },
    info: {
      sessionId,
      projectPath: "/fake/project",
      sessionPath: `/fake/sessions/${sessionId}.jsonl`,
      status: "idle",
      holdEvents: [],
    },
    _activeSessionId: sessionId,
  };
}

function configFilePath(): string {
  return path.join(process.env.PI_APP_CONFIG_DIR ?? "", "config.json");
}

function readRawConfig(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(configFilePath(), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

beforeAll(() => {
  mkdirSync(process.env.PI_APP_CONFIG_DIR ?? "", { recursive: true });
  mkdirSync(process.env.PI_CODING_AGENT_DIR ?? "", { recursive: true });
});

afterAll(() => {
  rmSync(process.env.PI_TIER_PM_TEST_ROOT ?? "", { recursive: true, force: true });
});

describe("AgentProcessManager.switchTier (upstream backend, app-layer tier store)", () => {
  let manager: APM;

  beforeEach(() => {
    vi.clearAllMocks();
    resetTierModelStoreCachesForTest();
    writeFileSync(configFilePath(), "{}\n", "utf-8");
    // load() 会把无用户数据的 config.json 回退到 .bak，重置时必须一并清掉
    rmSync(`${configFilePath()}.bak`, { force: true });
    manager = new AgentProcessManager(
      new MockRPCServer() as unknown as Parameters<typeof AgentProcessManager>[0],
    );
  });

  it("resolves tier model mapping from the app store before calling setModel", async () => {
    await saveSessionTierModels("sess-1", {
      fast: "zhipuai/glm-4.5-air",
      pro: "zhipuai/glm-5.1",
      max: "zhipuai/glm-5.1-thinking",
    });
    internals(manager).clients.set("sess-1", makeManaged("sess-1"));

    await expect(manager.switchTier("sess-1", "pro")).resolves.toEqual({
      provider: "zhipuai",
      id: "glm-5.1",
      tier: "pro",
    });

    expect(internals(manager).clients.get("sess-1")?.client.setModel).toHaveBeenCalledWith(
      "zhipuai",
      "glm-5.1",
    );
    // 映射来自 app 层存储，不再向运行时查询档位
    expect(internals(manager).clients.get("sess-1")?.client.send).not.toHaveBeenCalledWith({
      type: "get_tier_models",
    });
    // switch 成功后选中档位记录在该会话的覆盖里
    expect((await getSessionTierConfig("sess-1"))?.selectedTier).toBe("pro");
  });

  it("rejects missing tier config without calling setModel", async () => {
    internals(manager).clients.set("sess-1", makeManaged("sess-1"));

    await expect(manager.switchTier("sess-1", "pro")).rejects.toThrow(
      'Tier "pro" is not configured',
    );

    expect(internals(manager).clients.get("sess-1")?.client.setModel).not.toHaveBeenCalled();
    expect((await getSessionTierConfig("sess-1"))?.selectedTier).toBeUndefined();
  });

  it("rejects malformed tier mapping without calling setModel", async () => {
    await saveSessionTierModels("sess-1", { pro: "pro" });
    internals(manager).clients.set("sess-1", makeManaged("sess-1"));

    await expect(manager.switchTier("sess-1", "pro")).rejects.toThrow(
      "Invalid tier model mapping: pro -> pro",
    );

    expect(internals(manager).clients.get("sess-1")?.client.setModel).not.toHaveBeenCalled();
  });

  it("rejects invalid tiers before reading model config", async () => {
    await saveSessionTierModels("sess-1", { pro: "zhipuai/glm-5.1" });
    internals(manager).clients.set("sess-1", makeManaged("sess-1"));

    await expect(manager.switchTier("sess-1", "slow" as never)).rejects.toThrow(
      'Invalid tier "slow". Valid tiers are: fast, pro, max',
    );

    expect(internals(manager).clients.get("sess-1")?.client.send).not.toHaveBeenCalled();
    expect(internals(manager).clients.get("sess-1")?.client.setModel).not.toHaveBeenCalled();
  });

  it("falls back to global defaults when the session has no override", async () => {
    await setGlobalTierModelDefaults({ pro: "zhipuai/glm-5.1" });
    internals(manager).clients.set("sess-1", makeManaged("sess-1"));

    await expect(manager.switchTier("sess-1", "pro")).resolves.toEqual({
      provider: "zhipuai",
      id: "glm-5.1",
      tier: "pro",
    });
    expect(internals(manager).clients.get("sess-1")?.client.setModel).toHaveBeenCalledWith(
      "zhipuai",
      "glm-5.1",
    );
  });
});

describe("AgentProcessManager tier models RPC (upstream backend)", () => {
  let manager: APM;

  beforeEach(() => {
    vi.clearAllMocks();
    resetTierModelStoreCachesForTest();
    writeFileSync(configFilePath(), "{}\n", "utf-8");
    // load() 会把无用户数据的 config.json 回退到 .bak，重置时必须一并清掉
    rmSync(`${configFilePath()}.bak`, { force: true });
    manager = new AgentProcessManager(
      new MockRPCServer() as unknown as Parameters<typeof AgentProcessManager>[0],
    );
  });

  it("getTierModels prefers the session override over global defaults", async () => {
    await setGlobalTierModelDefaults({ pro: "global/pro-model" });
    await saveSessionTierModels("sess-1", { pro: "session/pro-model" });

    await expect(manager.getTierModels("sess-1")).resolves.toEqual({
      models: { pro: "session/pro-model" },
    });
    // 没有覆盖的会话读到全局默认
    await expect(manager.getTierModels("sess-other")).resolves.toEqual({
      models: { pro: "global/pro-model" },
    });
  });

  it("setTierModels persists to the app config and seeds global defaults once", async () => {
    internals(manager).clients.set("sess-1", makeManaged("sess-1"));

    await expect(manager.setTierModels("sess-1", { pro: "zhipuai/glm-5.1" })).resolves.toEqual({
      ok: true,
    });

    expect(await getGlobalTierModelDefaults()).toEqual({ pro: "zhipuai/glm-5.1" });
    expect(await getSessionTierConfig("sess-1")).toEqual({
      models: { pro: "zhipuai/glm-5.1" },
    });
    expect(readRawConfig().sessionTierConfigs).toBeDefined();

    // 全局默认已存在 → 后续会话保存绝不覆盖全局
    internals(manager).clients.set("sess-2", makeManaged("sess-2"));
    await manager.setTierModels("sess-2", { pro: "other/model" });
    expect(await getGlobalTierModelDefaults()).toEqual({ pro: "zhipuai/glm-5.1" });
    expect(await getSessionTierConfig("sess-2")).toEqual({ models: { pro: "other/model" } });
  });

  it("setGlobalTierModels writes global defaults without touching session overrides", async () => {
    await saveSessionTierModels("sess-1", { pro: "session/pro" });

    await expect(
      manager.setGlobalTierModels("sess-1", { pro: "new/global" }),
    ).resolves.toEqual({ ok: true });

    expect(await getGlobalTierModelDefaults()).toEqual({ pro: "new/global" });
    expect(await getSessionTierConfig("sess-1")).toEqual({ models: { pro: "session/pro" } });
  });

  it("setGlobalTierModels keeps the ion runtime path when the backend is ion", async () => {
    const { config } = (await import("../../../src/server-config")) as {
      config: Record<string, unknown>;
    };
    config.agentBackend = "ion";
    try {
      const managed = makeManaged("sess-1");
      internals(manager).clients.set("sess-1", managed);

      await expect(
        manager.setGlobalTierModels("sess-1", { pro: "ion/global" }),
      ).resolves.toEqual({ ok: true });

      // ion：仍走运行时 set_tier_models 命令，不写 app 层全局键
      expect(managed.client.send).toHaveBeenCalledWith({
        type: "set_tier_models",
        models: { pro: "ion/global" },
      });
      expect(readRawConfig().tierModels).toBeUndefined();
    } finally {
      delete config.agentBackend;
    }
  });
});

describe("AgentProcessManager model name resolution (upstream backend)", () => {
  let manager: APM;

  beforeEach(() => {
    vi.clearAllMocks();
    resetTierModelStoreCachesForTest();
    writeFileSync(configFilePath(), "{}\n", "utf-8");
    // load() 会把无用户数据的 config.json 回退到 .bak，重置时必须一并清掉
    rmSync(`${configFilePath()}.bak`, { force: true });
    manager = new AgentProcessManager(
      new MockRPCServer() as unknown as Parameters<typeof AgentProcessManager>[0],
    );
  });

  it("resolves delegate model aliases from the source session app-tier override", async () => {
    await saveSessionTierModels("parent", { pro: "zhipuai/glm-5.1" });
    internals(manager).clients.set("parent", makeManaged("parent"));

    await expect(
      manager.resolveModelName("pro", {
        parentSessionId: "parent",
        projectPath: "/target/project",
      }),
    ).resolves.toEqual({ provider: "zhipuai", modelId: "glm-5.1" });

    expect(internals(manager).clients.get("parent")?.client.send).not.toHaveBeenCalledWith({
      type: "get_tier_models",
    });
  });

  it("sets model from uppercase tier aliases through the shared model path", async () => {
    await saveSessionTierModels("parent", { pro: "zhipuai/glm-5.1" });
    internals(manager).clients.set("parent", makeManaged("parent"));
    const child = makeManaged("child");
    internals(manager).clients.set("child", child);

    await expect(
      manager.setModelFromName("child", "PRO", {
        parentSessionId: "parent",
        projectPath: "/target/project",
      }),
    ).resolves.toEqual({ provider: "zhipuai", id: "glm-5.1" });

    expect(child.client.setModel).toHaveBeenCalledWith("zhipuai", "glm-5.1");
  });
});
