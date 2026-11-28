/**
 * @vitest-environment node
 *
 * bash-ext 扩展迁移测试（来源：fork test/bash-ext-unit.test.ts）。
 *
 * 与 fork 版的差异：fork 直接手写 mock channel / mock ExtensionAPI；迁移后统一
 * 用 _compat/testing 工具包（内存桥，不碰真实 fd 3）：
 *  - channel 处理器经宿主侧 host.call 触发（fork channel.call 语义）；
 *  - channel 事件从 host.pushes 断言（bash channel 的事件推送）；
 *  - fork 的 provider 分支 mock（setToolOperationsProvider）→ 兼容层的
 *    setToolOperationsProviderForTests（同一 globalThis 槽）。
 *
 * 本文件会 spawn 真实子进程（sleep / echo / seq 等无害命令）：afterEach 按 PID
 * 清理所有 bash channel 事件里出现过的进程组（detached 子进程用负 pid SIGKILL）。
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";

import bashExt from "../../../../extensions/bash-ext/index.ts";
import { setToolOperationsProviderForTests } from "../../../../extensions/_compat/index";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

const tempDirs: string[] = [];
let runtime: ExtensionTestRuntime | undefined;

function makeTempDir(): string {
  const dir = join(tmpdir(), `pi-bash-unit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

/** 收集 bash channel 事件里出现过的全部 pid（含 processes 数组），按进程组击杀。 */
function killAllBashPids(rt: ExtensionTestRuntime): void {
  const pids = new Set<number>();
  for (const push of rt.host?.pushes ?? []) {
    if (push.channel !== "bash") continue;
    const data = push.data as { pid?: number; processes?: Array<{ pid?: number }> };
    if (typeof data.pid === "number") pids.add(data.pid);
    for (const proc of data.processes ?? []) {
      if (typeof proc.pid === "number") pids.add(proc.pid);
    }
  }
  for (const pid of pids) {
    // detached spawn（fork 语义）：先按进程组杀，兜底按单 pid
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }
}

async function setup(cwd?: string): Promise<ExtensionTestRuntime> {
  runtime = createExtensionTestRuntime({ cwd: cwd ?? process.cwd() });
  bashExt(runtime.pi);
  // bash 的 channel 处理器在 session_start 里注册（fork 同款），先派发
  await runtime.emit("session_start", { type: "session_start", reason: "startup" });
  return runtime;
}

interface BashTool {
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: unknown) => void,
    ctx?: ExtensionContext,
  ) => Promise<AgentToolResult<unknown>>;
}

function bashTool(rt: ExtensionTestRuntime): BashTool {
  const tool = rt.tools.get("bash");
  if (!tool) throw new Error("bash tool not registered");
  return tool as unknown as BashTool;
}

function gbTool(rt: ExtensionTestRuntime): BashTool {
  const tool = rt.tools.get("get_background_process");
  if (!tool) throw new Error("get_background_process tool not registered");
  return tool as unknown as BashTool;
}

function resultText(result: AgentToolResult<unknown>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content[0]?.text ?? "";
}

function bashEvents(rt: ExtensionTestRuntime, type: string): Array<Record<string, unknown>> {
  return rt
    .host!.pushes.filter((p) => p.channel === "bash")
    .map((p) => p.data as Record<string, unknown>)
    .filter((d) => d.type === type);
}

async function queryBackgroundProcessUntil(
  rt: ExtensionTestRuntime,
  params: Record<string, unknown>,
  predicate: (text: string) => boolean,
): Promise<AgentToolResult<unknown>> {
  const tool = gbTool(rt);
  let result = await tool.execute("q", params);
  for (let i = 0; i < 50; i++) {
    if (predicate(resultText(result))) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
    result = await tool.execute("q", params);
  }
  return result;
}

afterEach(() => {
  if (runtime) killAllBashPids(runtime);
  runtime?.cleanup();
  runtime = undefined;
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  tempDirs.length = 0;
});

