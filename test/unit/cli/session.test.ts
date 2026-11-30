/**
 * @vitest-environment node
 *
 * 会话流程（cli/lib/session.mjs）：建会话 → 订阅 → 发送 → 等收尾，UI 请求的应答，
 * 超时 / 中断 / 断线重连的收口。连接是假的（helpers/fake-connection.ts），事件按真实形状推。
 */
import { describe, expect, it } from "vitest";

import {
  SessionError,
  fetchPendingUiRequests,
  findSessionByIdPrefix,
  openSession,
  sendAndWait,
  stopRun,
  waitForSettled,
} from "../../../cli/lib/session.mjs";
import {
  FakeConnection,
  messageEnd,
  scheduleEvents,
  textDelta,
  textRun,
  toolEnd,
  toolStart,
} from "./helpers/fake-connection";

const PROJECT = "/tmp/project";
const SESSION = "s-1";

/** send / steer / followUp 任一被调用就推一轮标准事件 */
function scriptRun(
  connection: FakeConnection,
  options: { answer?: string; stopReason?: string; events?: Array<[string, unknown]> } = {},
) {
  const responder = (params: Record<string, unknown>) => {
    const sessionId = String(params.sessionId);
    scheduleEvents(
      connection,
      options.events ?? textRun(sessionId, options.answer ?? "Hello", options.stopReason),
      1,
    );
    return { ok: true };
  };
  connection.respond("agent.send", responder);
  connection.respond("agent.steer", responder);
  connection.respond("agent.followUp", responder);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("openSession", () => {
  it("creates a session when no id is given, then starts the agent with the returned path", async () => {
    const connection = new FakeConnection().respond("session.create", () => ({
      sessionId: SESSION,
      sessionPath: "/tmp/s.jsonl",
    }));
    const opened = await openSession(connection, { projectPath: PROJECT });
    expect(opened).toEqual({
      sessionId: SESSION,
      sessionPath: "/tmp/s.jsonl",
      projectPath: PROJECT,
    });
    expect(connection.paramsOf("session.create")).toEqual([{ projectPath: PROJECT }]);
    expect(connection.paramsOf("agent.start")).toEqual([
      { sessionId: SESSION, projectPath: PROJECT, sessionPath: "/tmp/s.jsonl" },
    ]);
  });

  it("resolves the sessionPath from project.scanSessions when only an id is given", async () => {
    const connection = new FakeConnection().respond("project.scanSessions", () => ({
      sessions: [{ sessionId: SESSION, sessionPath: "/tmp/other.jsonl" }],
    }));
    const opened = await openSession(connection, { projectPath: PROJECT, sessionId: SESSION });
    expect(opened.sessionPath).toBe("/tmp/other.jsonl");
    expect(connection.paramsOf("session.create")).toEqual([]);
  });

  it("session_not_found when the id is unknown to the project", async () => {
    const connection = new FakeConnection().respond("project.scanSessions", () => ({
      sessions: [],
    }));
    await expect(
      openSession(connection, { projectPath: PROJECT, sessionId: "nope" }),
    ).rejects.toMatchObject({
      name: "SessionError",
      code: "session_not_found",
    });
    expect(connection.paramsOf("agent.start")).toEqual([]);
  });
});

describe("findSessionByIdPrefix / fetchPendingUiRequests", () => {
  it("matches exact id first, then a unique prefix, else null", async () => {
    const sessions = [
      { sessionId: "abcd1111", sessionPath: "/a" },
      { sessionId: "abcd2222", sessionPath: "/b" },
    ];
    const connection = new FakeConnection().respond("project.scanSessions", () => ({ sessions }));
    expect((await findSessionByIdPrefix(connection, PROJECT, "abcd2222"))?.sessionPath).toBe("/b");
    expect((await findSessionByIdPrefix(connection, PROJECT, "abcd2"))?.sessionPath).toBe("/b");
    expect(await findSessionByIdPrefix(connection, PROJECT, "abcd")).toBeNull();
    expect(await findSessionByIdPrefix(connection, PROJECT, "zzz")).toBeNull();
  });

  it("keeps only interactive requests from getState().pendingUIRequests", async () => {
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: true,
      pendingUIRequests: [
        { id: "r1", method: "select", options: ["a"] },
        { id: "n1", method: "notify", message: "x" },
        { id: "r2", method: "askUserQuestion", questions: [] },
      ],
    }));
    expect(
      (await fetchPendingUiRequests(connection, SESSION)).map((r: { id: string }) => r.id),
    ).toEqual(["r1", "r2"]);
    expect(await fetchPendingUiRequests(new FakeConnection(), SESSION)).toEqual([]);
  });
});

