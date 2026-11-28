/**
 * @vitest-environment node
 *
 * app 层档位存储契约测试（对应 docs/architecture/model-tier-scope-contract.md
 * 的 Test Expectations）：
 *  - 会话覆盖在刷新后仍在（config.json 落盘）；
 *  - 全局默认已存在时不被会话保存覆盖；
 *  - 全局默认为空时首次会话保存播种一次；
 *  - 新会话 / fork 复制来源会话的覆盖；
 *  - 没有暴露任何 project 级档位 API；
 *  - fork 时代的全局默认与会话 JSONL 条目能被一次性导入。
 *
 * 环境隔离：PI_APP_CONFIG_DIR / PI_CODING_AGENT_DIR 在模块加载前指向临时目录，
 * 测试不触碰 ~/.pi 下的真实文件。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// 模块在 beforeAll 里动态加载：project-config 的 CONFIG_DIR 在 import 时解析
// PI_APP_CONFIG_DIR，必须先把环境变量指到临时目录。
type TierStore = typeof import("../../../src/shared/agent/tier-model-store");
type ProjectConfig = typeof import("../../../src/shared/lib/project-config");

let store: TierStore;
let projectConfig: ProjectConfig;
let root = "";
let configDir = "";
let agentDir = "";

function configFilePath(): string {
  return path.join(configDir, "config.json");
}

function writeRawConfig(raw: Record<string, unknown>): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configFilePath(), JSON.stringify(raw, null, 2), "utf-8");
}

function resetAppState(): void {
  writeRawConfig({});
  // load() 把"无用户数据"的 config.json 当损坏回退到 .bak，重置时必须一并清掉
  rmSync(`${configFilePath()}.bak`, { force: true });
  try {
    rmSync(path.join(agentDir, "settings.json"), { force: true });
  } catch {
    // agentDir 下没有 settings.json 时忽略
  }
  store.resetTierModelStoreCachesForTest();
}

function writeForkSettings(settings: Record<string, unknown>): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings, null, 2), "utf-8");
}

function makeSessionFile(entries: Array<Record<string, unknown>>): string {
  const dir = path.join(root, "sessions", `bucket-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const sessionPath = path.join(dir, "session.jsonl");
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "legacy-session",
      timestamp: new Date().toISOString(),
      cwd: root,
    }),
    ...entries.map((entry) => JSON.stringify(entry)),
  ];
  writeFileSync(sessionPath, lines.join("\n") + "\n", "utf-8");
  return sessionPath;
}

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "tier-model-store-test-"));
  configDir = path.join(root, "chat");
  agentDir = path.join(root, "agent");
  process.env.PI_APP_CONFIG_DIR = configDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mkdirSync(configDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  store = await import("../../../src/shared/agent/tier-model-store");
  projectConfig = await import("../../../src/shared/lib/project-config");
  writeRawConfig({});
});

afterEach(() => {
  resetAppState();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("tier-model-store（app 层档位存储）", () => {
  it("会话覆盖保存后刷新仍在（config.json 落盘，重读一致）", async () => {
    await store.saveSessionTierModels("sess-1", { pro: "zhipuai/glm-5.1" });

    // 模拟刷新：全新读取（每次调用都从磁盘 load）
    expect(await store.getEffectiveTierModels("sess-1")).toEqual({ pro: "zhipuai/glm-5.1" });
    const raw = JSON.parse(readFileSync(configFilePath(), "utf8")) as Record<string, unknown>;
    expect(raw.sessionTierConfigs).toEqual({
      "sess-1": { models: { pro: "zhipuai/glm-5.1" } },
    });
  });

  it("全局默认已存在时，会话保存不覆盖全局默认", async () => {
    await store.setGlobalTierModelDefaults({ pro: "global/pro", max: "global/max" });
    await store.saveSessionTierModels("sess-1", { pro: "session/pro" });

    expect(await store.getGlobalTierModelDefaults()).toEqual({
      pro: "global/pro",
      max: "global/max",
    });
    expect(await store.getEffectiveTierModels("sess-1")).toEqual({ pro: "session/pro" });
    // 没碰过的会话继续用全局默认
    expect(await store.getEffectiveTierModels("sess-other")).toEqual({
      pro: "global/pro",
      max: "global/max",
    });
  });

  it("全局默认为空时首次会话保存播种一次，之后不再跟随", async () => {
    await store.saveSessionTierModels("sess-first", { pro: "first/pro" });

    // 播种了全局默认
    expect(await store.getGlobalTierModelDefaults()).toEqual({ pro: "first/pro" });
    // 播种保存本身也是一次会话保存：会话保留自己的覆盖
    expect(await projectConfig.getSessionTierConfig("sess-first")).toEqual({
      models: { pro: "first/pro" },
    });

    // 第二个会话保存不再改变全局默认
    await store.saveSessionTierModels("sess-second", { pro: "second/pro" });
    expect(await store.getGlobalTierModelDefaults()).toEqual({ pro: "first/pro" });
    expect(await store.getEffectiveTierModels("sess-second")).toEqual({ pro: "second/pro" });
  });

  it("fork 复制：目标会话得到自己的覆盖条目（复制的是会话覆盖，不是项目设置）", async () => {
    // 先有一个与来源不同的全局默认，来源覆盖才是一条真实条目
    await store.setGlobalTierModelDefaults({ pro: "global/pro" });
    await store.saveSessionTierModels("source", { pro: "source/pro", max: "source/max" });
    await store.recordSessionTierSelection("source", "max");

    // 前端 fork 流程的等价调用：把来源覆盖写到目标 sessionId
    await store.saveSessionTierModels("fork-target", { pro: "source/pro", max: "source/max" });
    await store.recordSessionTierSelection("fork-target", "max");

    expect(await store.getEffectiveTierModels("fork-target")).toEqual({
      pro: "source/pro",
      max: "source/max",
    });
    expect(await projectConfig.getSessionTierConfig("fork-target")).toEqual({
      models: { pro: "source/pro", max: "source/max" },
      selectedTier: "max",
    });
    // 来源会话不受影响
    expect(await projectConfig.getSessionTierConfig("source")).toEqual({
      models: { pro: "source/pro", max: "source/max" },
      selectedTier: "max",
    });
  });

  it("没有暴露任何 project 级档位 API 或按项目分组的键", async () => {
    const exportedKeys = Object.keys(store);
    expect(exportedKeys.some((key) => /project/i.test(key))).toBe(false);

    await store.saveSessionTierModels("sess-1", { pro: "p" });
    const raw = JSON.parse(readFileSync(configFilePath(), "utf8")) as Record<string, unknown>;
    expect(Object.keys(raw).some((key) => /projectTier|tierByProject/i.test(key))).toBe(false);
  });

  it("水化式回写（与生效映射相同）不为会话创建条目", async () => {
    await store.setGlobalTierModelDefaults({ pro: "global/pro" });
    await store.saveSessionTierModels("sess-1", { pro: "global/pro" });

    expect(await projectConfig.getSessionTierConfig("sess-1")).toBeNull();
    expect(await store.getEffectiveTierModels("sess-1")).toEqual({ pro: "global/pro" });
  });

  it("保存 → 立即读取的序列能看到新映射（无缓存需要失效）", async () => {
    await store.setGlobalTierModelDefaults({ pro: "old/model" });
    await store.saveSessionTierModels("sess-1", { pro: "new/model" });
    expect(await store.getEffectiveTierModels("sess-1")).toEqual({ pro: "new/model" });
  });

  it("只记录选中档位的条目让映射继续回退到全局默认", async () => {
    await store.setGlobalTierModelDefaults({ pro: "global/pro" });
    await store.recordSessionTierSelection("sess-1", "pro");

    const snapshot = await store.loadSessionTierConfigSnapshot("sess-1", "");
    expect(snapshot).toEqual({ tierModels: {}, currentTier: "pro", currentModel: null });
    expect(await store.getEffectiveTierModels("sess-1")).toEqual({ pro: "global/pro" });
  });
});

describe("tier-model-store（fork 时代一次性导入）", () => {
  it("全局默认：app 配置没有 tierModels 键时从 fork settings.json 导入一次", async () => {
    writeForkSettings({ tierModels: { fast: "fork/fast", pro: "fork/pro" } });

    expect(await store.getGlobalTierModelDefaults()).toEqual({
      fast: "fork/fast",
      pro: "fork/pro",
    });

    // 导入后以 app 配置为准（键已写入），且不回写运行时设置
    const raw = JSON.parse(readFileSync(configFilePath(), "utf8")) as Record<string, unknown>;
    expect(raw.tierModels).toEqual({ fast: "fork/fast", pro: "fork/pro" });
    expect(
      JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8") as string),
    ).toEqual({ tierModels: { fast: "fork/fast", pro: "fork/pro" } });

    // 运行时设置被清掉后，app 配置仍然是真相
    writeForkSettings({});
    expect(await store.getGlobalTierModelDefaults()).toEqual({
      fast: "fork/fast",
      pro: "fork/pro",
    });
  });

  it("fork settings 没有 tierModels 时不导入，app 配置保持未初始化", async () => {
    writeForkSettings({ other: 1 });
    expect(await store.getGlobalTierModelDefaults()).toEqual({});
    const raw = JSON.parse(readFileSync(configFilePath(), "utf8")) as Record<string, unknown>;
    expect(raw.tierModels).toBeUndefined();
  });

  it("会话覆盖：app 没有条目时从会话 JSONL 最后一条 session_tier_config 导入", async () => {
    writeForkSettings({ tierModels: { pro: "fork/pro" } });
    const sessionPath = makeSessionFile([
      {
        type: "session_tier_config",
        id: "t1",
        tierModels: { pro: "old/entry" },
        currentTier: "fast",
        currentModel: { provider: "old", id: "entry" },
      },
      {
        type: "session_tier_config",
        id: "t2",
        tierModels: { pro: "fork/session-pro", max: "fork/session-max" },
        currentTier: "pro",
        currentModel: { provider: "fork", id: "session" },
      },
    ]);

    const snapshot = await store.loadSessionTierConfigSnapshot("legacy-sess", sessionPath);
    // 最后一条生效
    expect(snapshot).toEqual({
      tierModels: { pro: "fork/session-pro", max: "fork/session-max" },
      currentTier: "pro",
      currentModel: null,
    });
    // 导入落到 app 配置，以 app 配置为准
    expect(await projectConfig.getSessionTierConfig("legacy-sess")).toEqual({
      models: { pro: "fork/session-pro", max: "fork/session-max" },
      selectedTier: "pro",
    });
    // 导入生效映射用的是会话覆盖，不是全局默认
    expect(await store.getEffectiveTierModels("legacy-sess")).toEqual({
      pro: "fork/session-pro",
      max: "fork/session-max",
    });
    // 运行时设置不被回写
    expect(
      JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8") as string),
    ).toEqual({ tierModels: { pro: "fork/pro" } });
  });

  it("导入发生一次后以 app 配置为准（JSONL 文件移除后仍读到导入值）", async () => {
    // 预置一条全局默认，避免"删掉唯一条目后 config 里没有用户数据"触发备份回退
    // （真实 app 里 recentProjects 等字段天然保证 hasUserData 为真）
    await store.setGlobalTierModelDefaults({ fast: "seed/fast" });

    const sessionPath = makeSessionFile([
      { type: "session_tier_config", id: "t1", tierModels: { pro: "legacy/pro" } },
    ]);
    expect(await store.getOrImportSessionTierConfig("once-sess", sessionPath)).toEqual({
      models: { pro: "legacy/pro" },
    });

    // JSONL 移除后再读：app 配置里的导入条目仍是真相
    rmSync(sessionPath, { force: true });
    expect(await store.getOrImportSessionTierConfig("once-sess", sessionPath)).toEqual({
      models: { pro: "legacy/pro" },
    });

    // 每进程只尝试一次 JSONL 兜底：app 条目被删后不会再从（已不存在的）JSONL 重新导入
    await projectConfig.updateSessionTierConfig("once-sess", () => null);
    expect(await store.getOrImportSessionTierConfig("once-sess", sessionPath)).toBeNull();
    expect(await store.getEffectiveTierModels("once-sess", sessionPath)).toEqual({
      fast: "seed/fast",
    });
  });

  it("JSONL 里没有档位条目或条目为空时按没有处理", async () => {
    const emptyPath = makeSessionFile([{ type: "message", id: "m1" }]);
    expect(await store.getOrImportSessionTierConfig("no-entry-sess", emptyPath)).toBeNull();

    const blankPath = makeSessionFile([
      { type: "session_tier_config", id: "t1", tierModels: {}, currentTier: null },
    ]);
    expect(await store.getOrImportSessionTierConfig("blank-sess", blankPath)).toBeNull();
  });

  it("JSONL 损坏行被跳过，不阻断导入", async () => {
    const dir = path.join(root, "sessions", "broken");
    mkdirSync(dir, { recursive: true });
    const sessionPath = path.join(dir, "session.jsonl");
    writeFileSync(
      sessionPath,
      [
        "{not json",
        JSON.stringify({ type: "session_tier_config", id: "t1", tierModels: { pro: "ok/pro" } }),
      ].join("\n") + "\n",
      "utf-8",
    );
    expect(await store.getOrImportSessionTierConfig("broken-sess", sessionPath)).toEqual({
      models: { pro: "ok/pro" },
    });
  });

  it("不存在的会话文件按没有处理", async () => {
    expect(
      await store.getOrImportSessionTierConfig("missing-sess", path.join(root, "nope.jsonl")),
    ).toBeNull();
    expect(existsSync(path.join(root, "nope.jsonl"))).toBe(false);
  });
});
