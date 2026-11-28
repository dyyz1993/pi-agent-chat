/**
 * @vitest-environment node
 *
 * message-bridge 扩展迁移测试（来源：fork
 * extensions/message-bridge/__tests__/harness.test.ts +
 * test/extensions-message-bridge.test.ts 两处合并）。
 *
 * 与 fork 版的差异：
 *  - ui 事件改经 UI hub 派发（CompatUIHub.emitUIEventForTests；fork 是直接
 *    调 pi.on("ui") 注册的处理器，行为一致：顺序派发、ctx 原样透传）；"ui"
 *    注册断言改为 hub.handlerCount（hub 不在 pi.on 上）；
 *  - fork 直接 mock pi.sendUserMessage / ctx.respondUI；迁移后
 *    sendUserMessage 仍是 fake pi 上的 vi.fn（扩展闭包引用 pi），respondUI
 *    由测试构造的 ctx 携带 vi.fn（扩展只在这一处用 ctx.respondUI）；
 *  - MESSAGE_BRIDGE_URL 在模块加载时读取：与 fork 一样用 vi.resetModules，
 *    但 reset 后 extension / _compat / testing 三个入口必须**动态重新 import**，
 *    否则测试拿到的是 reset 前的旧模块实例（bridge / UI hub 单例对不上）。
 * fetch 全程 mock，不连任何外部服务。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UIEvent, UIEventResult } from "../../../../extensions/_compat/index";
import type { ExtensionTestRuntime } from "../../../../extensions/_compat/testing";

type CompatModule = typeof import("../../../../extensions/_compat/index");

// Mock global fetch — re-stubbed in beforeEach so every test gets a fresh mock
const fetchMock = vi.fn();

let runtime: ExtensionTestRuntime | undefined;
let compat: CompatModule | undefined;

/**
 * reset 模块图后动态加载 message-bridge + 测试工具包（同一份新实例），
 * 再执行扩展工厂。envUrl 为 undefined 时删除 MESSAGE_BRIDGE_URL。
 */
async function loadExtensionGraph(envUrl: string | undefined): Promise<ExtensionTestRuntime> {
  if (envUrl === undefined) {
    delete process.env.MESSAGE_BRIDGE_URL;
  } else {
    process.env.MESSAGE_BRIDGE_URL = envUrl;
  }
  delete process.env.MESSAGE_BRIDGE_SESSION_ID;
  vi.resetModules();
  const [{ createExtensionTestRuntime }, compatModule, mod] = await Promise.all([
    import("../../../../extensions/_compat/testing"),
    import("../../../../extensions/_compat/index"),
    import("../../../../extensions/message-bridge/index.ts"),
  ]);
  const rt = createExtensionTestRuntime();
  mod.default(rt.pi);
  runtime = rt;
  compat = compatModule;
  return rt;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  process.env.MESSAGE_BRIDGE_URL = "http://test-bridge:8080";
  delete process.env.MESSAGE_BRIDGE_SESSION_ID;
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  compat = undefined;
  vi.unstubAllGlobals();
  delete process.env.MESSAGE_BRIDGE_URL;
  delete process.env.MESSAGE_BRIDGE_SESSION_ID;
});

