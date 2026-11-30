/**
 * @vitest-environment node
 *
 * MCP 工具面（cli/lib/mcp-tools.mjs）：工具清单快照、必填校验、send 的阻塞 / 排队 / 串行 / 超时语义、
 * 未决请求不自动应答、agent 没在跑时的启动、各工具的 RPC 映射与错误。连接是假的。
 */
import { describe, expect, it } from "vitest";

import {
  TOOL_NAMES,
  TOOLS,
  buildResponseExample,
  createToolRuntime,
  publicToolList,
  validateArgs,
} from "../../../cli/lib/mcp-tools.mjs";
import { FakeConnection, scheduleEvents, textRun } from "../cli/helpers/fake-connection";

const SESSION = "sess-mcp-1";
const SESSION2 = "sess-mcp-2";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** agent 在跑、send 就推一轮标准事件的假连接 */
function liveConnection(answer = "Hello") {
  const connection = new FakeConnection();
  connection.respond("agent.getState", (params) => ({
    isStreaming: false,
    ...(params.sessionId === SESSION2 ? {} : {}),
  }));
  connection.respond("agent.send", (params) => {
    scheduleEvents(connection, textRun(String(params.sessionId), answer), 1);
    return { ok: true };
  });
  return connection;
}

describe("tool list", () => {
  it("is exactly the 16 tools of the spec (resume_status/resume_continue folded into one `resume`)", () => {
    expect([...TOOL_NAMES]).toEqual([
      "sessions_list",
      "session_create",
      "send",
      "messages",
      "status",
      "respond_ui",
      "abort",
      "steer",
      "resume",
      "compact",
      "models",
      "set_model",
      "review_pending",
      "review_approve",
      "review_reject",
      "snapshot_rollback",
    ]);
    expect(TOOL_NAMES).toHaveLength(16);
  });

  it("every tool has a description and a closed JSON Schema (no handler leaks into tools/list)", () => {
    for (const tool of TOOLS) {
      expect(tool.description.length, tool.name).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const key of tool.inputSchema.required ?? []) {
        expect(tool.inputSchema.properties, `${tool.name}.${key}`).toHaveProperty(key);
      }
    }
    const names = Object.keys(TOOLS[0]).sort();
    expect(names).toEqual(["description", "handler", "inputSchema", "name"]);
    const listed = publicToolList();
    expect(listed).toHaveLength(16);
    expect(listed.every((t) => !("handler" in t))).toBe(true);
  });

  it("session-scoped tools require sessionId", () => {
    for (const name of TOOL_NAMES) {
      if (["sessions_list", "session_create"].includes(name)) continue;
      const tool = TOOLS.find((t) => t.name === name);
      expect(tool?.inputSchema.required, name).toContain("sessionId");
    }
  });
});

