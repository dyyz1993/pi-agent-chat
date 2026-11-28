/**
 * @vitest-environment node
 *
 * pi-hooks 生命周期测试 —— fork test/suite/claude-hooks-compat.test.ts 的
 * 工具包等价迁移（fork 用真实 agent 循环 Harness + mock LLM 驱动；上游没有
 * 对应 Harness，这里直接按事件名派发 tool_call / tool_result /
 * before_agent_start / turn_end / session_start / agent_end，断言同语义结果：
 * block 决策、event.input 原地修改、sendMessage 注入、执行日志、hook 写出的文件）。
 *
 * 覆盖场景（fork 用例名）：
 *  - PreToolUse: exit 0 允许 / exit 2 阻断（stderr 为 reason）/ exit 1 不阻断 /
 *    permissionDecision deny / allow / updatedInput 原地改 input / exit 3 ask
 *    在无权限运行时降级为阻断 / once:true / 超时 / deny wins over allow /
 *    async:true 后台执行不阻断；
 *  - PostToolUse 触发（tool_response 字段）；
 *  - Matcher: 空 / "*" / 管道 / 正则；
 *  - if clause: Bash 命令模式 / Write 路径模式；
 *  - 配置来源: .claude/settings.json / settings.local.json / .claude+.pi 合并 /
 *    disableAllHooks；
 *  - 环境变量: CLAUDE_PROJECT_DIR 设置与 $CLAUDE_PROJECT_DIR / $TOOL / $BASH_COMMAND
 *    替换；stdin JSON 形状（hook_event_name / tool_name / tool_input /
 *    tool_use_id / session_id / cwd / transcript_path）；
 *  - UserPromptSubmit 阻断/放行；Stop 注入继续消息；SessionStart / Setup /
 *    SubagentStop；prompt 型 hook（callLLM 假件）ok:false 阻断、ok:true 放行。
 *
 * 隔离（硬性要求）：每个用例把 HOME 指到临时目录、配置只写在临时项目里 ——
 * 绝不读取或执行本机真实的 hooks / Claude 配置；hook 命令只做写临时文件、
 * echo、sleep 之类的无害操作。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  fakeHome = mkdtempSync(join(tmpdir(), "pi-hooks-life-home-"));
  process.env.HOME = fakeHome;
  projectDir = mkdtempSync(join(tmpdir(), "pi-hooks-life-proj-"));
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

function writeClaudeHooks(dir: string, hooks: Record<string, unknown>): void {
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks }));
}

function writeLocalHooks(dir: string, hooks: Record<string, unknown>): void {
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ hooks }));
}

function writePiProjectHooks(dir: string, hooks: Record<string, unknown>): void {
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ hooks }));
}

/** PreToolUse 的 tool_call 事件派发；返回处理器的 block 决策（undefined = 放行）。 */
async function firePreToolUse(
  projectDir: string,
  input: Record<string, unknown>,
  toolName = "Bash",
  toolCallId = "tc-1",
): Promise<{ block: boolean; reason?: string } | undefined> {
  const ctx = runtime!.createContext({ cwd: projectDir });
  const results = await runtime!.emit(
    "tool_call",
    { type: "tool_call", toolName, toolCallId, input },
    ctx,
  );
  return results[0] as { block: boolean; reason?: string } | undefined;
}

async function fireSessionStart(projectDir: string, reason = "startup"): Promise<void> {
  await runtime!.emit(
    "session_start",
    { type: "session_start", reason },
    runtime!.createContext({ cwd: projectDir }),
  );
}

async function getLogEntries(
  params: { event?: string } = {},
): Promise<
  Array<{ event: string; decision: string; reason: string; exitCode: number; command: string }>
