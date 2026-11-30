/**
 * @vitest-environment node
 *
 * CLI（node cli/pi-chat.mjs）× 真实 app server × 假模型：离线全链路（零 token）。
 *
 * 覆盖施工图 §4.1 的集成项：全链路（工具调用 + 最终回答 + 会话落盘 + 退出码）、--session 接旧会话、
 * 权限 / 提问在终端应答（stdin 喂答案 → respondUI 到达扩展 → 任务继续）、Ctrl-C 中止、
 * server 中途重启 → CLI 重连 → 之后还能接着聊、token 永不出现在输出里。
 *
 * 隔离：server 经 test/helpers/integration-server.ts 起（四个落盘目录全在一次性目录里），
 * 隔离 agent 目录再被指到假模型（helpers/live-harness.ts pointAgentDirAtMock）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  FINAL_TEXT,
  HELLO_TEXT,
  MOCK_MODEL,
  killSpawnedCli,
  pointAgentDirAtMock,
  runCli,
  startMockModel,
  waitFor,
  type CliRun,
  type CliRunOptions,
  type MockModel,
} from "./helpers/live-harness";
import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";

const AUTH_TOKEN = "cli-live-admin-token-7f3a";

let server: TestServerResult;
let mock: MockModel;
let projectDir: string;
/** 所有跑过的输出，用来断言 token 从未出现 */
const outputs: Array<{ stdout: string; stderr: string }> = [];
/** 第一个全链路测试留下的会话，后面 --session 用 */
let firstSessionId = "";
let firstSessionPath = "";

beforeAll(async () => {
  mock = await startMockModel();
  server = await startTestServer({ authToken: AUTH_TOKEN });
  pointAgentDirAtMock(server.agentDir, mock.baseUrl);
  projectDir = path.join(server.tmpDir, "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(projectDir, "README.md"), "# cli live\n");
}, 60_000);

afterAll(async () => {
  await killSpawnedCli();
  await stopTestServer(server);
  await mock.close();
}, 60_000);

function cli(
  args: string[],
  options: Partial<Omit<CliRunOptions, "args" | "url" | "token" | "cwd">> = {},
): CliRun {
  return runCli({
    args,
    url: `ws://127.0.0.1:${server.port}`,
    token: AUTH_TOKEN,
    cwd: projectDir,
    ...options,
  });
}

async function finish(run: CliRun): Promise<Awaited<CliRun["done"]>> {
  const result = await run.done;
  outputs.push({ stdout: result.stdout, stderr: result.stderr });
  return result;
}

function sessionFiles(): string[] {
  const root = path.join(server.agentDir, "sessions");
  const found: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) found.push(full);
    }
  };
  walk(root);
  return found;
}

const MODEL_ARGS = ["--model", MOCK_MODEL];