describe("validateArgs", () => {
  const send = TOOLS.find((t) => t.name === "send")!;

  it("reports missing required, unknown keys and wrong types; accepts a valid payload", () => {
    expect(validateArgs(send, undefined)).toMatch(/缺少参数：sessionId, content/);
    expect(validateArgs(send, { sessionId: SESSION })).toMatch(/缺少必填参数 "content"/);
    expect(validateArgs(send, { sessionId: SESSION, content: "hi", bogus: 1 })).toMatch(
      /不认识的参数 "bogus"/,
    );
    expect(validateArgs(send, { sessionId: SESSION, content: "hi", timeoutMs: "soon" })).toMatch(
      /timeoutMs" 应为/,
    );
    expect(validateArgs(send, { sessionId: SESSION, content: "hi", waitForSettled: "no" })).toMatch(
      /waitForSettled" 应为布尔值/,
    );
    expect(validateArgs(send, { sessionId: SESSION, content: "hi", timeoutMs: 0 })).toMatch(
      /timeoutMs" 应为/,
    );
    expect(
      validateArgs(send, {
        sessionId: SESSION,
        content: "hi",
        timeoutMs: 500,
        waitForSettled: false,
      }),
    ).toBeNull();
    const respond = TOOLS.find((t) => t.name === "respond_ui")!;
    expect(validateArgs(respond, { sessionId: SESSION, requestId: "r1", response: "yes" })).toMatch(
      /response" 应为对象/,
    );
    const rollback = TOOLS.find((t) => t.name === "snapshot_rollback")!;
    expect(validateArgs(rollback, { sessionId: SESSION, files: "a" })).toMatch(/files" 应为数组/);
    expect(validateArgs(TOOLS.find((t) => t.name === "status")!, [])).toMatch(
      /arguments 必须是对象/,
    );
  });
});

describe("runtime.call · dispatch", () => {
  it("unknown tool / invalid args → ToolError with a code", async () => {
    const runtime = createToolRuntime(liveConnection());
    await expect(runtime.call("nope", {})).rejects.toMatchObject({
      name: "ToolError",
      code: "unknown_tool",
    });
    await expect(runtime.call("send", { sessionId: SESSION })).rejects.toMatchObject({
      name: "ToolError",
      code: "invalid_args",
    });
  });

  it("RPC errors propagate as-is (the entry turns them into isError results)", async () => {
    const connection = liveConnection().respond("agent.setModel", () => {
      throw new Error("Forbidden: session belongs to another user");
    });
    const runtime = createToolRuntime(connection);
    await expect(runtime.call("set_model", { sessionId: SESSION, model: "x/y" })).rejects.toThrow(
      "Forbidden: session belongs to another user",
    );
  });
});

describe("send", () => {
  it("blocks until the run settles and maps the summary (answer, tool calls, usage)", async () => {
    const connection = liveConnection("the answer").respond("agent.getSessionStats", () => ({
      tokens: { input: 10, output: 5, total: 15 },
    }));
    const runtime = createToolRuntime(connection);
    const result = await runtime.call("send", { sessionId: SESSION, content: "do it" });
    expect(result).toEqual({
      sessionId: SESSION,
      outcome: "done",
      answer: "the answer",
      stopReason: "stop",
      errorMessage: null,
      toolCalls: [],
      uiRequests: [],
      notes: [],
      usage: { input: 10, output: 5, total: 15 },
    });
    expect(connection.paramsOf("agent.send")).toEqual([{ sessionId: SESSION, content: "do it" }]);
  });

  it("waitForSettled=false returns immediately as queued without waiting for events", async () => {
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: false,
    }));
    connection.respond("agent.send", () => ({ ok: true })); // 没有 settled 事件
    const runtime = createToolRuntime(connection);
    const result = await runtime.call("send", {
      sessionId: SESSION,
      content: "x",
      waitForSettled: false,
    });
    expect(result).toMatchObject({ sessionId: SESSION, status: "queued" });
    expect(connection.listenerCount(SESSION)).toBe(0);
  });

  it("two sends on the same session run one after another; another session is not blocked", async () => {
    const order: string[] = [];
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: false,
    }));
    connection.respond("agent.send", (params) => {
      const id = String(params.sessionId);
      order.push(`start:${id}:${String(params.content)}`);
      setTimeout(() => {
        order.push(`end:${id}:${String(params.content)}`);
        connection.emit(id, { type: "agent_settled", aborted: false });
      }, 15);
      return { ok: true };
    });
    const runtime = createToolRuntime(connection);
    const a1 = runtime.call("send", { sessionId: SESSION, content: "1" });
    const a2 = runtime.call("send", { sessionId: SESSION, content: "2" });
    const b1 = runtime.call("send", { sessionId: SESSION2, content: "b" });
    await Promise.all([a1, a2, b1]);
    // 同会话串行：第二个 send 在第一个收尾之后才开始；另一个会话不被它挡住
    const at = (entry: string) => order.indexOf(entry);
    expect(order).toHaveLength(6);
    expect(at(`start:${SESSION}:1`)).toBeLessThan(at(`start:${SESSION2}:b`));
    expect(at(`end:${SESSION}:1`)).toBeLessThan(at(`start:${SESSION}:2`));
    expect(at(`start:${SESSION}:2`)).toBeLessThan(at(`end:${SESSION}:2`));
    expect(at(`start:${SESSION2}:b`)).toBeLessThan(at(`end:${SESSION}:1`));
  });

  it("a failing send does not poison the queue for the next one", async () => {
    let calls = 0;
    const connection = liveConnection();
    connection.respond("agent.send", (params) => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      scheduleEvents(connection, textRun(String(params.sessionId), "second ok"), 1);
      return { ok: true };
    });
    const runtime = createToolRuntime(connection);
    await expect(runtime.call("send", { sessionId: SESSION, content: "1" })).rejects.toThrow(
      "发送失败：boom",
    );
    await expect(runtime.call("send", { sessionId: SESSION, content: "2" })).resolves.toMatchObject(
      { outcome: "done", answer: "second ok" },
    );
  });

  it("timeout returns status=running and never aborts the session", async () => {
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: false,
    }));
    connection.respond("agent.send", () => ({ ok: true }));
    const runtime = createToolRuntime(connection, { defaultSendTimeoutMs: 30 });
    const result = await runtime.call("send", { sessionId: SESSION, content: "slow" });
    expect(result).toMatchObject({ sessionId: SESSION, status: "running" });
    expect(String(result.note)).toContain("没有中止");
    expect(connection.paramsOf("agent.abort")).toEqual([]);
    expect(connection.listenerCount(SESSION)).toBe(0);
  });

  it("interactive requests during a send are neither answered nor cancelled (left for status + respond_ui)", async () => {
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: false,
    }));
    const request = { type: "extension_ui_request", id: "r1", method: "confirm", title: "执行？" };
    connection.respond("agent.send", () => {
      scheduleEvents(
        connection,
        [
          [SESSION, request],
          [SESSION, request],
        ],
        1,
      );
      return { ok: true };
    });
    const runtime = createToolRuntime(connection);
    const pending = runtime.call("send", { sessionId: SESSION, content: "x" });
    await sleep(10);
    expect(connection.paramsOf("agent.respondUI")).toEqual([]);
    // 外部 Agent 事后经 respond_ui 回答 → 运行收尾 → send 才返回，并把未决请求列出来
    connection.emit(SESSION, { type: "agent_settled", aborted: false });
    await expect(pending).resolves.toMatchObject({ outcome: "done", uiRequests: ["r1"] });
  });
});