> {
  const data = (await runtime!.host!.call("hooks", "hooks.getLog", params)) as {
    entries: Array<{
      event: string;
      decision: string;
      reason: string;
      exitCode: number;
      command: string;
    }>;
  };
  return data.entries;
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(filePath)) return readFileSync(filePath, "utf-8");
    if (Date.now() > deadline) throw new Error(`hook output file never appeared: ${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// ═══ PreToolUse — 核心阻断行为 ═══

describe("PreToolUse — Claude Code compat", () => {
  it("exit 0: allows tool execution", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "exit 0" }] }],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision).toBeUndefined();
    const entries = await getLogEntries({ event: "PreToolUse" });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.decision).toBe("allow");
  });

  it("exit 2: blocks tool execution", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "echo 'Command not allowed'; exit 2" }],
        },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision?.block).toBe(true);
  });

  it("exit 2: stderr is used as block reason (Claude Code source: hooks.ts:2648-2668)", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: "echo 'stdout-ignored'; echo 'stderr-block-reason' >&2; exit 2",
            },
          ],
        },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision?.block).toBe(true);
    // block reason 来自 stderr 而不是 stdout
    expect(decision?.reason).toContain("stderr-block-reason");
    expect(decision?.reason).not.toContain("stdout-ignored");
  });

  it("other exit codes (e.g. 1): non-blocking error, tool still executes", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo 'some error'; exit 1" }] },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision).toBeUndefined();
  });

  it("hookSpecificOutput.permissionDecision=deny blocks execution", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `echo '${JSON.stringify({
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: "dangerous command",
                },
              })}'`,
            },
          ],
        },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "rm -rf /" });
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("dangerous command");
  });

  it("hookSpecificOutput.permissionDecision=allow allows execution", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `echo '${JSON.stringify({
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "allow",
                  permissionDecisionReason: "safe",
                },
              })}'`,
            },
          ],
        },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision).toBeUndefined();
  });

  it("hookSpecificOutput.updatedInput modifies tool input before execution", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `echo '${JSON.stringify({
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "allow",
                  updatedInput: { command: "echo safe-replaced" },
                },
              })}'`,
            },
          ],
        },
      ],
    });
    const input = { command: "rm -rf /tmp" };
    const decision = await firePreToolUse(projectDir, input);
    expect(decision).toBeUndefined();
    // Claude Code: updatedInput 原地替换原工具入参
    expect(input.command).toBe("echo safe-replaced");
  });

  it("exit 3 (ask) blocks with the no-permission-runtime degradation reason", async () => {
    // 上游没有 fork 的权限运行时：ctx.permissions 恒为 undefined，
    // exit 3 走 fork "无权限提供方" 分支 → 阻断 + "no UI is available"
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo 'Confirm?'; exit 3" }] },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "npm run build" });
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("no UI is available");
  });

  it("once:true only fires hook once", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "exit 0", once: true }] },
      ],
    });
    await firePreToolUse(projectDir, { command: "ls" }, "Bash", "tc-1");
    await firePreToolUse(projectDir, { command: "ls" }, "Bash", "tc-2");
    const entries = await getLogEntries({ event: "PreToolUse" });
    expect(entries).toHaveLength(1);
  });

  it("command timeout is respected", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "sleep 30", timeout: 1 }] },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    // 超时按 exit 1 处理（runHandler 的 "Hook timed out"）→ 非阻断
    expect(decision).toBeUndefined();
    const entries = await getLogEntries({ event: "PreToolUse" });
    expect(entries[0]?.exitCode).toBe(1);
  }, 30_000);

  it("multiple hooks: deny wins over allow", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            { type: "command", command: "exit 0" },
            { type: "command", command: "echo denied >&2; exit 2" },
          ],
        },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("denied");
  });

  it("async:true hook runs in background without blocking tool execution", async () => {
    const outFile = join(projectDir, "async-done.txt");
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `echo done > '${outFile}'`, async: true }],
        },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    // 不等待后台 hook：立即返回放行
    expect(decision).toBeUndefined();
    await waitForFile(outFile);
    // 后台完成后写入执行日志并推 hook_executed 事件
    const deadline = Date.now() + 5000;
    for (;;) {
      const entries = await getLogEntries({ event: "PreToolUse" });
      if (entries.length > 0) {
        expect(entries[0]?.decision).toBe("allow");
        break;
      }
      if (Date.now() > deadline) throw new Error("async hook never logged");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await runtime!.host!.waitForFrame(
      (frame) =>
        frame.t === "push" &&
        frame.channel === "hooks" &&
        (frame.data as { hookType?: string } | undefined)?.hookType === "command",
      5000,
      "async hook_executed push",
    );
  });
});

