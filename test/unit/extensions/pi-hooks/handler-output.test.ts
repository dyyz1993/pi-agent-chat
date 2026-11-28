/**
 * pi-hooks hook 输出解释 / handler 执行单元测试
 * （来源：fork test/claude-hooks-compat-output.test.ts，逐用例搬运，断言不变；
 * 另补 handler-runner 的 HTTP SSRF / HTTPS 守卫与变量替换用例，
 * 对应 fork test/suite/claude-hooks-compat.test.ts 的 "HTTP hook security" 组 ——
 * 该组原依赖 fork Harness 真实 agent 循环，这里下沉为 handler-runner 单测）。
 */
import { describe, expect, it } from "vitest";
import {
  interpretHookOutput,
  replaceVariables,
  runHandler,
} from "../../../../extensions/pi-hooks/handler-runner.ts";
import type { HookHandler, HookStdinData } from "../../../../extensions/pi-hooks/types.ts";

describe("pi-hooks hook output interpretation", () => {
  it("uses stderr as the block reason for exit code 2 (Claude Code compat)", () => {
    // Claude Code source: hooks.ts:2648-2668 — exit 2 uses stderr, stdout is ignored
    const result = interpretHookOutput({
      exitCode: 2,
      stdout: "this stdout should be ignored",
      stderr: "危险命令已被 hook 拒绝",
    });

    expect(result.shouldBlock).toBe(true);
    expect(result.reason).toBe("危险命令已被 hook 拒绝");
  });

  it("uses parsed JSON reason even for exit code 2 (structured output takes priority)", () => {
    // When stdout contains valid JSON with reason field, it's used as structured output
    const result = interpretHookOutput({
      exitCode: 2,
      stdout: '{"reason":"禁止跨项目写入"}',
      stderr: "fallback stderr",
    });

    expect(result.shouldBlock).toBe(true);
    expect(result.reason).toBe("禁止跨项目写入");
  });

  it("falls back to stderr when no parsed JSON is available for exit code 2", () => {
    const result = interpretHookOutput({
      exitCode: 2,
      stdout: "plain text stdout",
      stderr: "stderr message",
    });

    expect(result.shouldBlock).toBe(true);
    expect(result.reason).toBe("stderr message");
  });

  it("uses parsed JSON question for exit code 3 approvals", () => {
    const result = interpretHookOutput({
      exitCode: 3,
      stdout: '{"question":"是否允许执行 npm run build？"}',
      stderr: "",
    });

    expect(result.shouldBlock).toBe(true);
    expect(result.reason).toBe("是否允许执行 npm run build？");
  });

  it("uses parsed JSON message for exit code 3 approvals", () => {
    const result = interpretHookOutput({
      exitCode: 3,
      stdout: '{"message":"配置热更新第二次验证","allowText":"允许一次","denyText":"取消"}',
      stderr: "",
    });

    expect(result.shouldBlock).toBe(true);
    expect(result.reason).toBe("配置热更新第二次验证");
  });

  it("ignores stdin EPIPE when a command hook exits before reading input", async () => {
    const handler: HookHandler = {
      type: "command",
      command: "exit 0",
      timeout: 1,
    };
    const stdinData: HookStdinData = {
      session_id: "session-1",
      transcript_path: "/tmp/transcript.jsonl",
      cwd: process.cwd(),
      permission_mode: "normal",
      hook_event_name: "PreToolUse",
      tool_name: "bash",
      tool_input: { command: "echo ok" },
      tool_use_id: "tool-1",
      large_payload: "x".repeat(1024 * 1024),
    };

    await expect(
      runHandler(handler, stdinData, { cwd: process.cwd(), hasUI: false }),
    ).resolves.toMatchObject({
      exitCode: 0,
    });
  });
});

describe("pi-hooks handler-runner HTTP guard（fork claude-hooks-compat 的 HTTP hook security 组）", () => {
  const stdinData: HookStdinData = {
    session_id: "s1",
    transcript_path: "",
    cwd: process.cwd(),
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: "bash",
  };

  it("http hook blocks private IP addresses (SSRF guard)", async () => {
    const output = await runHandler({ type: "http", url: "https://127.0.0.1/x" }, stdinData, {
      cwd: process.cwd(),
      hasUI: false,
    });
    expect(output.exitCode).toBe(1);
    expect(output.stderr).toContain("private addresses");
  });

  it("http hook requires HTTPS URLs", async () => {
    const output = await runHandler({ type: "http", url: "http://example.com/hook" }, stdinData, {
      cwd: process.cwd(),
      hasUI: false,
    });
    expect(output.exitCode).toBe(1);
    expect(output.stderr).toContain("HTTPS");
  });

  it("invalid URL fails without throwing", async () => {
    const output = await runHandler({ type: "http", url: "not-a-url" }, stdinData, {
      cwd: process.cwd(),
      hasUI: false,
    });
    expect(output.exitCode).toBe(1);
    expect(output.stderr).toContain("Invalid URL");
  });
});

describe("pi-hooks command variable replacement", () => {
  const stdinData: HookStdinData = {
    session_id: "s1",
    transcript_path: "",
    cwd: "/proj",
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: "bash",
    tool_input: { command: "rm -rf /tmp/x" },
  };

  it("$CLAUDE_PROJECT_DIR / $TOOL / $BASH_COMMAND are replaced", () => {
    expect(
      replaceVariables("cd $CLAUDE_PROJECT_DIR && echo $TOOL $BASH_COMMAND", stdinData, "/proj"),
    ).toBe("cd /proj && echo bash rm -rf /tmp/x");
  });

  it("$ARGUMENTS is replaced with JSON of tool input", () => {
    expect(replaceVariables("node script.js '$ARGUMENTS'", stdinData, "/proj")).toBe(
      `node script.js '{"command":"rm -rf /tmp/x"}'`,
    );
  });
});