describe("agent not running", () => {
  it("send starts the agent when projectPath (or a known session) tells it how", async () => {
    const connection = new FakeConnection()
      .respond("agent.getState", () => null)
      .respond("project.scanSessions", () => ({
        sessions: [{ sessionId: SESSION, sessionPath: "/tmp/s.jsonl" }],
      }));
    connection.respond("agent.start", () => ({ status: "started" }));
    connection.respond("agent.send", (params) => {
      scheduleEvents(connection, textRun(String(params.sessionId), "started"), 1);
      return { ok: true };
    });
    const runtime = createToolRuntime(connection);
    await expect(
      runtime.call("send", { sessionId: SESSION, content: "x", projectPath: "/tmp/p" }),
    ).resolves.toMatchObject({ answer: "started" });
    expect(connection.paramsOf("agent.start")).toEqual([
      { sessionId: SESSION, projectPath: "/tmp/p", sessionPath: "/tmp/s.jsonl" },
    ]);

    // 没给 projectPath 又不认识这个会话：明确报错让人补，不猜
    const blind = new FakeConnection()
      .respond("agent.getState", () => null)
      .respond("project.scanSessions", () => ({ sessions: [] }));
    const runtime2 = createToolRuntime(blind);
    await expect(
      runtime2.call("send", { sessionId: "unknown-session", content: "x" }),
    ).rejects.toMatchObject({
      name: "ToolError",
      code: "agent_not_running",
      message: expect.stringContaining("projectPath"),
    });
    expect(blind.paramsOf("agent.start")).toEqual([]);
  });

  it("a session created in this process can be restarted later without projectPath; the memory is bounded", async () => {
    const connection = new FakeConnection()
      .respond("session.create", () => ({ sessionId: "created-1", sessionPath: "/tmp/c.jsonl" }))
      .respond("agent.getState", () => null)
      .respond("agent.start", () => ({ status: "started" }));
    connection.respond("agent.send", (params) => {
      scheduleEvents(connection, textRun(String(params.sessionId), "again"), 1);
      return { ok: true };
    });
    const runtime = createToolRuntime(connection);
    const created = await runtime.call("session_create", { projectPath: "/tmp/p" });
    expect(created).toEqual({
      sessionId: "created-1",
      sessionPath: "/tmp/c.jsonl",
      projectPath: "/tmp/p",
    });
    await expect(
      runtime.call("send", { sessionId: "created-1", content: "x" }),
    ).resolves.toMatchObject({ answer: "again" });
    expect(connection.paramsOf("agent.start")).toEqual([
      { sessionId: "created-1", projectPath: "/tmp/p", sessionPath: "/tmp/c.jsonl" },
    ]);

    const bounded = new FakeConnection().respond("session.create", (_, call) => ({
      sessionId: String(call.params.projectPath),
      sessionPath: "/tmp/x.jsonl",
    }));
    const runtime3 = createToolRuntime(bounded);
    for (let i = 0; i < 205; i += 1)
      await runtime3.call("session_create", { projectPath: `s-${i}` });
    // 超过上限后最早的被忘掉：再要启动它就得给 projectPath；最近的还记得，能自己拉起来
    bounded
      .respond("agent.getState", () => null)
      .respond("project.scanSessions", () => ({ sessions: [] }));
    await expect(
      runtime3.call("send", { sessionId: "s-0", content: "x", waitForSettled: false }),
    ).rejects.toMatchObject({ code: "agent_not_running" });
    expect(
      bounded.calls.some((c) => c.method === "agent.start" && c.params.sessionId === "s-0"),
    ).toBe(false);
    await expect(
      runtime3.call("send", { sessionId: "s-204", content: "x", waitForSettled: false }),
    ).resolves.toMatchObject({ status: "queued" });
    expect(bounded.paramsOf("agent.start")).toEqual([
      { sessionId: "s-204", projectPath: "s-204", sessionPath: "/tmp/x.jsonl" },
    ]);
  });
});