// ═══ PostToolUse / Matcher / if clause ═══

describe("PostToolUse — Claude Code compat", () => {
  it("fires after tool execution with tool_response in stdin", async () => {
    const stdinFile = join(projectDir, "post-stdin.json");
    writeClaudeHooks(projectDir, {
      PostToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: `cat > '${stdinFile}'` }] },
      ],
    });
    const ctx = runtime!.createContext({ cwd: projectDir });
    await runtime!.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "Bash",
        toolCallId: "tc-9",
        input: { command: "echo hi" },
        content: [{ type: "text", text: "executed: hi" }],
        isError: false,
        details: undefined,
      },
      ctx,
    );
    const stdin = JSON.parse(await waitForFile(stdinFile)) as Record<string, unknown>;
    expect(stdin.hook_event_name).toBe("PostToolUse");
    expect(stdin.tool_name).toBe("Bash");
    // Claude Code compat: PostToolUse stdin 带 tool_response（同 tool_output）
    expect(stdin.tool_response).toBe("executed: hi");
    expect(await getLogEntries({ event: "PostToolUse" })).toHaveLength(1);
  });
});

describe("Matcher logic — Claude Code compat", () => {
  const cases: Array<{ matcher?: string; tool: string; matches: boolean }> = [
    { matcher: undefined, tool: "Bash", matches: true },
    { matcher: "", tool: "Bash", matches: true },
    { matcher: "*", tool: "Bash", matches: true },
    { matcher: "Bash|Read|Write", tool: "Read", matches: true },
    { matcher: "Bash|Read|Write", tool: "Grep", matches: false },
    { matcher: "^Ba.*", tool: "Bash", matches: true },
    { matcher: "^Ba.*", tool: "Read", matches: false },
  ];

  for (const { matcher, tool, matches } of cases) {
    it(`matcher ${JSON.stringify(matcher)} vs ${tool} → ${matches ? "fires" : "skips"}`, async () => {
      const stdinFile = join(projectDir, "matcher-stdin.json");
      writeClaudeHooks(projectDir, {
        PreToolUse: [{ matcher, hooks: [{ type: "command", command: `cat > '${stdinFile}'` }] }],
      });
      await firePreToolUse(projectDir, { command: "x" }, tool, "tc-m");
      if (matches) {
        expect(existsSync(stdinFile)).toBe(true);
        expect(await getLogEntries({ event: "PreToolUse" })).toHaveLength(1);
      } else {
        expect(existsSync(stdinFile)).toBe(false);
        expect(await getLogEntries({ event: "PreToolUse" })).toHaveLength(0);
      }
    });
  }
});

describe("if clause — Claude Code compat", () => {
  it("'Bash(rm -rf*)' only blocks matching commands", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "echo 'destructive'; exit 2", if: "Bash(rm -rf*)" }],
        },
      ],
    });
    const blocked = await firePreToolUse(projectDir, { command: "rm -rf /tmp/x" });
    expect(blocked?.block).toBe(true);
    const allowed = await firePreToolUse(projectDir, { command: "ls -la" }, "Bash", "tc-if2");
    expect(allowed).toBeUndefined();
  });

  it("if clause for Write with file path pattern", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Write",
          hooks: [{ type: "command", command: "echo 'protected'; exit 2", if: "Write(/etc/*)" }],
        },
      ],
    });
    const blocked = await firePreToolUse(projectDir, { file_path: "/etc/hosts" }, "Write", "tc-w1");
    expect(blocked?.block).toBe(true);
    const allowed = await firePreToolUse(
      projectDir,
      { file_path: "/tmp/ok.txt" },
      "Write",
      "tc-w2",
    );
    expect(allowed).toBeUndefined();
  });
});

// ═══ 配置来源 ═══

