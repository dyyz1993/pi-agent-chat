/**
 * @vitest-environment node
 *
 * REPL 的 / 命令（cli/lib/commands.mjs）：每条 = 若干 RPC + 格式化；副作用以指令返回给入口。
 */
import { describe, expect, it } from "vitest";

import { COMMANDS, runCommand } from "../../../cli/lib/commands.mjs";
import { FakeConnection } from "./helpers/fake-connection";

const PROJECT = "/tmp/project";
const SESSION = "sess-aaaa-bbbb";
const SESSION_PATH = "/tmp/sess.jsonl";

function run(connection: FakeConnection, text: string) {
  return runCommand(connection, {
    text,
    projectPath: PROJECT,
    sessionId: SESSION,
    sessionPath: SESSION_PATH,
  });
}

describe("/help and unknown", () => {
  it("lists every command and marks the data", async () => {
    const result = await run(new FakeConnection(), "/help");
    expect(result.lines).toHaveLength(COMMANDS.length);
    expect(result.lines[0]).toContain("/help");
    expect(result.data).toBe(COMMANDS);
  });

  it("unknown command → hint; bare slash → hint; quit aliases", async () => {
    expect((await run(new FakeConnection(), "/nope")).lines[0]).toMatch(/未知命令 \/nope/);
    expect((await run(new FakeConnection(), "/")).lines[0]).toMatch(/\/help/);
    for (const alias of ["/quit", "/exit", "/q"]) {
      expect(await run(new FakeConnection(), alias)).toMatchObject({ quit: true, lines: [] });
    }
  });
});

describe("/sessions", () => {
  it("sorts by updatedAt desc, marks the current one, caps at 30", async () => {
    const sessions = Array.from({ length: 35 }, (_, i) => ({
      sessionId: `s-${String(i).padStart(2, "0")}`,
      sessionPath: `/p/${i}`,
      updatedAt: i * 1000,
      messageCount: i,
      status: "idle",
      name: i === 7 ? "the one" : "",
      firstMessage: `first ${i}`,
    }));
    const connection = new FakeConnection().respond("project.scanSessions", () => ({ sessions }));
    const result = await runCommand(connection, {
      text: "/sessions",
      projectPath: PROJECT,
      sessionId: "s-07",
      sessionPath: SESSION_PATH,
    });
    expect(result.lines).toHaveLength(30);
    // 最新的（s-34）排第一，只留 30 条（s-34…s-05）；当前会话 s-07 在第 28 行并带 *
    expect(result.lines[0]).toMatch(/^ {2}s-34\s+idle\s+34 条 .*first 34$/);
    expect(result.lines[27]).toMatch(/^\* s-07\s+idle\s+7 条 .*the one$/);
    expect(connection.paramsOf("project.scanSessions")).toEqual([{ projectPath: PROJECT }]);
  });

  it("no sessions yet", async () => {
    const connection = new FakeConnection().respond("project.scanSessions", () => ({
      sessions: [],
    }));
    expect((await run(connection, "/sessions")).lines).toEqual(["（这个项目还没有会话）"]);
  });
});

describe("/switch and /new", () => {
  const sessions = [
    { sessionId: "aaaa1111-aaaa", sessionPath: "/p/a1" },
    { sessionId: "aaaa2222-aaaa", sessionPath: "/p/a2" },
    { sessionId: "bbbb3333-bbbb", sessionPath: "/p/b3" },
  ];
  function connectionWithSessions() {
    return new FakeConnection().respond("project.scanSessions", () => ({ sessions }));
  }

  it("/switch <unique prefix> → switchTo with the full id and path", async () => {
    const result = await run(connectionWithSessions(), "/switch bbbb");
    expect(result).toMatchObject({
      switchTo: { sessionId: "bbbb3333-bbbb", sessionPath: "/p/b3" },
    });
  });

  it("/switch with an ambiguous prefix or no match says so; no arg prints usage", async () => {
    expect((await run(connectionWithSessions(), "/switch aaaa")).lines[0]).toMatch(
      /找不到会话 "aaaa"/,
    );
    expect((await run(connectionWithSessions(), "/switch zzz")).lines[0]).toMatch(/找不到会话/);
    expect((await run(connectionWithSessions(), "/switch")).lines[0]).toMatch(/用法/);
  });

  it("/new → newSession", async () => {
    expect(await run(new FakeConnection(), "/new")).toMatchObject({ newSession: true });
  });
});