describe("other tools", () => {
  it("sessions_list merges statuses and sorts by updatedAt", async () => {
    const connection = new FakeConnection()
      .respond("project.scanSessions", () => ({
        sessions: [
          {
            sessionId: "a",
            name: "",
            firstMessage: "first a",
            messageCount: 1,
            updatedAt: 10,
            createdAt: 1,
            sessionPath: "/a",
          },
          {
            sessionId: "b",
            name: "B",
            messageCount: 2,
            updatedAt: 20,
            createdAt: 2,
            sessionPath: "/b",
          },
        ],
      }))
      .respond("agent.batchGetSessionsStatus", () => [{ sessionId: "b", status: "streaming" }]);
    const result = await createToolRuntime(connection).call("sessions_list", {
      projectPath: "/tmp/p",
    });
    expect(connection.paramsOf("project.scanSessions")).toEqual([{ projectPath: "/tmp/p" }]);
    expect(result.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(["b", "a"]);
    expect(result.sessions[0]).toMatchObject({
      sessionId: "b",
      name: "B",
      agentStatus: "streaming",
    });
    expect(result.sessions[1]).toMatchObject({
      sessionId: "a",
      name: "first a",
      agentStatus: "stopped",
    });
  });

  it("messages compacts UI messages and passes the cursor", async () => {
    const connection = new FakeConnection().respond("agent.getFullMessages", () => ({
      messages: [
        { role: "user", id: "e1", content: [{ type: "text", text: "hello" }] },
        {
          role: "assistant",
          id: "e2",
          content: [
            { type: "text", text: "hi" },
            { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
          ],
          provider: "mock",
          model: "m1",
          stopReason: "toolUse",
        },
        {
          role: "toolResult",
          id: "e3",
          toolName: "bash",
          toolCallId: "t1",
          isError: false,
          content: [{ type: "text", text: "file" }],
        },
      ],
      hasMore: false,
      nextCursor: null,
      totalCount: 3,
    }));
    const result = await createToolRuntime(connection).call("messages", {
      sessionId: SESSION,
      limit: 3,
      afterEntryId: "e0",
    });
    expect(connection.paramsOf("agent.getFullMessages")).toEqual([
      { sessionId: SESSION, limit: 3, afterEntryId: "e0" },
    ]);
    expect(result.messages).toEqual([
      { role: "user", entryId: "e1", text: "hello" },
      {
        role: "assistant",
        entryId: "e2",
        stopReason: "toolUse",
        model: "mock/m1",
        text: 'hi\n[调用工具 bash({"command":"ls"})]',
      },
      {
        role: "toolResult",
        entryId: "e3",
        toolName: "bash",
        toolCallId: "t1",
        isError: false,
        text: "file",
      },
    ]);
    expect(result).toMatchObject({ hasMore: false, totalCount: 3, nextCursor: null });
  });

  it("status reports streaming, model, queue and the interactive pending requests with their question text", async () => {
    const connection = new FakeConnection()
      .respond("agent.getStatus", () => ({ status: "streaming" }))
      .respond("agent.getState", () => ({
        isStreaming: true,
        model: { provider: "mock", id: "mock-1" },
        pendingUIRequests: [
          {
            id: "r1",
            method: "askUserQuestion",
            title: "Pick",
            questions: [
              {
                id: "q",
                header: "H",
                question: "Which?",
                options: [
                  { label: "A", description: "a" },
                  { label: "B", description: "b" },
                ],
              },
            ],
          },
          { id: "n1", method: "notify", message: "x" },
        ],
      }))
      .respond("agent.getQueue", () => ({ steering: ["s1"], followUp: [] }));
    const result = await createToolRuntime(connection).call("status", { sessionId: SESSION });
    expect(result).toEqual({
      sessionId: SESSION,
      status: "streaming",
      isStreaming: true,
      model: "mock/mock-1",
      queue: { steering: ["s1"], followUp: [] },
      pendingUIRequests: [
        {
          id: "r1",
          method: "askUserQuestion",
          title: "Pick",
          permission: null,
          question: expect.arrayContaining(["1. Which?", "   a. A — a"]),
          // 外部 Agent 靠这两样构造 respond_ui：结构化的问题 + 一份能直接用的回答示例
          questions: [
            {
              id: "q",
              header: "H",
              question: "Which?",
              multiSelect: false,
              options: [
                { label: "A", description: "a" },
                { label: "B", description: "b" },
              ],
            },
          ],
          responseExample: { action: "responded", answers: { q: { selected: ["A"] } } },
        },
      ],
    });
  });

  it("status describes a permission request the way an external agent needs it (structured + example = allow once)", async () => {
    const connection = new FakeConnection()
      .respond("agent.getStatus", () => ({ status: "streaming" }))
      .respond("agent.getState", () => ({
        isStreaming: true,
        pendingUIRequests: [
          {
            id: "p1",
            method: "askUserQuestion",
            title: "Confirm command",
            message: "Run command flagged for recursive rm?",
            permissionMeta: {
              type: "permission_runtime",
              provider: "dangerous-command",
              subject: "command.run",
              metadata: { toolName: "bash", command: "rm -rf ./scratch-dir", patternId: "rm-rf" },
            },
            questions: [
              {
                id: "permission",
                header: "Permission",
                question: "Run command flagged for recursive rm?",
                options: [{ label: "1. Allow once" }, { label: "2. Deny once" }],
              },
            ],
          },
        ],
      }));
    const result = await createToolRuntime(connection).call("status", { sessionId: SESSION });
    const pending = result.pendingUIRequests[0];
    expect(pending).toMatchObject({
      id: "p1",
      permission: "permission_runtime",
      questions: [
        { id: "permission", options: [{ label: "1. Allow once" }, { label: "2. Deny once" }] },
      ],
      responseExample: {
        action: "responded",
        answers: { permission: { selected: ["1. Allow once"] } },
      },
    });
    expect(pending.question.join("\n")).toContain("rm -rf ./scratch-dir");
    // 通知这类单向请求不进未决列表
    expect(result.pendingUIRequests).toHaveLength(1);
  });

  it("buildResponseExample follows the upstream parser for each interactive method", () => {
    expect(buildResponseExample({ method: "confirm" })).toEqual({ confirmed: true });
    expect(buildResponseExample({ method: "select", options: ["a", "b"] })).toEqual({ value: "a" });
    expect(buildResponseExample({ method: "input" })).toEqual({ value: "…" });
    expect(buildResponseExample({ method: "editor" })).toEqual({ value: "…" });
    expect(buildResponseExample({ method: "askUserQuestion", questions: [] })).toEqual({
      action: "responded",
      answers: {},
    });
  });

  it("respond_ui / steer / set_model / compact forward to the matching RPC", async () => {
    const connection = new FakeConnection()
      .respond("agent.respondUI", () => ({ ok: true }))
      .respond("agent.setModel", (params) => ({
        provider: String(params.model).split("/")[0],
        id: "m",
      }))
      .respond("agent.compact", () => ({ summary: "s".repeat(3000), tokensBefore: 1000 }));
    const runtime = createToolRuntime(connection);
    expect(
      await runtime.call("respond_ui", {
        sessionId: SESSION,
        requestId: "r1",
        response: { confirmed: true },
      }),
    ).toEqual({
      ok: true,
      sessionId: SESSION,
      requestId: "r1",
    });
    expect(connection.paramsOf("agent.respondUI")).toEqual([
      { sessionId: SESSION, requestId: "r1", response: { confirmed: true } },
    ]);
    expect(await runtime.call("steer", { sessionId: SESSION, message: "note this" })).toEqual({
      ok: true,
      sessionId: SESSION,
    });
    expect(connection.paramsOf("agent.steer")).toEqual([
      { sessionId: SESSION, content: "note this" },
    ]);
    expect(await runtime.call("set_model", { sessionId: SESSION, model: "mock/m" })).toEqual({
      sessionId: SESSION,
      model: "mock/m",
    });
    const compacted = await runtime.call("compact", {
      sessionId: SESSION,
      instructions: "keep conclusions",
    });
    expect(connection.paramsOf("agent.compact")).toEqual([
      { sessionId: SESSION, customInstructions: "keep conclusions" },
    ]);
    expect(compacted.tokensBefore).toBe(1000);
    expect(String(compacted.summary)).toContain("已截断");
  });

  it("models lists provider/id and marks the current one", async () => {
    const connection = new FakeConnection()
      .respond("agent.getAvailableModels", () => [
        { provider: "mock", id: "mock-1", name: "Mock", contextWindow: 128000, reasoning: false },
        { provider: "x", id: "y", name: "Y", contextWindow: 1, reasoning: true },
      ])
      .respond("agent.getState", () => ({ model: { provider: "x", id: "y" } }));
    const result = await createToolRuntime(connection).call("models", { sessionId: SESSION });
    expect(result).toEqual({
      sessionId: SESSION,
      current: "x/y",
      models: [
        { model: "mock/mock-1", name: "Mock", contextWindow: 128000, reasoning: false },
        { model: "x/y", name: "Y", contextWindow: 1, reasoning: true },
      ],
    });
  });

  it("abort stops the run (or reports already idle)", async () => {
    const streaming = new FakeConnection().respond("agent.getState", () => ({ isStreaming: true }));
    streaming.respond("agent.abort", () => {
      setTimeout(() => streaming.emit(SESSION, { type: "agent_settled", aborted: true }), 1);
      return { ok: true };
    });
    expect(await createToolRuntime(streaming).call("abort", { sessionId: SESSION })).toEqual({
      ok: true,
      sessionId: SESSION,
      aborted: true,
      alreadyIdle: false,
    });

    const idle = new FakeConnection()
      .respond("agent.getState", () => null)
      .respond("agent.abort", () => ({ ok: true }));
    expect(await createToolRuntime(idle).call("abort", { sessionId: SESSION })).toMatchObject({
      ok: true,
      alreadyIdle: true,
    });
  });

  it("resume: status by default, continue on request, refusals become ToolError", async () => {
    const status = {
      supported: true,
      canContinue: true,
      interrupted: { kind: "crash", toolCalls: [], autoResumes: 0 },
    };
    const connection = new FakeConnection()
      .respond("agent.getResumeStatus", () => status)
      .respond("agent.continue", () => ({ started: true }));
    const runtime = createToolRuntime(connection);
    expect(await runtime.call("resume", { sessionId: SESSION })).toMatchObject({
      sessionId: SESSION,
      canContinue: true,
      interrupted: { kind: "crash" },
    });
    expect(connection.paramsOf("agent.continue")).toEqual([]);
    expect(await runtime.call("resume", { sessionId: SESSION, continue: true })).toEqual({
      sessionId: SESSION,
      started: true,
    });

    const busy = new FakeConnection().respond("agent.getResumeStatus", () => ({
      supported: true,
      canContinue: false,
      reason: "busy",
    }));
    await expect(
      createToolRuntime(busy).call("resume", { sessionId: SESSION, continue: true }),
    ).rejects.toMatchObject({ code: "busy" });
    const unsupported = new FakeConnection().respond("agent.getResumeStatus", () => ({
      supported: false,
      canContinue: false,
    }));
    await expect(
      createToolRuntime(unsupported).call("resume", { sessionId: SESSION, continue: true }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("review_pending / review_approve / review_reject", async () => {
    const connection = new FakeConnection()
      .respond("change-review.pending", () => ({
        totalCount: 1,
        items: [
          {
            path: "a.ts",
            status: "pending",
            addedLines: 2,
            deletedLines: 1,
            unifiedDiff: "--- a\n+++ a",
          },
        ],
      }))
      .respond("change-review.approve", () => ({ ok: true }))
      .respond("change-review.approveAll", () => ({ count: 2 }))
      .respond("change-review.reject", (params) =>
        params.path === "bad"
          ? { ok: false, error: "no snapshot" }
          : { ok: true, rolledBack: true },
      );
    const runtime = createToolRuntime(connection);
    expect(await runtime.call("review_pending", { sessionId: SESSION })).toEqual({
      sessionId: SESSION,
      totalCount: 1,
      items: [
        {
          path: "a.ts",
          status: "pending",
          addedLines: 2,
          deletedLines: 1,
          unifiedDiff: "--- a\n+++ a",
        },
      ],
    });
    expect(await runtime.call("review_approve", { sessionId: SESSION, path: "a.ts" })).toEqual({
      sessionId: SESSION,
      action: "approve",
      path: "a.ts",
      rolledBack: false,
    });
    expect(await runtime.call("review_approve", { sessionId: SESSION, all: true })).toEqual({
      sessionId: SESSION,
      action: "approve",
      count: 2,
    });
    expect(await runtime.call("review_reject", { sessionId: SESSION, path: "b.ts" })).toEqual({
      sessionId: SESSION,
      action: "reject",
      path: "b.ts",
      rolledBack: true,
    });
    await expect(
      runtime.call("review_reject", { sessionId: SESSION, path: "bad" }),
    ).rejects.toMatchObject({
      code: "review_failed",
      message: expect.stringContaining("no snapshot"),
    });
    await expect(runtime.call("review_approve", { sessionId: SESSION })).rejects.toMatchObject({
      code: "missing_path",
    });
  });

  it("snapshot_rollback picks the latest snapshot by stepIndex, forwards files, and surfaces failures", async () => {
    const connection = new FakeConnection()
      .respond("snapshot.list", () => [
        { id: "s1", stepIndex: 1 },
        { id: "s3", stepIndex: 3 },
        { id: "s2", stepIndex: 2 },
      ])
      .respond("snapshot.rollback", (params) =>
        params.snapshotId === "s-bad"
          ? { ok: false, error: "missing blob" }
          : { ok: true, restoredFiles: ["a"] },
      );
    const runtime = createToolRuntime(connection);
    expect(await runtime.call("snapshot_rollback", { sessionId: SESSION })).toEqual({
      sessionId: SESSION,
      snapshotId: "s3",
      restoredFiles: ["a"],
    });
    expect(connection.paramsOf("snapshot.rollback")).toEqual([
      { sessionId: SESSION, snapshotId: "s3" },
    ]);
    expect(
      await runtime.call("snapshot_rollback", {
        sessionId: SESSION,
        snapshotId: "s9",
        files: ["x"],
      }),
    ).toEqual({ sessionId: SESSION, snapshotId: "s9", restoredFiles: ["a"] });
    await expect(
      runtime.call("snapshot_rollback", { sessionId: SESSION, snapshotId: "s-bad" }),
    ).rejects.toMatchObject({ code: "rollback_failed" });

    const none = new FakeConnection().respond("snapshot.list", () => []);
    await expect(
      createToolRuntime(none).call("snapshot_rollback", { sessionId: SESSION }),
    ).rejects.toMatchObject({ code: "no_snapshot" });
  });
});