describe("bash-ext tool execution paths", () => {
  it("echo command succeeds and returns output", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-1", {
      command: "echo hello",
      description: "test echo",
    });
    expect(resultText(result)).toContain("hello");
  });

  it("exit 42 returns failure with exit code", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-2", { command: "exit 42", description: "fail" });
    const text = resultText(result);
    expect(text).toContain("42");
    expect(text).toMatch(/failed with exit code/i);
  });

  it("empty output command returns (no output)", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-3", { command: "true", description: "noop" });
    expect(resultText(result)).toContain("(no output)");
  });

  it("stderr is captured alongside stdout", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-4", {
      command: "echo stdout_line && echo stderr_line >&2",
      description: "test stderr",
    });
    const text = resultText(result);
    expect(text).toContain("stdout_line");
    expect(text).toContain("stderr_line");
  });

  it("multi-line output preserves line breaks", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-5", {
      command: "printf 'L1\\nL2\\nL3\\n'",
      description: "multiline",
    });
    const text = resultText(result);
    expect(text).toContain("L1");
    expect(text).toContain("L2");
    expect(text).toContain("L3");
  });

  it("ANSI escape codes are processed (stripAnsi applied)", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-6", {
      command: "printf '\\033[31mred_text\\033[0m'",
      description: "ansi test",
    });
    expect(resultText(result)).toContain("red_text");
  });

  it("timeout kills long-running process", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-7", {
      command: "sleep 30",
      description: "long sleep",
      timeout: 2,
    });
    const text = resultText(result);
    expect(text).toMatch(/timed?.?out/i);
    expect(text).toContain("2s");
  }, 30_000);

  it("auto-background after backgroundAfter seconds", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-8", {
      command: "sleep 10",
      description: "bg test",
      backgroundAfter: 1,
      timeout: 30,
    });
    const text = resultText(result);
    expect(text).toMatch(/background/i);
    expect(text).toContain("<bashId>");
    expect(result.details).toHaveProperty("background");
    // fork 同款断言：background channel 事件已推送
    expect(bashEvents(rt, "background")).toHaveLength(1);
  }, 30_000);

  it("cwd parameter changes working directory", async () => {
    const cwd = makeTempDir();
    const rt = await setup(cwd);
    const subDir = join(cwd, "subdir");
    mkdirSync(subDir, { recursive: true });

    const result = await bashTool(rt).execute("tc-9", {
      command: "pwd",
      description: "check cwd",
      cwd: subDir,
    });
    expect(resultText(result)).toContain("subdir");
  });

  it("onUpdate callback receives streaming output", async () => {
    const rt = await setup();
    const updates: Array<{ content: Array<{ text: string }> }> = [];

    await bashTool(rt).execute(
      "tc-10",
      { command: "echo streaming_output", description: "streaming" },
      undefined,
      (update: unknown) => {
        updates.push(update as { content: Array<{ text: string }> });
      },
    );

    expect(updates.length).toBeGreaterThan(0);
    const allUpdateText = updates.map((u) => u.content.map((c) => c.text).join("")).join("");
    expect(allUpdateText).toContain("streaming_output");
  });

  it("AbortSignal terminates running process", async () => {
    const rt = await setup();
    const controller = new AbortController();

    const execPromise = bashTool(rt).execute(
      "tc-11",
      { command: "sleep 10", description: "abortable", timeout: 30 },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 500);

    const result = await execPromise;
    expect(resultText(result)).toMatch(/abort/i);
  }, 30_000);

  it("non-existent cwd rejects the promise", async () => {
    const rt = await setup();
    await expect(
      bashTool(rt).execute("tc-12", {
        command: "echo test",
        description: "bad cwd",
        cwd: "/nonexistent/path/xyz",
      }),
    ).rejects.toThrow();
  });

  it("large output triggers truncation info and keeps the tail", async () => {
    const rt = await setup();
    const result = await bashTool(rt).execute("tc-13", {
      command: 'for i in $(seq 1 1000); do echo "line_$i"; done',
      description: "large output",
    });
    const text = resultText(result);
    if (text.includes("Showing lines")) {
      expect(text).toMatch(/Showing lines \d+-\d+ of \d+/);
    }
    expect(text).toContain("line_1000");
  }, 30_000);

  it("writes to file and reads it back", async () => {
    const cwd = makeTempDir();
    const rt = await setup(cwd);
    // 直接 execute 不带 ctx 时 cwd 回落 process.cwd()；显式传临时 cwd 的 ctx，
    // 避免把 output.txt 写进仓库根目录
    const ctx = rt.createContext({ cwd });
    await bashTool(rt).execute(
      "tc-14a",
      {
        command: "echo 'file_content' > output.txt",
        description: "write file",
      },
      undefined,
      undefined,
      ctx,
    );
    const result = await bashTool(rt).execute(
      "tc-14b",
      {
        command: "cat output.txt",
        description: "read file",
      },
      undefined,
      undefined,
      ctx,
    );
    expect(resultText(result)).toContain("file_content");
    expect(existsSync(join(cwd, "output.txt"))).toBe(true);
    // vitest worker 的 cwd 是仓库根：不得把临时文件写进去
    expect(existsSync(join(process.cwd(), "output.txt"))).toBe(false);
  });

  it("concurrent processes are tracked independently", async () => {
    const rt = await setup();
    const [r1, r2] = await Promise.all([
      bashTool(rt).execute("tc-15a", { command: "echo proc1", description: "concurrent 1" }),
      bashTool(rt).execute("tc-15b", { command: "echo proc2", description: "concurrent 2" }),
    ]);
    expect(resultText(r1)).toContain("proc1");
    expect(resultText(r2)).toContain("proc2");
  });

  it("providerBash process can be manually moved to background through the bash channel", async () => {
    const rt = await setup();
    let resolveProvider: (() => void) | undefined;
    let markProviderStarted: (() => void) | undefined;
    const providerStarted = new Promise<void>((resolve) => {
      markProviderStarted = resolve;
    });

    setToolOperationsProviderForTests({
      bash: {
        exec: async (
          _command: string,
          _cwd: string,
          options: { onData?: (data: Buffer) => void },
        ) => {
          options.onData?.(Buffer.from("remote-start\n"));
          markProviderStarted!();
          await new Promise<void>((resolve) => {
            resolveProvider = resolve;
          });
          options.onData?.(Buffer.from("remote-done\n"));
          return { exitCode: 0 };
        },
      },
    });

    const execPromise = bashTool(rt).execute("tc-provider-bg", {
      command: "remote long command",
      description: "provider background",
      timeout: 30,
    });
    await providerStarted;

    // fork：channel.invoke({__call:"background", toolCallId})；迁移后走宿主侧桥 call
    await rt.host!.call("bash", "background", { toolCallId: "tc-provider-bg" });
    resolveProvider!();

    const result = await execPromise;
    const text = resultText(result);
    expect(text).toContain("Moved to background");
    expect(result.details).toHaveProperty("background");
    expect(bashEvents(rt, "background")).toHaveLength(1);
    expect(bashEvents(rt, "terminated")).toHaveLength(0);
  }, 30_000);

  it("channel kill resolves a running foreground process with terminated details", async () => {
    const rt = await setup();
    const execPromise = bashTool(rt).execute("tc-kill", {
      command: "sleep 10",
      description: "kill target",
      timeout: 30,
    });
    // 等 start 事件（进程已注册进 managed 表）
    await rt.host!.waitForFrame(
      (frame) => frame.t === "push" && (frame.data as { type?: string })?.type === "start",
      5_000,
      "bash start event",
    );

    await rt.host!.call("bash", "kill", { toolCallId: "tc-kill" });
    const result = await execPromise;
    expect(resultText(result)).toMatch(/User cancelled/i);
    expect(result.details).toHaveProperty("terminated");
    expect(bashEvents(rt, "terminated")).toHaveLength(1);
  }, 30_000);

  it("channel list returns the live process; remove hides it from history", async () => {
    const rt = await setup();
    const execPromise = bashTool(rt).execute("tc-list", {
      command: "sleep 10",
      description: "list target",
      timeout: 30,
      backgroundAfter: 1,
    });
    await rt.host!.waitForFrame(
      (frame) => frame.t === "push" && (frame.data as { type?: string })?.type === "background",
      10_000,
      "bash background event",
    );

    const listed = (await rt.host!.call("bash", "list", {})) as {
      type: string;
      processes: Array<{ toolCallId: string; status: string }>;
      timestamp: number;
    };
    expect(listed.type).toBe("list");
    expect(listed.processes.some((p) => p.toolCallId === "tc-list")).toBe(true);
    expect(listed.timestamp).toBeTypeOf("number");

    await execPromise;
    await rt.host!.call("bash", "remove", { toolCallId: "tc-list" });
    const afterRemove = (await rt.host!.call("bash", "list", {})) as {
      processes: Array<{ toolCallId: string }>;
    };
    expect(afterRemove.processes.some((p) => p.toolCallId === "tc-list")).toBe(false);
  }, 30_000);

  it("channel subscribe_output/unsubscribe_output toggle output streaming for background processes", async () => {
    const rt = await setup();
    const execPromise = bashTool(rt).execute("tc-sub", {
      command: "echo sub_before && sleep 10",
      description: "subscribe target",
      timeout: 30,
      backgroundAfter: 1,
    });
    await rt.host!.waitForFrame(
      (frame) => frame.t === "push" && (frame.data as { type?: string })?.type === "background",
      10_000,
      "bash background event",
    );

    await rt.host!.call("bash", "subscribe_output", { toolCallId: "tc-sub" });
    // 事件形状：output push 带 toolCallId 与文本 data（后台进程订阅后才推送）
    const before = bashEvents(rt, "output");
    for (const event of before) {
      expect(event.toolCallId).toBeTypeOf("string");
      expect(typeof event.timestamp).toBe("number");
    }

    await rt.host!.call("bash", "unsubscribe_output", { toolCallId: "tc-sub" });
    await execPromise;
  }, 30_000);

  it("channel write_stdin writes to a stdin-piped process (no crash)", async () => {
    const rt = await setup();
    const execPromise = bashTool(rt).execute("tc-stdin", {
      command: "sleep 10",
      description: "stdin target",
      timeout: 30,
      backgroundAfter: 1,
    });
    await rt.host!.waitForFrame(
      (frame) => frame.t === "push" && (frame.data as { type?: string })?.type === "background",
      10_000,
      "bash background event",
    );

    // 无害写入；处理器对已销毁 stdin 静默跳过（fork 行为）
    await rt.host!.call("bash", "write_stdin", { toolCallId: "tc-stdin", data: "hello\n" });
    await execPromise;
  }, 30_000);

  it("kill on an unknown toolCallId emits a terminated sync event", async () => {
    const rt = await setup();
    await rt.host!.call("bash", "kill", { toolCallId: "tc-unknown" });
    const terminated = bashEvents(rt, "terminated");
    expect(terminated).toHaveLength(1);
    expect(terminated[0]!.toolCallId).toBe("tc-unknown");
  });
});