describe("sendAndWait · text and tools", () => {
  it("subscribes before sending, accumulates text, resolves on agent_settled and unsubscribes", async () => {
    const connection = new FakeConnection();
    let listenersAtSend = -1;
    connection.respond("agent.send", (params) => {
      listenersAtSend = connection.listenerCount(String(params.sessionId));
      scheduleEvents(
        connection,
        [
          [SESSION, { type: "agent_start" }],
          [SESSION, textDelta(0, "Hel", "Hel")],
          [SESSION, textDelta(0, "lo", "Hello")],
          [SESSION, messageEnd("Hello")],
          [SESSION, { type: "agent_settled", aborted: false }],
        ],
        1,
      );
      return { ok: true };
    });
    const actions: Array<{ kind: string }> = [];
    const result = await sendAndWait(connection, {
      sessionId: SESSION,
      content: "hi",
      onAction: (a) => actions.push(a as { kind: string }),
    });
    expect(listenersAtSend).toBe(1);
    expect(result).toMatchObject({ outcome: "done", text: "Hello", tools: [], notes: [] });
    expect(actions.map((a) => a.kind)).toEqual(["start", "text_delta", "text_delta", "settled"]);
    expect(connection.listenerCount(SESSION)).toBe(0);
    expect(connection.paramsOf("agent.send")).toEqual([{ sessionId: SESSION, content: "hi" }]);
  });

  it("uses agent.steer / agent.followUp per deliverAs", async () => {
    for (const deliverAs of ["steer", "followUp", "send"]) {
      const connection = new FakeConnection();
      scriptRun(connection);
      await sendAndWait(connection, { sessionId: SESSION, content: "x", deliverAs });
      expect(
        connection.calls
          .filter((c) => c.method.startsWith("agent.") && c.method !== "agent.stop")
          .map((c) => c.method),
      ).toContain(deliverAs === "send" ? "agent.send" : `agent.${deliverAs}`);
    }
  });

  it("content null = no send, just wait for the run to settle", async () => {
    const connection = new FakeConnection();
    setTimeout(() => {
      connection.emit(SESSION, { type: "agent_start" });
      connection.emit(SESSION, messageEnd("resumed"));
      connection.emit(SESSION, { type: "agent_settled", aborted: false });
    }, 5);
    const result = await sendAndWait(connection, { sessionId: SESSION, content: null });
    expect(result).toMatchObject({ outcome: "done", text: "resumed" });
    expect(connection.calls.map((c) => c.method)).toEqual([]);
  });

  it("records tool calls in order with their one-line output", async () => {
    const connection = new FakeConnection();
    connection.respond("agent.send", () => {
      scheduleEvents(
        connection,
        [
          [SESSION, { type: "agent_start" }],
          [SESSION, toolStart("t1", "bash", { command: "ls" })],
          [SESSION, toolEnd("t1", "bash", "file-a\nfile-b")],
          [SESSION, messageEnd("done")],
          [SESSION, { type: "agent_settled", aborted: false }],
        ],
        1,
      );
      return { ok: true };
    });
    const result = await sendAndWait(connection, { sessionId: SESSION, content: "x" });
    expect(result.tools).toEqual([
      expect.objectContaining({ id: "t1", name: "bash", isError: false }),
    ]);
    expect(result.text).toBe("done");
  });

  it("send failure → SessionError(send_failed) and the subscription is gone", async () => {
    const connection = new FakeConnection().respond("agent.send", () => {
      throw new Error("Session not found");
    });
    await expect(
      sendAndWait(connection, { sessionId: SESSION, content: "x" }),
    ).rejects.toMatchObject({ code: "send_failed" });
    expect(connection.listenerCount(SESSION)).toBe(0);
  });
});