describe("pi-chat CLI against a real app server", () => {
  it("full chain: tool call, final answer, session on disk, exit 0 (JSON mode because stdout is a pipe)", async () => {
    const run = cli(["-p", "TOOLCALL please run the echo", "--json", ...MODEL_ARGS]);
    const result = await finish(run);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const types = result.lines.map((l) => l.type);
    expect(types[0]).toBe("start");
    expect(types).toContain("tool_start");
    expect(types).toContain("tool_end");
    expect(types.at(-1)).toBe("result");
    expect(result.result).toMatchObject({
      outcome: "done",
      text: FINAL_TEXT,
      tools: [{ name: "bash", isError: false }],
    });
    expect(String(result.result?.sessionId)).toMatch(/^[0-9a-f-]{36}$/);
    firstSessionId = String(result.result?.sessionId);
    firstSessionPath = String(result.result?.sessionPath);

    // 工具真的跑了：结果行里有 echo 的输出；模型收到了工具结果
    // （不数请求总数：learning / hooks 等扩展会自己发模型请求，比如给会话起名）
    const toolEnd = result.lines.find((l) => l.type === "tool_end");
    expect(toolEnd).toMatchObject({ output: "mock-tool-ran", isError: false });
    expect(typeof toolEnd?.durationMs).toBe("number");
    expect(mock.requests.some((r) => r.some((t) => t.includes("mock-tool-ran")))).toBe(true);

    // 会话文件落在隔离 agent 目录里，带着用户消息和工具结果
    expect(firstSessionPath.startsWith(path.join(server.agentDir, "sessions"))).toBe(true);
    await waitFor(
      "session file flushed",
      () =>
        existsSync(firstSessionPath) && readFileSync(firstSessionPath, "utf8").includes("TOOLCALL"),
    );
    const jsonl = readFileSync(firstSessionPath, "utf8");
    expect(jsonl).toContain("mock-tool-ran");
    expect(jsonl).toContain(FINAL_TEXT);
  }, 90_000);

  it("default model resolves to the only configured provider (no --model needed)", async () => {
    const run = cli(["-p", "just say hello", "--json"]);
    const result = await finish(run);
    expect(result.code).toBe(0);
    expect(result.result).toMatchObject({ outcome: "done", text: HELLO_TEXT, tools: [] });
  }, 60_000);

  it("--session <prefix> continues the first session (same id, history kept); unknown id exits 2", async () => {
    const prefix = firstSessionId.slice(0, 8);
    const run = cli(["-p", "and now a second question", "--json", "--session", prefix]);
    const result = await finish(run);
    expect(result.code).toBe(0);
    expect(result.result).toMatchObject({
      outcome: "done",
      sessionId: firstSessionId,
      sessionPath: firstSessionPath,
    });
    const jsonl = readFileSync(firstSessionPath, "utf8");
    expect(jsonl).toContain("TOOLCALL please run the echo");
    expect(jsonl).toContain("and now a second question");

    const missing = await finish(cli(["-p", "x", "--json", "--session", "nope-0000"]));
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("找不到会话");
    // --resume <id> 是 --session 的别名
    const alias = await finish(cli(["-p", "third", "--json", "--resume", prefix]));
    expect(alias.code).toBe(0);
    expect(alias.result).toMatchObject({ sessionId: firstSessionId });
  }, 90_000);

  it("ask-user-question: the question arrives as a ui_request line, the stdin answer reaches the tool and the run completes", async () => {
    const run = cli(["-p", "ASKUSER which scope should I take?", "--json", ...MODEL_ARGS], {
      onStdoutLine: (line, r) => {
        if (!line.includes('"ui_request"')) return;
        r.write("1a");
      },
    });
    const result = await finish(run);
    expect(result.code).toBe(0);
    const question = result.lines.find((l) => l.type === "ui_request");
    expect(question).toMatchObject({ method: "askUserQuestion", permission: null });
    expect((question?.lines as string[]).some((l) => l.includes("Which scope?"))).toBe(true);
    // 答案以工具结果的形式回到模型（不数请求总数：扩展会自己发模型请求）
    const toolResult = mock.requests.flat().find((t) => t.includes("User answered")) ?? "";
    expect(toolResult).toContain('"scope"');
    expect(toolResult).toContain('"A"');
    expect(result.result).toMatchObject({
      outcome: "done",
      text: FINAL_TEXT,
      tools: [{ name: "ask-user-question", isError: false }],
    });
  }, 90_000);

  it("stdin closed without an answer: the question is cancelled and the run still finishes", async () => {
    const before = mock.requests.length;
    const run = cli(["-p", "ASKUSER again please", "--json", ...MODEL_ARGS]);
    run.proc.stdin?.end();
    const result = await finish(run);
    expect(result.code).toBe(0);
    expect(mock.requests.length).toBeGreaterThan(before);
    expect(
      mock.requests
        .slice(before)
        .flat()
        .some((t) => t.includes("User did not answer")),
    ).toBe(true);
    expect(result.result).toMatchObject({
      outcome: "done",
      tools: [{ name: "ask-user-question", isError: false }],
    });
  }, 90_000);

  it("Ctrl-C (SIGINT) stops the run: exit 1 with outcome aborted", async () => {
    const run = cli(["-p", "SLOW:60", "--json", ...MODEL_ARGS]);
    await waitFor("first streamed token", () => run.stdout().includes("text_delta"), 30_000);
    run.proc.kill("SIGINT");
    const result = await finish(run);
    expect(result.code).toBe(1);
    expect(result.result).toMatchObject({ outcome: "aborted" });
    expect(result.stderr).toContain("正在停止");
  }, 60_000);

  it("server restarts mid-run: the CLI reconnects, finishes with a note, and the session can be continued afterwards", async () => {
    const run = cli(["-p", "SLOW:80", "--json", ...MODEL_ARGS]);
    await waitFor("first streamed token", () => run.stdout().includes("text_delta"), 30_000);

    // 杀掉 server（它起的 CLI 子进程随 stdio 关闭一起退出），同端口、同隔离目录再起一个。
    // 要赶在 CLI 重连尝试耗尽（0.5+1+2+4s）之前把新 server 起好。
    const oldProc = server.proc;
    const exited = new Promise<void>((resolve) => oldProc.once("exit", () => resolve()));
    oldProc.kill("SIGTERM");
    await Promise.race([
      exited,
      new Promise<void>((resolve) => setTimeout(() => resolve(), 5_000)),
    ]);
    if (oldProc.exitCode === null && oldProc.signalCode === null) {
      oldProc.kill("SIGKILL");
      await exited;
    }
    const port = server.port;
    const tmpDir = server.tmpDir;
    server = await startTestServer({ port, authToken: AUTH_TOKEN, tmpDir });

    const result = await finish(run);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("重连");
    expect(result.stderr).toContain("已重连");
    expect(result.result).toMatchObject({ outcome: "done", notes: ["断线期间可能漏了部分事件"] });

    // 这一轮的用户消息在会话文件里
    const sid = String(result.result?.sessionId);
    const file = sessionFiles().find((f) => f.endsWith(`${sid}.jsonl`));
    expect(file).toBeTruthy();
    expect(readFileSync(file!, "utf8")).toContain("SLOW:80");

    // 之后在同一个会话里接着聊
    const again = await finish(
      cli(["-p", "after the restart", "--json", "--session", sid.slice(0, 8), ...MODEL_ARGS]),
    );
    expect(again.code).toBe(0);
    expect(again.result).toMatchObject({ outcome: "done", sessionId: sid });
    expect(readFileSync(file!, "utf8")).toContain("after the restart");
  }, 120_000);

  it("the token never appears in any stdout / stderr", () => {
    for (const { stdout, stderr } of outputs) {
      expect(stdout).not.toContain(AUTH_TOKEN);
      expect(stderr).not.toContain(AUTH_TOKEN);
    }
    expect(outputs.length).toBeGreaterThanOrEqual(5);
  });
});
