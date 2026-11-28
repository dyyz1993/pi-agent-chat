/**
 * @vitest-environment node
 *
 * pi-hooks channel 方法测试（扩展测试工具包 + 内存桥）。
 *
 * 覆盖 fork test/builtin-extensions.test.ts 的 pi-hooks 两条用例
 * （channel 名 `hooks` 注册 / 无配置时 hooks.getLog 返回空 entries），
 * 并补齐 8 个 channel 方法的行为（fork 由 app 侧 RPC 驱动，无单测）：
 * getLog / getConfig / clear / getStatus / setEnabled / skipRule /
 * unskipRule / getSkippedRules。
 *
 * 隔离：HOME 指到临时目录，不读真实 hooks 配置。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import piHooksFactory from "../../../../extensions/pi-hooks/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

const originalHome = process.env.HOME;
let fakeHome = "";
let projectDir = "";
let runtime: ExtensionTestRuntime | undefined;

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), "pi-hooks-chan-home-"));
  process.env.HOME = fakeHome;
  projectDir = mkdtempSync(join(tmpdir(), "pi-hooks-chan-proj-"));
  runtime = createExtensionTestRuntime();
  piHooksFactory(runtime.pi);
});

afterEach(() => {
  process.env.HOME = originalHome;
  runtime?.cleanup();
  runtime = undefined;
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true });
  if (projectDir) rmSync(projectDir, { recursive: true, force: true });
});

describe("pi-hooks channel（fork builtin-extensions 用例）", () => {
  it("registers hooks channel", async () => {
    await runtime!.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      runtime!.createContext({ cwd: projectDir }),
    );
    const hello = await runtime!.host!.waitForFrame((frame) => frame.t === "hello");
    expect(hello.channels).toContain("hooks");
  });

  it("hooks.getLog returns empty entries when no hooks configured", async () => {
    await runtime!.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      runtime!.createContext({ cwd: projectDir }),
    );
    const data = (await runtime!.host!.call("hooks", "hooks.getLog", {})) as {
      entries: unknown[];
    };
    expect(data).toBeDefined();
    expect(Array.isArray(data.entries)).toBe(true);
    expect(data.entries).toHaveLength(0);
  });
});

describe("pi-hooks channel methods", () => {
  function makeCtx() {
    return runtime!.createContext({ cwd: projectDir });
  }

  it("getConfig returns the config snapshot shape (empty in isolated env)", async () => {
    await runtime!.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
    const data = (await runtime!.host!.call("hooks", "hooks.getConfig", {})) as {
      entries: unknown[];
      ruleStats: unknown[];
      totalExecutions: number;
      configSnapshot: {
        runtimeEnabled: boolean;
        skippedRules: unknown[];
        sources: Array<{ path: string; scope: string; exists: boolean; disabled: boolean }>;
        events: unknown[];
      };
    };
    expect(data.entries).toEqual([]);
    expect(data.ruleStats).toEqual([]);
    expect(data.totalExecutions).toBe(0);
    expect(data.configSnapshot.runtimeEnabled).toBe(true);
    expect(data.configSnapshot.skippedRules).toEqual([]);
    expect(data.configSnapshot.events).toEqual([]);
    // sources 覆盖 global/project/local/pi-global/pi-project 五个来源
    // （policy 来源只在设置了 CLAUDE_POLICY_FILE 时出现，隔离环境下不设置），
    // 隔离环境下全部 exists=false
    expect(data.configSnapshot.sources).toHaveLength(5);
    expect(data.configSnapshot.sources.map((s) => s.scope).sort()).toEqual([
      "global",
      "local",
      "pi-global",
      "pi-project",
      "project",
    ]);
    for (const source of data.configSnapshot.sources) {
      expect(source.exists).toBe(false);
      expect(source.disabled).toBe(false);
    }
  });

  it("getStatus / setEnabled toggle the runtime switch", async () => {
    await runtime!.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
    const before = (await runtime!.host!.call("hooks", "hooks.getStatus", {})) as {
      enabled: boolean;
    };
    expect(before.enabled).toBe(true);

    const after = (await runtime!.host!.call("hooks", "hooks.setEnabled", { enabled: false })) as {
      enabled: boolean;
    };
    expect(after.enabled).toBe(false);

    const current = (await runtime!.host!.call("hooks", "hooks.getStatus", {})) as {
      enabled: boolean;
    };
    expect(current.enabled).toBe(false);
    // 还原
    await runtime!.host!.call("hooks", "hooks.setEnabled", { enabled: true });
  });

  it("skipRule / unskipRule / getSkippedRules manage the per-rule skip list", async () => {
    await runtime!.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
    const skipped = (await runtime!.host!.call("hooks", "hooks.getSkippedRules", {})) as {
      skipped: unknown[];
    };
    expect(skipped.skipped).toEqual([]);

    const afterSkip = (await runtime!.host!.call("hooks", "hooks.skipRule", {
      event: "PreToolUse",
      matcher: "Bash",
    })) as { skipped: Array<{ event: string; matcher: string }> };
    expect(afterSkip.skipped).toEqual([{ event: "PreToolUse", matcher: "Bash" }]);

    const afterUnskip = (await runtime!.host!.call("hooks", "hooks.unskipRule", {
      event: "PreToolUse",
      matcher: "Bash",
    })) as { skipped: unknown[] };
    expect(afterUnskip.skipped).toEqual([]);
  });

  it("hooks.clear empties the log buffer", async () => {
    await runtime!.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
    // 写一条日志：跑一个 exit 0 的 SessionStart hook
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    writeFileSync(
      join(projectDir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "exit 0" }] }] },
      }),
    );
    await runtime!.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
    const withLog = (await runtime!.host!.call("hooks", "hooks.getLog", {})) as {
      totalExecutions: number;
    };
    expect(withLog.totalExecutions).toBeGreaterThan(0);

    const cleared = (await runtime!.host!.call("hooks", "hooks.clear", {})) as { ok: boolean };
    expect(cleared.ok).toBe(true);
    const afterClear = (await runtime!.host!.call("hooks", "hooks.getLog", {})) as {
      entries: unknown[];
      totalExecutions: number;
    };
    expect(afterClear.entries).toHaveLength(0);
  });
});