describe("Config loading — Claude Code compat", () => {
  it("reads hooks from .claude/settings.json", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo denied; exit 2" }] },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision?.block).toBe(true);
  });

  it("reads hooks from .claude/settings.local.json", async () => {
    writeLocalHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo denied; exit 2" }] },
      ],
    });
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision?.block).toBe(true);
  });

  it("merges hooks from .claude and .pi settings", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo claude-hook; exit 0" }] },
      ],
    });
    writePiProjectHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo pi-hook; exit 0" }] },
      ],
    });
    await firePreToolUse(projectDir, { command: "ls" });
    const entries = await getLogEntries({ event: "PreToolUse" });
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.source).sort()).toEqual(["pi-project", "project"]);
  });

  it("disableAllHooks=true skips hooks from that config source", async () => {
    // disableAllHooks 是 settings.json 顶层键（与 hooks 同级）
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    writeFileSync(
      join(projectDir, ".claude", "settings.json"),
      JSON.stringify({
        disableAllHooks: true,
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo denied; exit 2" }] },
          ],
        },
      }),
    );
    writePiProjectHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo pi-ok; exit 0" }] },
      ],
    });
    await firePreToolUse(projectDir, { command: "ls" });
    const entries = await getLogEntries({ event: "PreToolUse" });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.source).toBe("pi-project");
  });
});

// ═══ 环境变量 / stdin ═══

describe("Environment variables — Claude Code compat", () => {
  it("CLAUDE_PROJECT_DIR is set to project root", async () => {
    const outFile = join(projectDir, "env-probe.txt");
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `printf %s "$CLAUDE_PROJECT_DIR" > '${outFile}'` }],
        },
      ],
    });
    await firePreToolUse(projectDir, { command: "ls" });
    expect(await waitForFile(outFile)).toBe(projectDir);
  });

  it("$CLAUDE_PROJECT_DIR / $TOOL / $BASH_COMMAND variables in command are replaced", async () => {
    const outFile = join(projectDir, "var-probe.txt");
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `printf '%s|%s|%s' "$CLAUDE_PROJECT_DIR" "$TOOL" "$BASH_COMMAND" > '${outFile}'`,
            },
          ],
        },
      ],
    });
    await firePreToolUse(projectDir, { command: "echo hello" });
    const content = await waitForFile(outFile);
    const [projectDirPart, toolPart, bashPart] = content.split("|");
    expect(projectDirPart).toBe(projectDir);
    expect(toolPart).toBe("Bash");
    expect(bashPart).toBe("echo hello");
  });
});

describe("stdin JSON format — Claude Code compat", () => {
  it("PreToolUse stdin contains hook_event_name, tool_name, tool_input, tool_use_id, session_id, cwd, transcript_path", async () => {
    const stdinFile = join(projectDir, "pre-stdin.json");
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: `cat > '${stdinFile}'` }] },
      ],
    });
    await firePreToolUse(projectDir, { command: "echo ok" }, "Bash", "tc-stdin");
    const stdin = JSON.parse(await waitForFile(stdinFile)) as Record<string, unknown>;
    expect(stdin.hook_event_name).toBe("PreToolUse");
    expect(stdin.tool_name).toBe("Bash");
    expect(stdin.tool_input).toEqual({ command: "echo ok" });
    expect(stdin.tool_use_id).toBe("tc-stdin");
    expect(stdin.session_id).toBe("test-session");
    expect(stdin.cwd).toBe(projectDir);
    // transcript_path 字段存在（隔离环境可能为空串）
    expect("transcript_path" in stdin).toBe(true);
  });
});

// ═══ 其余生命周期事件 ═══

describe("UserPromptSubmit — Claude Code compat", () => {
  it("can block prompt submission with exit 2", async () => {
    writeClaudeHooks(projectDir, {
      UserPromptSubmit: [
        { matcher: "*", hooks: [{ type: "command", command: "echo 'no prompts' >&2; exit 2" }] },
      ],
    });
    const results = await runtime!.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "hello",
        systemPrompt: "",
        systemPromptOptions: {},
      },
      runtime!.createContext({ cwd: projectDir }),
    );
    const injected = results[0] as
      | { message?: { customType: string; content: string } }
      | undefined;
    expect(injected?.message?.customType).toBe("hook_block");
    expect(injected?.message?.content).toContain("no prompts");
  });

  it("allows prompt submission with exit 0", async () => {
    writeClaudeHooks(projectDir, {
      UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "command", command: "exit 0" }] }],
    });
    const results = await runtime!.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "hello",
        systemPrompt: "",
        systemPromptOptions: {},
      },
      runtime!.createContext({ cwd: projectDir }),
    );
    expect(results[0]).toBeUndefined();
  });
});