describe("sendAndWait · UI requests", () => {
  const confirmRequest = {
    type: "extension_ui_request",
    id: "r1",
    method: "confirm",
    title: "执行命令？",
  };

  it("answers interactive requests through answerUi → agent.respondUI; duplicates are answered once; waits for respondUI to land", async () => {
    const connection = new FakeConnection();
    let respondLanded = false;
    connection.respond("agent.respondUI", async () => {
      await sleep(20);
      respondLanded = true;
      return { ok: true };
    });
    connection.respond("agent.send", () => {
      scheduleEvents(
        connection,
        [
          [SESSION, confirmRequest],
          [SESSION, confirmRequest], // 事件重发
          [SESSION, messageEnd("done")],
          [SESSION, { type: "agent_settled", aborted: false }],
        ],
        1,
      );
      return { ok: true };
    });
    const asked: unknown[] = [];
    const result = await sendAndWait(connection, {
      sessionId: SESSION,
      content: "x",
      answerUi: async (request) => {
        asked.push(request);
        return { confirmed: true };
      },
    });
    expect(asked).toEqual([expect.objectContaining({ id: "r1" })]);
    expect(connection.paramsOf("agent.respondUI")).toEqual([
      { sessionId: SESSION, requestId: "r1", response: { confirmed: true } },
    ]);
    expect(respondLanded).toBe(true);
    expect(result).toMatchObject({ outcome: "done", uiRequests: ["r1"] });
  });

  it("without an answerer every request is cancelled; a throwing answerer also cancels", async () => {
    const a = new FakeConnection();
    a.respond("agent.send", () => {
      scheduleEvents(
        a,
        [
          [SESSION, confirmRequest],
          [SESSION, messageEnd("done")],
          [SESSION, { type: "agent_settled", aborted: false }],
        ],
        1,
      );
      return { ok: true };
    });
    await sendAndWait(a, { sessionId: SESSION, content: "x" });
    expect(a.paramsOf("agent.respondUI")[0].response).toEqual({ cancelled: true });

    const b = new FakeConnection();
    b.respond("agent.send", () => {
      scheduleEvents(
        b,
        [
          [SESSION, confirmRequest],
          [SESSION, { type: "agent_settled", aborted: false }],
        ],
        1,
      );
      return { ok: true };
    });
    await sendAndWait(b, {
      sessionId: SESSION,
      content: "x",
      answerUi: async () => {
        throw new Error("stdin broke");
      },
    });
    expect(b.paramsOf("agent.respondUI")[0].response).toEqual({ cancelled: true });
  });

  it("one-way requests (notify) are surfaced but never answered", async () => {
    const connection = new FakeConnection();
    connection.respond("agent.send", () => {
      scheduleEvents(
        connection,
        [
          [SESSION, { type: "extension_ui_request", id: "n1", method: "notify", message: "hi" }],
          [SESSION, { type: "agent_settled", aborted: false }],
        ],
        1,
      );
      return { ok: true };
    });
    const actions: Array<{ kind: string }> = [];
    await sendAndWait(connection, {
      sessionId: SESSION,
      content: "x",
      onAction: (a) => actions.push(a as { kind: string }),
    });
    expect(actions.map((a) => a.kind)).toContain("ui_request");
    expect(connection.paramsOf("agent.respondUI")).toEqual([]);
  });
});