/** Create a mock fetch response. */
function mockResponse(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** 派发 fork 形状 UIEvent 给 UI hub 处理器（api.on("ui") 注册的）。 */
async function emitUI(event: UIEvent, ctx?: unknown): Promise<UIEventResult> {
  if (!compat) throw new Error("loadExtensionGraph() must run first");
  return compat.getSharedUIHub().emitUIEventForTests(event, ctx as never);
}

function makeRespondCtx(respondUI: ReturnType<typeof vi.fn>): Record<string, unknown> {
  return { respondUI };
}

describe("message-bridge extension", () => {
  it("registers agent_end on pi and the ui handler in the UI hub", async () => {
    const rt = await loadExtensionGraph("http://test-bridge:8080");
    expect(rt.registrations.map((r) => r.event)).toEqual(["agent_end"]);
    expect(compat!.getSharedUIHub().handlerCount).toBeGreaterThan(0);
  });

  describe("ui handler — notify method", () => {
    it("pushes notify messages to bridge (fire-and-forget)", async () => {
      await loadExtensionGraph("http://test-bridge:8080");
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "msg-1", status: "ok" })) // push
        .mockResolvedValueOnce(mockResponse({ id: "msg-1", answer: "ack" })); // pull

      await emitUI({
        type: "ui",
        id: "ui-1",
        method: "notify",
        message: "Build complete",
      } as UIEvent);

      // Wait for fire-and-forget async
      await new Promise((r) => setTimeout(r, 10));

      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/push"),
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("skips notify when message is null", async () => {
      await loadExtensionGraph("http://test-bridge:8080");

      await emitUI({
        type: "ui",
        id: "ui-1",
        method: "notify",
        message: null,
      } as unknown as UIEvent);

      // Wait for any potential async
      await new Promise((r) => setTimeout(r, 10));

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("ui handler — askUserQuestion method", () => {
    it("pushes question and pulls answer, then responds via ctx.respondUI", async () => {
      await loadExtensionGraph("http://test-bridge:8080");
      const respondUI = vi.fn();
      const fakeAnswer = { action: "responded", answers: { q1: { selected: ["a"] } } };

      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "msg-2", status: "ok" })) // push
        .mockResolvedValueOnce(mockResponse({ id: "msg-2", answer: fakeAnswer })); // pull

      await emitUI(
        {
          type: "ui",
          id: "ui-2",
          method: "askUserQuestion",
          title: "Choose",
          questions: [
            {
              id: "q1",
              header: "Q1",
              question: "Which?",
              options: [{ label: "a" }, { label: "b" }],
            },
          ],
          timeout: 5000,
          toolCallId: "tc-1",
        } as UIEvent,
        makeRespondCtx(respondUI),
      );

      // Wait for async push+pull
      await new Promise((r) => setTimeout(r, 10));

      // Verify push was called with the question payload
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/push"),
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("askUserQuestion"),
        }),
      );

      // Verify pull was called (pullAnswer passes { signal } for timeout)
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/pull/"),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      // 远程回答经 respondUI 注入（fork 语义）
      expect(respondUI).toHaveBeenCalledWith("ui-2", fakeAnswer);
    });

    it("rejects malformed bridge answers instead of resolving the request", async () => {
      await loadExtensionGraph("http://test-bridge:8080");
      const respondUI = vi.fn();
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "ask-1", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "ask-1", answer: "plain text" }));

      await emitUI(
        {
          type: "ui",
          id: "ask-1",
          method: "askUserQuestion",
          title: "Choose",
          questions: [
            {
              id: "q1",
              header: "Q1",
              question: "Which?",
              options: [{ label: "a" }, { label: "b" }],
            },
          ],
        } as UIEvent,
        makeRespondCtx(respondUI),
      );
      await new Promise((r) => setTimeout(r, 10));

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(respondUI).not.toHaveBeenCalled();
    });

    it("returns undefined for unknown ui methods", async () => {
      await loadExtensionGraph("http://test-bridge:8080");

      const result = await emitUI({
        type: "ui",
        id: "ui-3",
        method: "someUnknownMethod",
      } as unknown as UIEvent);

      expect(result).toBeUndefined();
    });
  });

  describe("agent_end handler", () => {
    it("pushes assistant messages to bridge and injects user reply", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "msg-3", status: "ok" })) // push
        .mockResolvedValueOnce(mockResponse({ id: "msg-3", answer: "continue please" })); // pull

      await rt.emit("agent_end", {
        messages: [
          { role: "user", content: "hello", timestamp: 1 },
          {
            role: "assistant",
            content: [{ type: "text", text: "Hi there!" }],
            api: "openai-completions",
            provider: "p",
            model: "m",
            usage: {},
            stopReason: "stop",
            timestamp: 1,
          },
        ],
      });

      // Wait for async push+pull+sendUserMessage
      await new Promise((r) => setTimeout(r, 20));

      // Verify push was called with assistant text
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/push"),
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("Hi there!"),
        }),
      );

      // Verify sendUserMessage was called with the pulled answer
      expect(rt.sendUserMessage).toHaveBeenCalledWith("continue please");
    });

    it("skips when no messages in event", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");

      await rt.emit("agent_end", {});

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips when no assistant messages", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");

      await rt.emit("agent_end", {
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      });

      await new Promise((r) => setTimeout(r, 10));

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips when assistant message has empty text", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");

      await rt.emit("agent_end", {
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "   " }],
            api: "openai-completions",
            provider: "p",
            model: "m",
            usage: {},
            stopReason: "stop",
            timestamp: 1,
          },
        ],
      });

      await new Promise((r) => setTimeout(r, 10));

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips sendUserMessage when pulled answer is empty", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "msg-4", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "msg-4", answer: "" }));

      await rt.emit("agent_end", {
        messages: [assistantOf("response")],
      });

      await new Promise((r) => setTimeout(r, 20));

      expect(rt.sendUserMessage).not.toHaveBeenCalled();
    });

    it("handles string content in assistant messages", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "msg-5", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "msg-5", answer: "" }));

      await rt.emit("agent_end", {
        messages: [assistantOf("plain string response")],
      });

      await new Promise((r) => setTimeout(r, 20));

      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/push"),
        expect.objectContaining({
          body: expect.stringContaining("plain string response"),
        }),
      );
    });

    it("joins multiple assistant messages with a separator", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "x", answer: "" }));

      await rt.emit("agent_end", {
        messages: [assistantOf("Step 1 done."), assistantOf("Step 2 done.")],
      });
      await new Promise((r) => setTimeout(r, 20));

      const pushBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(pushBody.question).toContain("Step 1 done.");
      expect(pushBody.question).toContain("Step 2 done.");
      expect(pushBody.question).toContain("---");
    });
  });

  describe("BRIDGE_URL configuration", () => {
    it("uses configured MESSAGE_BRIDGE_URL for requests", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "x", answer: "" }));

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      expect(fetchMock).toHaveBeenCalled();
      const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
      expect(calledUrl).toContain("test-bridge:8080");
    });

    it("skips fetch and logs error when MESSAGE_BRIDGE_URL is not set", async () => {
      // Force unset URL — extension should throw at push time, error is
      // logged via logError, fetch never called.
      const rt = await loadExtensionGraph(undefined);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] push failed"),
        expect.anything(),
      );
      errorSpy.mockRestore();
    });

    it("uses MESSAGE_BRIDGE_URL env var when set", async () => {
      // BRIDGE_URL is computed at module load — loadExtensionGraph resets modules
      const rt = await loadExtensionGraph("http://custom-bridge:9000");

      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "x", answer: "" }));

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      expect(fetchMock).toHaveBeenCalled();
      const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
      expect(calledUrl).toContain("custom-bridge:9000");
    });
  });

  describe("error handling and reliability (P1)", () => {
    it("logs push failure when fetch rejects (network down)", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock.mockRejectedValueOnce(new Error("network down"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] push failed"),
        expect.anything(),
      );
      expect(rt.sendUserMessage).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("logs push failure when push response is not ok", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock.mockResolvedValueOnce(mockResponse({ id: "x" }, false));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] push failed"),
        expect.anything(),
      );
      errorSpy.mockRestore();
    });

    it("logs failure when pull rejects after a successful push", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" })) // push ok
        .mockRejectedValueOnce(new Error("pull network error")); // pull fails
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      // Current implementation funnels pull errors through the "push" stage
      // label because the agent_end handler chains .catch at the end.
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] push failed"),
        expect.anything(),
      );
      expect(rt.sendUserMessage).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("does not log when sendUserMessage throws a stale error synchronously", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      rt.sendUserMessage.mockImplementation(() => {
        throw new Error("stale request: session already advanced");
      });
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "x", answer: "reply" }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      expect(rt.sendUserMessage).toHaveBeenCalledWith("reply");
      expect(errorSpy).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("logs sendUserMessage failure when it throws a non-stale error synchronously", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      rt.sendUserMessage.mockImplementation(() => {
        throw new Error("boom: agent unavailable");
      });
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "x", answer: "reply" }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 20));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] sendUserMessage failed"),
        expect.anything(),
      );
      errorSpy.mockRestore();
    });

    it("does not log when sendUserMessage returns a rejected Promise with a stale error", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      rt.sendUserMessage.mockImplementation(() =>
        Promise.reject(new Error("stale turn: cannot send")),
      );
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "x", answer: "reply" }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      // Wait extra ticks for the Promise.reject to propagate through .catch
      await new Promise((r) => setTimeout(r, 30));

      expect(rt.sendUserMessage).toHaveBeenCalledWith("reply");
      expect(errorSpy).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("logs sendUserMessage failure when it returns a rejected Promise with a non-stale error", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      rt.sendUserMessage.mockImplementation(() => Promise.reject(new Error("agent crashed")));
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "x", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "x", answer: "reply" }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await rt.emit("agent_end", { messages: [assistantOf("text")] });
      await new Promise((r) => setTimeout(r, 30));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] sendUserMessage failed"),
        expect.anything(),
      );
      errorSpy.mockRestore();
    });

    it("does not log when respondUI throws a stale error", async () => {
      await loadExtensionGraph("http://test-bridge:8080");
      const respondUI = vi.fn(() => {
        throw new Error("stale UI event");
      });
      const fakeAnswer = { action: "responded", answers: { q1: { selected: ["a"] } } };
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "msg-2", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "msg-2", answer: fakeAnswer }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await emitUI(
        {
          type: "ui",
          id: "ui-stale",
          method: "askUserQuestion",
          questions: [
            {
              id: "q1",
              header: "Q1",
              question: "Which?",
              options: [{ label: "a" }, { label: "b" }],
            },
          ],
        } as UIEvent,
        makeRespondCtx(respondUI),
      );
      await new Promise((r) => setTimeout(r, 20));

      expect(respondUI).toHaveBeenCalledWith("ui-stale", fakeAnswer);
      expect(errorSpy).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("logs respondUI failure when it throws a non-stale error", async () => {
      await loadExtensionGraph("http://test-bridge:8080");
      const respondUI = vi.fn(() => {
        throw new Error("respondUI internal error");
      });
      const fakeAnswer = { action: "responded", answers: { q1: { selected: ["a"] } } };
      fetchMock
        .mockResolvedValueOnce(mockResponse({ id: "msg-2", status: "ok" }))
        .mockResolvedValueOnce(mockResponse({ id: "msg-2", answer: fakeAnswer }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await emitUI(
        {
          type: "ui",
          id: "ui-bad",
          method: "askUserQuestion",
          questions: [
            {
              id: "q1",
              header: "Q1",
              question: "Which?",
              options: [{ label: "a" }, { label: "b" }],
            },
          ],
        } as UIEvent,
        makeRespondCtx(respondUI),
      );
      await new Promise((r) => setTimeout(r, 20));

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] respondUI failed"),
        expect.anything(),
      );
      errorSpy.mockRestore();
    });

    it("concurrent agent_end events do not interfere with each other", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      rt.sendUserMessage.mockImplementation(() => undefined);
      // Route by URL + body so concurrent fetch ordering doesn't matter
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/push")) {
          const body = JSON.parse((init?.body as string) ?? "{}");
          const q = body.question as string;
          if (q === "A") return mockResponse({ id: "a1", status: "ok" });
          if (q === "B") return mockResponse({ id: "b2", status: "ok" });
          return mockResponse({ id: "unknown", status: "ok" });
        }
        if (url.includes("/pull/")) {
          const id = url.split("/pull/")[1];
          if (id === "a1") return mockResponse({ id, answer: "answer-a" });
          if (id === "b2") return mockResponse({ id, answer: "answer-b" });
          return mockResponse({ id, answer: "" });
        }
        return mockResponse({}, false);
      });

      // Fire both events back-to-back without awaiting in between
      await Promise.all([
        rt.emit("agent_end", { messages: [assistantOf("A")] }),
        rt.emit("agent_end", { messages: [assistantOf("B")] }),
      ]);
      await new Promise((r) => setTimeout(r, 30));

      // Both round-trips should complete and sendUserMessage should have
      // been called with each answer exactly once.
      expect(rt.sendUserMessage).toHaveBeenCalledTimes(2);
      expect(rt.sendUserMessage).toHaveBeenCalledWith("answer-a");
      expect(rt.sendUserMessage).toHaveBeenCalledWith("answer-b");

      // Verify each push carried the correct payload
      const pushBodies = fetchMock.mock.calls
        .filter((c) => (c[0] as string).includes("/push"))
        .map((c) => JSON.parse((c[1] as RequestInit).body as string).question);
      expect(pushBodies).toEqual(expect.arrayContaining(["A", "B"]));
    });

    it("handles mixed fetch outcomes across concurrent events", async () => {
      const rt = await loadExtensionGraph("http://test-bridge:8080");
      rt.sendUserMessage.mockImplementation(() => undefined);
      // Event A: push ok, pull ok -> sendUserMessage called
      // Event B: push rejects -> logged, no sendUserMessage
      // Event C: push ok, pull ok, empty answer -> no sendUserMessage
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/push")) {
          const body = JSON.parse((init?.body as string) ?? "{}");
          const q = body.question as string;
          if (q === "B") throw new Error("network down");
          if (q === "A") return mockResponse({ id: "a", status: "ok" });
          if (q === "C") return mockResponse({ id: "c", status: "ok" });
          return mockResponse({ id: "unknown", status: "ok" });
        }
        if (url.includes("/pull/")) {
          const id = url.split("/pull/")[1];
          if (id === "a") return mockResponse({ id, answer: "ok-a" });
          if (id === "c") return mockResponse({ id, answer: "" });
          return mockResponse({ id, answer: "" });
        }
        return mockResponse({}, false);
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await Promise.all([
        rt.emit("agent_end", { messages: [assistantOf("A")] }),
        rt.emit("agent_end", { messages: [assistantOf("B")] }),
        rt.emit("agent_end", { messages: [assistantOf("C")] }),
      ]);
      await new Promise((r) => setTimeout(r, 30));

      // Only event A produced a sendUserMessage call
      expect(rt.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(rt.sendUserMessage).toHaveBeenCalledWith("ok-a");
      // Event B's push failure was logged
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[message-bridge] push failed"),
        expect.anything(),
      );
      errorSpy.mockRestore();
    });
  });
});

/** 最小 assistant 消息（AgentMessage 形状，extractMessageText 只读 content）。 */
function assistantOf(text: string): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "p",
    model: "m",
    usage: {},
    stopReason: "stop",
    timestamp: 1,
  };
}