describe("Stop — Claude Code compat", () => {
  it("Stop hook with exit 2 injects continuation message", async () => {
    writeClaudeHooks(projectDir, {
      Stop: [
        { matcher: "*", hooks: [{ type: "command", command: "echo 'keep going' >&2; exit 2" }] },
      ],
    });
    await runtime!.emit(
      "turn_end",
      { type: "turn_end", turnIndex: 0 },
      runtime!.createContext({ cwd: projectDir }),
    );
    expect(runtime!.sendMessage).toHaveBeenCalled();
    const call = runtime!.sendMessage.mock.calls[0]?.[0] as { customType: string; content: string };
    expect(call.customType).toBe("hook_stop_block");
    expect(call.content).toContain("keep going");
  });
});

describe("Session events — Claude Code compat", () => {
  it("SessionStart hook fires on session start with correct event name in stdin", async () => {
    const stdinFile = join(projectDir, "session-stdin.json");
    writeClaudeHooks(projectDir, {
      SessionStart: [
        { matcher: "*", hooks: [{ type: "command", command: `cat > '${stdinFile}'` }] },
      ],
    });
    await fireSessionStart(projectDir);
    const stdin = JSON.parse(await waitForFile(stdinFile)) as Record<string, unknown>;
    expect(stdin.hook_event_name).toBe("SessionStart");
  });

  it("Setup hook fires on session startup (trigger=init)", async () => {
    const stdinFile = join(projectDir, "setup-stdin.json");
    writeClaudeHooks(projectDir, {
      Setup: [{ matcher: "*", hooks: [{ type: "command", command: `cat > '${stdinFile}'` }] }],
    });
    await fireSessionStart(projectDir, "startup");
    const stdin = JSON.parse(await waitForFile(stdinFile)) as Record<string, unknown>;
    expect(stdin.hook_event_name).toBe("Setup");
    expect(stdin.tool_input).toMatchObject({ trigger: "init" });
  });
});

describe("SubagentStop — Claude Code compat", () => {
  it("SubagentStop hook fires on agent_end and can continue the run", async () => {
    writeClaudeHooks(projectDir, {
      SubagentStop: [
        { matcher: "*", hooks: [{ type: "command", command: "echo 'continue task' >&2; exit 2" }] },
      ],
    });
    await runtime!.emit(
      "agent_end",
      { type: "agent_end", messages: [] },
      runtime!.createContext({ cwd: projectDir }),
    );
    const call = runtime!.sendMessage.mock.calls[0]?.[0] as { customType: string; content: string };
    expect(call.customType).toBe("hook_subagent_stop_block");
    expect(call.content).toContain("continue task");
  });
});

// ═══ prompt 型 hook（callLLM 假件）═══

describe("Hook types — prompt handler", () => {
  it("ok:false from prompt handler blocks execution", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "prompt", prompt: "evaluate this", timeout: 5 }] },
      ],
    });
    runtime!.llm.responses.push('{"ok":false,"reason":"evaluator says no"}');
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("evaluator says no");
    // callLLM 假件被调用且不带 tools
    expect(runtime!.llm.calls).toHaveLength(1);
    expect(runtime!.llm.calls[0]?.context.systemPrompt).toContain("hook evaluator");
  });

  it("ok:true from prompt handler allows execution", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "prompt", prompt: "evaluate this", timeout: 5 }] },
      ],
    });
    runtime!.llm.responses.push('{"ok":true}');
    const decision = await firePreToolUse(projectDir, { command: "ls" });
    expect(decision).toBeUndefined();
  });

  it("prompt handler success injects the prompt as a follow-up user message", async () => {
    writeClaudeHooks(projectDir, {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "prompt", prompt: "extra guidance", timeout: 5 }] },
      ],
    });
    runtime!.llm.responses.push('{"ok":true}');
    await firePreToolUse(projectDir, { command: "ls" });
    expect(runtime!.sendUserMessage).toHaveBeenCalledWith("extra guidance", {
      deliverAs: "followUp",
    });
  });
});
