/**
 * @vitest-environment node
 *
 * rules-engine channel / 生命周期测试（扩展测试工具包 + 内存桥）。
 *
 * 覆盖 fork test/builtin-extensions.test.ts 的 rules-engine 三条用例
 * （4 个工具 / channel / rules 命令注册）+ channel 行为：
 *  - getSnapshot 回复形状（对照 fork-realnames 夹具的 dataShape）；
 *  - session_start 推 snapshot 事件（injectedRuleNames 只含无条件规则）；
 *  - before_agent_start 注入 system-reminder custom message；
 *  - tool_result 条件规则匹配：首次 loaded（附加内容），再次 already_loaded（只带 details）；
 *  - /rules 命令与 rules_reload 工具。
 *
 * 隔离：规则目录经临时项目里的 .rules-config.json 显式指到临时目录，
 * 绝不读取用户真实的 ~/.claude/rules 等目录；缓存跨用例 invalidate。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import rulesEngineFactory, { invalidateCache } from "../../../../extensions/rules-engine/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;
let projectDir: string;
let rulesDir: string;

function writeRule(name: string, content: string): string {
  writeFileSync(join(rulesDir, name), content);
  return join(rulesDir, name);
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "pi-rules-engine-"));
  rulesDir = join(projectDir, "rules");
  mkdirSync(rulesDir, { recursive: true });
  // 规则目录完全指到临时目录：不读用户 home 下的任何 rules 目录
  writeFileSync(
    join(projectDir, ".rules-config.json"),
    JSON.stringify({ dirs: { project: [rulesDir] } }),
  );
  invalidateCache();
  runtime = createExtensionTestRuntime();
  rulesEngineFactory(runtime.pi);
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  invalidateCache();
  if (projectDir) rmSync(projectDir, { recursive: true, force: true });
});

function makeCtx() {
  return runtime!.createContext({ cwd: projectDir });
}

async function startSession(): Promise<void> {
  await runtime!.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
}

describe("rules-engine registration（fork builtin-extensions 用例）", () => {
  it("registers all 4 rules tools", () => {
    expect(runtime!.tools.has("rules_list")).toBe(true);
    expect(runtime!.tools.has("rules_match")).toBe(true);
    expect(runtime!.tools.has("rules_reload")).toBe(true);
    expect(runtime!.tools.has("rules_show")).toBe(true);
  });

  it("registers rules command", () => {
    expect(runtime!.commands.has("rules")).toBe(true);
  });

  it("registers rules-engine channel via the bridge hello", async () => {
    await startSession();
    const hello = await runtime!.host!.waitForFrame((frame) => frame.t === "hello");
    expect(hello.channels).toContain("rules-engine");
  });
});

describe("rules-engine getSnapshot", () => {
  it("returns the snapshot shape matching the fork fixture", async () => {
    writeRule(
      "always.md",
      ["---", "description: Always-on rule", "---", "# Always", "", "Body text."].join("\n"),
    );
    writeRule(
      "ts-only.md",
      ["---", "globs:", '  - "*.ts"', "severity: high", "---", "# TS Rule"].join("\n"),
    );
    invalidateCache();
    await startSession();

    const snapshot = (await runtime!.host!.call("rules-engine", "getSnapshot", {})) as {
      type: string;
      rules: Array<{ name: string; severity: string; isUnconditional: boolean; globs: string[] }>;
      injectedRuleNames: string[];
      totalRules: number;
      unconditionalCount: number;
      conditionalCount: number;
      matchHistory: unknown[];
      lifecycleLog: unknown[];
      loadedAt: number;
      cacheTTL: number;
    };

    expect(snapshot.type).toBe("snapshot");
    expect(snapshot.totalRules).toBe(2);
    expect(snapshot.unconditionalCount).toBe(1);
    expect(snapshot.conditionalCount).toBe(1);
    expect(snapshot.injectedRuleNames).toEqual(["always"]);
    expect(snapshot.matchHistory).toEqual([]);
    expect(snapshot.lifecycleLog).toEqual([]);
    expect(snapshot.loadedAt).toBeTypeOf("number");
    expect(snapshot.cacheTTL).toBeGreaterThan(0);
    expect(snapshot.rules).toHaveLength(2);
    const conditional = snapshot.rules.find((r) => r.name === "ts-only");
    expect(conditional).toMatchObject({
      severity: "high",
      isUnconditional: false,
      globs: ["*.ts"],
    });
  });
});

describe("rules-engine channel events", () => {
  it("pushes a snapshot event on session_start with unconditional rule names", async () => {
    writeRule("ignored.md", "---\ndescription: A\n---\n# Ignored");
    await startSession();

    const push = await runtime!.host!.waitForFrame(
      (frame) =>
        frame.t === "push" &&
        frame.channel === "rules-engine" &&
        (frame.data as { type?: string } | undefined)?.type === "snapshot",
    );
    const payload = push.data as {
      injectedRuleNames: string[];
      totalRules: number;
      lifecycleLog: Array<{ event: string; ruleCount: number }>;
    };
    expect(payload.totalRules).toBe(1);
    expect(payload.injectedRuleNames).toEqual(["ignored"]);
    expect(payload.lifecycleLog[0]?.event).toBe("loaded");
  });
});

describe("rules-engine injection", () => {
  it("before_agent_start injects a system-reminder custom message for unconditional rules", async () => {
    writeRule("a.md", "---\ndescription: A\n---\n# A Rule\n\nAlways do X.");
    invalidateCache();
    await startSession();

    const results = await runtime!.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "hi",
        systemPrompt: "SYS",
        systemPromptOptions: {},
      },
      makeCtx(),
    );
    const injected = results[0] as {
      message: { customType: string; content: string; display: boolean };
    };
    expect(injected?.message?.customType).toBe("rules-engine");
    expect(injected?.message?.display).toBe(false);
    expect(injected?.message?.content).toContain("<system-reminder>");
    expect(injected?.message?.content).toContain("A Rule");
    // 注入事件也推到 channel
    await runtime!.host!.waitForFrame(
      (frame) =>
        frame.t === "push" &&
        frame.channel === "rules-engine" &&
        (frame.data as { type?: string } | undefined)?.type === "injected",
    );
  });

  it("tool_result appends conditional rule content on first match (loaded) then only details (already_loaded)", async () => {
    writeRule(
      "ts-only.md",
      ["---", "globs:", '  - "*.ts"', "---", "# TS Rule", "", "Handle TS carefully."].join("\n"),
    );
    invalidateCache();
    await startSession();

    const baseEvent = {
      type: "tool_result" as const,
      isError: false,
      details: undefined,
    };
    const first = (
      await runtime!.emit(
        "tool_result",
        {
          ...baseEvent,
          toolName: "read",
          toolCallId: "t1",
          input: { filePath: "src/a.ts" },
          content: [{ type: "text", text: "file body" }],
        },
        makeCtx(),
      )
    )[0] as {
      content: Array<{ type: string; text: string }>;
      details: { rulesMatched: Array<{ name: string; status: string }> };
    };
    expect(first.details.rulesMatched).toEqual([
      expect.objectContaining({ name: "ts-only", status: "loaded" }),
    ]);
    expect(first.content).toHaveLength(2);
    expect(first.content[1]?.text).toContain("TS Rule");

    // 第二次读同一文件：already_loaded，不重复注入内容
    const second = (
      await runtime!.emit(
        "tool_result",
        {
          ...baseEvent,
          toolName: "read",
          toolCallId: "t2",
          input: { filePath: "src/a.ts" },
          content: [{ type: "text", text: "file body" }],
        },
        makeCtx(),
      )
    )[0] as {
      content: Array<{ type: string; text: string }>;
      details: { rulesMatched: Array<{ name: string; status: string }> };
    };
    expect(second.details.rulesMatched[0]?.status).toBe("already_loaded");
    // already_loaded 分支只返回 details，不重复注入内容
    expect(second.content).toBeUndefined();

    // matched 事件推到 channel
    await runtime!.host!.waitForFrame(
      (frame) =>
        frame.t === "push" &&
        frame.channel === "rules-engine" &&
        (frame.data as { type?: string } | undefined)?.type === "matched",
    );
  });
});

describe("rules-engine commands and tools", () => {
  it("/rules list notifies the loaded count", async () => {
    writeRule("a.md", "---\ndescription: A\n---\n# A");
    invalidateCache();
    await startSession();
    runtime!.ui.notify.mockClear();
    await runtime!.callCommand("rules", "list", makeCtx());
    expect(runtime!.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("1 rules loaded"),
      "info",
    );
  });

  it("rules_reload re-reads rules from disk", async () => {
    await startSession();
    writeRule("new.md", "---\ndescription: New\n---\n# New Rule");
    const result = (await runtime!.callTool("rules_reload", {}, makeCtx())) as {
      content: Array<{ text: string }>;
    };
    expect(result.content[0]?.text).toContain("1 total");
  });
});