describe("/model", () => {
  const models = [
    { provider: "openai", id: "gpt-x", name: "GPT X", contextWindow: 200000, reasoning: true },
    {
      provider: "anthropic",
      id: "claude-x",
      name: "Claude X",
      contextWindow: 128000,
      reasoning: false,
    },
    { provider: "mock", id: "mock-1", name: "Mock Model", contextWindow: 128000, reasoning: false },
  ];
  function connectionWithModels(current: { provider: string; id: string } | undefined) {
    return new FakeConnection()
      .respond("agent.getAvailableModels", () => models)
      .respond("agent.getState", () => ({ ...(current ? { model: current } : {}) }))
      .respond("agent.setModel", (params) => ({
        provider: String(params.model).split("/")[0],
        id: String(params.model).split("/")[1],
      }));
  }

  it("no arg lists models with the current one starred; nothing is starred when there is no current model", async () => {
    const result = await run(connectionWithModels({ provider: "mock", id: "mock-1" }), "/model");
    expect(result.lines).toHaveLength(3);
    expect(result.lines[2]).toMatch(/^\* mock\/mock-1 .*Mock Model .*ctx 128k$/);
    expect(result.lines[0]).toMatch(/^ {2}openai\/gpt-x .*GPT X {2}reasoning {2}ctx 200k$/);
    const none = await run(connectionWithModels(undefined), "/model");
    expect(none.lines.some((l) => l.startsWith("*"))).toBe(false);
  });

  it("a unique match (name / id / key) switches; the RPC gets provider/id", async () => {
    const connection = connectionWithModels(undefined);
    expect((await run(connection, "/model claude")).lines).toEqual(["模型 → anthropic/claude-x"]);
    expect(connection.paramsOf("agent.setModel")).toEqual([
      { sessionId: SESSION, model: "anthropic/claude-x" },
    ]);
    expect((await run(connection, "/model mock/mock-1")).lines).toEqual(["模型 → mock/mock-1"]);
  });

  it("several matches → candidates, no switch; no match → passed through to the server", async () => {
    const connection = connectionWithModels(undefined);
    const several = await run(connection, "/model x");
    expect(several.lines[0]).toMatch(/多个匹配/);
    expect(several.lines).toHaveLength(3);
    expect(connection.paramsOf("agent.setModel")).toEqual([]);

    const none = await run(connection, "/model other/model-z");
    expect(none.lines).toEqual(["模型 → other/model-z"]);
    expect(connection.paramsOf("agent.setModel")).toEqual([
      { sessionId: SESSION, model: "other/model-z" },
    ]);
  });
});

describe("/compact /stop /status", () => {
  it("/compact passes the instructions and prints token count + summary head", async () => {
    const connection = new FakeConnection().respond("agent.compact", () => ({
      summary: "line one\n\nline two\nline three",
      tokensBefore: 45_678,
    }));
    const result = await run(connection, "/compact 只留结论");
    expect(connection.paramsOf("agent.compact")).toEqual([
      { sessionId: SESSION, customInstructions: "只留结论" },
    ]);
    expect(result.lines[0]).toBe("已压缩：45.7k tokens → 摘要 29 字");
    expect(result.lines.slice(1)).toEqual(["  line one", "  line two", "  line three"]);
    expect((await run(connection, "/compact")).data).toMatchObject({ tokensBefore: 45_678 });
  });

  it("/stop reports stopped, or a timeout hint when the run does not settle", async () => {
    const settled = new FakeConnection()
      .respond("agent.getState", () => ({ isStreaming: true }))
      .respond("agent.abort", () => {
        setTimeout(() => settled.emit(SESSION, { type: "agent_settled", aborted: true }), 1);
        return { ok: true };
      });
    expect((await run(settled, "/stop")).lines).toEqual(["已停止"]);

    // 已经 idle（getState 为 null = agent 没在跑）：不等 settled
    const idle = new FakeConnection()
      .respond("agent.abort", () => ({ ok: true }))
      .respond("agent.getState", () => null);
    expect((await run(idle, "/stop")).lines).toEqual(["已停止"]);
  });

  it("/status prints state, model, queue, context and pending requests", async () => {
    const connection = new FakeConnection()
      .respond("agent.getStatus", () => ({ status: "streaming" }))
      .respond("agent.getState", () => ({
        isStreaming: true,
        model: { provider: "mock", id: "mock-1", contextWindow: 128000, maxTokens: 4096 },
        thinkingLevel: "high",
        pendingUIRequests: [
          { id: "r1", method: "confirm", title: "执行？" },
          { id: "n1", method: "notify", message: "x" },
        ],
      }))
      .respond("agent.getQueue", () => ({ steering: ["a", "b"], followUp: [] }))
      .respond("agent.getContextUsage", () => ({
        tokens: 50_000,
        contextWindow: 128000,
        percent: 39,
      }));
    const result = await run(connection, "/status");
    expect(result.lines).toEqual([
      `会话 ${SESSION}`,
      "运行状态：streaming（streaming）",
      "模型：mock/mock-1  thinking=high",
      "队列：steer 2 条，followUp 0 条",
      "上下文：50.0k / 128k tokens（39%）",
      "未决请求 1 个：",
      "  r1  confirm  执行？",
    ]);
  });
});