describe("bash-ext get_background_process tool", () => {
  it("background completion emits structured custom event instead of user message", async () => {
    const rt = await setup();
    const bgResult = await bashTool(rt).execute("tc-bg-event", {
      command: "sleep 0.2 && echo structured_done",
      description: "structured background event",
      backgroundAfter: 0.01,
      timeout: 5,
    });

    expect(resultText(bgResult)).toContain("<bashId>");

    for (let i = 0; i < 60 && rt.sendMessage.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(rt.sendUserMessage).not.toHaveBeenCalled();
    expect(rt.entries).toHaveLength(1);
    expect(rt.entries[0]!.customType).toBe("bash_background_process");
    expect(rt.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = rt.sendMessage.mock.calls[0]! as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(message).toMatchObject({ customType: "bash_background_process", display: false });
    expect(String(message.content)).toContain("<background_process");
    expect(options).toMatchObject({ triggerTurn: true, deliverAs: "steer" });
  }, 30_000);

  it("returns 'No process found' for non-existent bashId", async () => {
    const rt = await setup();
    const result = await gbTool(rt).execute("tc-gb-1", { bashId: "bash-nonexistent" });
    expect(resultText(result)).toContain("No process found");
  });

  it("queries a completed background process with output", async () => {
    const rt = await setup();
    const bgResult = await bashTool(rt).execute("tc-gb-2", {
      command: "echo 'line_a\nline_b\nline_c' && sleep 10",
      description: "bg with output",
      backgroundAfter: 1,
      timeout: 30,
    });

    const bashId = resultText(bgResult).match(/<bashId>([^<]+)<\/bashId>/)![1]!;
    const queryResult = await gbTool(rt).execute("tc-gb-2q", { bashId });

    const queryText = resultText(queryResult);
    expect(queryText).toContain("Status:");
    expect(queryText).toContain("PID:");
  }, 30_000);

  it("grep filter returns only matching lines", async () => {
    const rt = await setup();
    const bgResult = await bashTool(rt).execute("tc-gb-3", {
      command: "echo 'error: failed\ninfo: ok\nerror: crashed\nwarning: low' && sleep 10",
      description: "grep test",
      backgroundAfter: 1,
      timeout: 30,
    });

    const bashId = resultText(bgResult).match(/<bashId>([^<]+)<\/bashId>/)![1]!;
    const queryResult = await gbTool(rt).execute("tc-gb-3q", { bashId, grep: "error" });

    const queryText = resultText(queryResult);
    expect(queryText).toContain("error: failed");
    expect(queryText).toContain("error: crashed");
    expect(queryText).toContain("Filtered by:");
  }, 30_000);

  it("grep with no matches returns 'no lines matching'", async () => {
    const rt = await setup();
    const bgResult = await bashTool(rt).execute("tc-gb-4", {
      command: "echo 'hello world' && sleep 10",
      description: "no match test",
      backgroundAfter: 1,
      timeout: 30,
    });

    const bashId = resultText(bgResult).match(/<bashId>([^<]+)<\/bashId>/)![1]!;
    const queryResult = await gbTool(rt).execute("tc-gb-4q", {
      bashId,
      grep: "nonexistent_pattern",
    });

    expect(resultText(queryResult)).toContain("no lines matching");
  }, 30_000);

  it("lastLines limits output to N lines", async () => {
    const rt = await setup();
    const bgResult = await bashTool(rt).execute("tc-gb-5", {
      command: 'for i in $(seq 1 20); do echo "line_$i"; done && sleep 10',
      description: "lastLines test",
      backgroundAfter: 1,
      timeout: 30,
    });

    const bashId = resultText(bgResult).match(/<bashId>([^<]+)<\/bashId>/)![1]!;
    const queryResult = await queryBackgroundProcessUntil(rt, { bashId, lastLines: 3 }, (text) =>
      text.includes("line_20"),
    );

    const queryText = resultText(queryResult);
    expect(queryText).toContain("line_20");
    expect(queryText).toContain("line_19");
    expect(queryText).toContain("Lines:");
    expect(queryText).toContain("total");
  }, 30_000);

  it("header includes command and status for running process", async () => {
    const rt = await setup();
    const bgResult = await bashTool(rt).execute("tc-gb-6", {
      command: "echo test && sleep 10",
      description: "header test",
      backgroundAfter: 1,
      timeout: 30,
    });

    const bashId = resultText(bgResult).match(/<bashId>([^<]+)<\/bashId>/)![1]!;
    const queryResult = await gbTool(rt).execute("tc-gb-6q", { bashId });

    const queryText = resultText(queryResult);
    expect(queryText).toContain("Process:");
    expect(queryText).toContain("Status:");
    expect(queryText).toContain("PID:");
    expect(queryText).toContain("Duration:");
    expect(queryText).toContain("Output so far:");
  }, 30_000);
});