describe("sendAndWait · timeout / abort / disconnect", () => {
  it("timeout → SessionError(timeout), the session is NOT aborted, the listener is removed", async () => {
    const connection = new FakeConnection().respond("agent.send", () => ({ ok: true }));
    await expect(
      sendAndWait(connection, { sessionId: SESSION, content: "x", timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(connection.paramsOf("agent.abort")).toEqual([]);
    expect(connection.listenerCount(SESSION)).toBe(0);
  });

  it("signal abort → resolves with abortedWait and stops listening (no abort RPC either)", async () => {
    const connection = new FakeConnection().respond("agent.send", () => ({ ok: true }));
    const controller = new AbortController();
    const pending = sendAndWait(connection, {
      sessionId: SESSION,
      content: "x",
      signal: controller.signal,
    });
    await sleep(10);
    controller.abort();
    await expect(pending).resolves.toMatchObject({ abortedWait: true });
    expect(connection.listenerCount(SESSION)).toBe(0);
    expect(connection.paramsOf("agent.abort")).toEqual([]);
  });

  it("reconnect failure → SessionError(disconnected)", async () => {
    const connection = new FakeConnection().respond("agent.send", () => ({ ok: true }));
    const pending = sendAndWait(connection, { sessionId: SESSION, content: "x" });
    await sleep(10);
    connection.setStatus("failed", { attempts: 5 });
    await expect(pending).rejects.toMatchObject({ code: "disconnected" });
    expect(connection.listenerCount(SESSION)).toBe(0);
  });
});

describe("sendAndWait · reconnect recovery", () => {
  it("after reconnect: still streaming → keep waiting and settle normally on agent_settled", async () => {
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: true,
    }));
    connection.respond("agent.send", () => ({ ok: true }));
    const pending = sendAndWait(connection, { sessionId: SESSION, content: "x" });
    await sleep(5);
    connection.setStatus("reconnected", { attempt: 1 });
    await sleep(10);
    connection.emit(SESSION, messageEnd("after reconnect"));
    connection.emit(SESSION, { type: "agent_settled", aborted: false });
    const result = await pending;
    expect(result).toMatchObject({ outcome: "done", text: "after reconnect", notes: [] });
  });

  it("after reconnect: not streaming any more → treat as settled with a note (agent_settled was missed)", async () => {
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: false,
    }));
    connection.respond("agent.send", () => {
      scheduleEvents(connection, [[SESSION, messageEnd("partial answer")]], 1);
      return { ok: true };
    });
    const pending = sendAndWait(connection, { sessionId: SESSION, content: "x" });
    await sleep(5);
    connection.setStatus("reconnected", { attempt: 1 });
    const result = await pending;
    expect(result).toMatchObject({
      outcome: "done",
      text: "partial answer",
      notes: ["断线期间可能漏了部分事件"],
    });
    expect(connection.listenerCount(SESSION)).toBe(0);
  });

  it("after reconnect: pending UI requests from getState are asked again; already-answered ones are not", async () => {
    const asked: string[] = [];
    const state = { pendingUIRequests: [] as Array<Record<string, unknown>> };
    const connection = new FakeConnection().respond("agent.getState", () => ({
      isStreaming: true,
      pendingUIRequests: state.pendingUIRequests,
    }));
    connection.respond("agent.send", () => ({ ok: true }));
    const pending = sendAndWait(connection, {
      sessionId: SESSION,
      content: "x",
      answerUi: async (request) => {
        asked.push((request as { id: string }).id);
        return { cancelled: true };
      },
    });
    // 先来一个 r1 并答掉
    connection.emit(SESSION, {
      type: "extension_ui_request",
      id: "r1",
      method: "confirm",
      title: "1",
    });
    await sleep(5);
    // 断线重连后 getState 说 r1、r2 都未决：r1 不重复问，r2 要问
    state.pendingUIRequests = [
      { id: "r1", method: "confirm" },
      { id: "r2", method: "select", options: ["a"] },
    ];
    connection.setStatus("reconnected", { attempt: 1 });
    await sleep(10);
    expect(asked).toEqual(["r1", "r2"]);
    connection.emit(SESSION, { type: "agent_settled", aborted: false });
    await pending;
  });
});

describe("stopRun / waitForSettled", () => {
  it("stopRun aborts then waits for agent_settled while still streaming", async () => {
    const connection = new FakeConnection().respond("agent.abort", () => {
      setTimeout(() => connection.emit(SESSION, { type: "agent_settled", aborted: true }), 2);
      return { ok: true };
    });
    connection.respond("agent.getState", () => ({ isStreaming: true }));
    await expect(stopRun(connection, SESSION)).resolves.toEqual({ aborted: true });
    expect(connection.paramsOf("agent.abort")).toEqual([{ sessionId: SESSION }]);

    const idle = new FakeConnection().respond("agent.abort", () => {
      throw new Error("not running");
    });
    idle.respond("agent.getState", () => ({ isStreaming: false }));
    // 已经 idle：abort 报错不要紧，状态说不在跑就直接返回，不等永远不会来的 settled
    await expect(stopRun(idle, SESSION, { waitMs: 20 })).resolves.toEqual({
      aborted: true,
      alreadyIdle: true,
    });

    const unborn = new FakeConnection().respond("agent.getState", () => null);
    await expect(stopRun(unborn, SESSION, { waitMs: 20 })).resolves.toEqual({
      aborted: true,
      alreadyIdle: true,
    });
  });

  it("waitForSettled resolves on agent_settled and rejects on timeout", async () => {
    const connection = new FakeConnection();
    setTimeout(() => connection.emit(SESSION, { type: "agent_settled", aborted: false }), 2);
    await expect(waitForSettled(connection, SESSION, 500)).resolves.toEqual({ aborted: false });
    await expect(waitForSettled(connection, SESSION, 20)).rejects.toBeInstanceOf(SessionError);
    expect(connection.listenerCount(SESSION)).toBe(0);
  });
});