describe("/review /approve /reject", () => {
  it("/review lists pending items or says none", async () => {
    const withItems = new FakeConnection().respond("change-review.pending", () => ({
      totalCount: 2,
      items: [
        { path: "src/a.ts", status: "pending", addedLines: 3, deletedLines: 1 },
        { path: "src/b.ts", status: "pending", addedLines: 0, deletedLines: 10 },
      ],
    }));
    const result = await run(withItems, "/review");
    expect(result.lines).toEqual([
      "待审 2 项",
      "[pending] src/a.ts  +3 -1",
      "[pending] src/b.ts  +0 -10",
    ]);

    const empty = new FakeConnection().respond("change-review.pending", () => ({
      items: [],
      totalCount: 0,
    }));
    expect((await run(empty, "/review")).lines).toEqual(["没有待审变更"]);
  });

  it("/approve and /reject take a path or all; failures surface", async () => {
    const connection = new FakeConnection()
      .respond("change-review.approve", () => ({ ok: true }))
      .respond("change-review.approveAll", () => ({ count: 3 }))
      .respond("change-review.reject", (params) =>
        params.path === "bad"
          ? { ok: false, error: "no snapshot" }
          : { ok: true, rolledBack: true },
      )
      .respond("change-review.rejectAll", () => ({ count: 1 }));
    expect((await run(connection, "/approve src/a.ts")).lines).toEqual(["已批准 src/a.ts"]);
    expect(connection.paramsOf("change-review.approve")).toEqual([
      { sessionId: SESSION, path: "src/a.ts" },
    ]);
    expect((await run(connection, "/approve all")).lines).toEqual(["已批准 3 项"]);
    expect((await run(connection, "/reject src/b.ts")).lines).toEqual([
      "已驳回 src/b.ts（文件已回滚）",
    ]);
    expect((await run(connection, "/reject bad")).lines).toEqual(["驳回失败：no snapshot"]);
    expect((await run(connection, "/reject all")).lines).toEqual(["已驳回 1 项"]);
    expect((await run(connection, "/approve")).lines[0]).toMatch(/用法：\/approve/);
  });
});

describe("/resume", () => {
  function connectionWithStatus(
    status: Record<string, unknown>,
    continueResult: Record<string, unknown>,
  ) {
    return new FakeConnection()
      .respond("agent.getResumeStatus", () => status)
      .respond("agent.continue", () => continueResult);
  }
  const interrupted = {
    kind: "crash",
    at: Date.UTC(2026, 10, 30, 9, 5),
    toolCalls: [],
    autoResumes: 0,
  };

  it("status only: interrupted → hint; not interrupted → reason; unsupported", async () => {
    const can = connectionWithStatus({ supported: true, canContinue: true, interrupted }, {});
    expect((await run(can, "/resume")).lines[1]).toBe("可续跑：/resume continue");
    expect((await run(can, "/resume")).lines[0]).toMatch(
      /^上一轮中断（crash，\d\d-\d\d \d\d:\d\d）$/,
    );

    const idle = connectionWithStatus(
      { supported: true, canContinue: false, interrupted: null, reason: "busy" },
      {},
    );
    expect((await run(idle, "/resume")).lines).toEqual(["没有可续跑的中断（busy）"]);
    expect(
      (
        await run(
          connectionWithStatus({ supported: false, canContinue: false, interrupted: null }, {}),
          "/resume",
        )
      ).lines[0],
    ).toMatch(/不支持续跑/);
  });

  it("/resume continue starts a run → waitRun; refusal reasons are printed", async () => {
    const started = connectionWithStatus(
      { supported: true, canContinue: true, interrupted },
      { started: true },
    );
    expect(await run(started, "/resume continue")).toMatchObject({
      waitRun: true,
      lines: ["已续跑（接着上次的上下文）"],
    });
    expect(started.paramsOf("agent.continue")).toEqual([{ sessionId: SESSION }]);
    expect(
      await run(
        connectionWithStatus(
          { supported: true, canContinue: true, interrupted },
          { started: false, reason: "busy" },
        ),
        "/resume c",
      ),
    ).toMatchObject({ lines: ["续跑没启动：busy"] });
    expect(
      (
        await run(
          connectionWithStatus(
            { supported: true, canContinue: false, reason: "not_interrupted" },
            {},
          ),
          "/resume continue",
        )
      ).lines[0],
    ).toMatch(/现在不能续跑：not_interrupted/);
  });
});

describe("/todo", () => {
  it("lists open items with done markers; deleted ones are hidden", async () => {
    const connection = new FakeConnection().respond("todo.list", () => ({
      todos: [
        { id: 1, text: "write tests", done: true },
        { id: 2, text: "ship it", done: false, priority: "high" },
        { id: 3, text: "gone", done: false, deleted: true },
      ],
    }));
    const result = await run(connection, "/todo");
    expect(result.lines).toEqual(["[x] #1 write tests", "[ ] #2 ship it  (high)"]);
    expect(connection.paramsOf("todo.list")).toEqual([{ sessionPath: SESSION_PATH }]);
    expect(
      (
        await run(
          new FakeConnection().respond("todo.list", () => ({ todos: [] })),
          "/todo",
        )
      ).lines,
    ).toEqual(["（没有待办）"]);
  });
});

describe("errors", () => {
  it("RPC errors propagate to the caller", async () => {
    const connection = new FakeConnection().respond("agent.getAvailableModels", () => {
      throw new Error("agent not running");
    });
    await expect(run(connection, "/model")).rejects.toThrow("agent not running");
  });
});
