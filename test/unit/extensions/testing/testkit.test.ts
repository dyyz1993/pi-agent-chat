/**
 * @vitest-environment node
 *
 * 扩展测试工具包自测：内存桥的宿主侧/扩展侧对接、channel call/emit 往返、
 * 保留 channel `__ui` 的 askUserQuestion → respondUI → resolved 全链路。
 * 这些用例钉住工具包自身机制（后续各批迁移都依赖它）。
 */
import { afterEach, describe, expect, it } from "vitest";

import { createCompatApi, type ChannelContract } from "../../../../extensions/_compat/index";
import { ServerChannel } from "../../../../extensions/_compat/channel";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

let runtime: ExtensionTestRuntime | undefined;

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
});

interface ProbeContract extends ChannelContract {
  methods: {
    echo: { params: { a?: number }; return: { a?: number; servedBy: string } };
  };
  events: {
    "probe-event": { type: "probe-event"; n: number };
  };
}

describe("extension test toolkit", () => {
  it("host.call round-trips a ServerChannel method over the in-memory bridge", async () => {
    runtime = createExtensionTestRuntime();
    const api = createCompatApi(runtime.pi as ExtensionAPI, undefined, "probe-ext");
    const server = new ServerChannel<ProbeContract>(api.registerChannel("probe"));
    server.handle("echo", (params) => ({ ...params, servedBy: "probe-ext" }));

    // hello 通告先到
    const hello = await runtime.host!.waitForFrame(
      (frame) => frame.t === "hello",
      2_000,
      "hello frame",
    );
    expect(hello.channels).toContain("probe");

    const reply = (await runtime.host!.call("probe", "echo", { a: 1 })) as Record<string, unknown>;
    expect(reply).toMatchObject({ a: 1, servedBy: "probe-ext" });
    // reply 帧带 invokeId（桥契约：宿主按 invokeId 关联）
    expect(typeof (reply as { invokeId?: string }).invokeId).toBe("string");
  });

  it("records server-channel event pushes (ServerChannel.emit → host push frame)", async () => {
    runtime = createExtensionTestRuntime();
    const api = createCompatApi(runtime.pi as ExtensionAPI, undefined, "probe-ext");
    const server = new ServerChannel<ProbeContract>(api.registerChannel("probe"));
    server.emit("probe-event", { type: "probe-event", n: 7 });

    const push = await runtime.host!.waitForFrame(
      (frame) => frame.t === "push" && (frame.data as { type?: string })?.type === "probe-event",
      2_000,
      "probe-event push",
    );
    expect(push.channel).toBe("probe");
    expect(push.data).toEqual({ type: "probe-event", n: 7 });
    expect(runtime.host!.pushes).toHaveLength(1);
  });

  it("fork ctx.ui.askUserQuestion sends a bridge request and host.respondUI answers it", async () => {
    runtime = createExtensionTestRuntime();
    const fctx = runtime.forkContext();

    const askPromise = fctx.ui.askUserQuestion(
      [
        {
          id: "q1",
          header: "Deploy",
          question: "Go?",
          options: [{ label: "Yes" }, { label: "No" }],
        },
      ],
      { title: "toolkit ask", toolCallId: "call-1" },
    );

    const request = await runtime.host!.waitForFrame(
      (frame) =>
        frame.t === "push" &&
        (frame.data as Record<string, unknown> | undefined)?.method === "askUserQuestion",
      2_000,
      "askUserQuestion request",
    );
    const payload = request.data as Record<string, unknown>;
    expect(payload).toMatchObject({
      type: "extension_ui_request",
      method: "askUserQuestion",
      title: "toolkit ask",
      toolCallId: "call-1",
    });
    const requestId = payload.id as string;

    runtime.host!.respondUI(requestId, {
      action: "responded",
      answers: { q1: { selected: ["Yes"] } },
    });
    await expect(askPromise).resolves.toEqual({
      action: "responded",
      answers: { q1: { selected: ["Yes"] } },
    });

    // 扩展侧落定后 push resolved（app 不重复发）
    await runtime.host!.waitForFrame(
      (frame) =>
        frame.t === "push" &&
        (frame.data as Record<string, unknown> | undefined)?.type === "extension_ui_resolved",
      2_000,
      "extension_ui_resolved",
    );
    // `__ui` 在 hello 通告里，但它是保留 channel，测试断言由 app 侧过滤（这里只验证桥上确实注册了）
    expect(runtime.host!.channels.has("__ui")).toBe(true);
  });

  it("fork ctx.respondUI injects into a pending ask (fork runner 语义)", async () => {
    runtime = createExtensionTestRuntime();
    const fctx = runtime.forkContext();

    const askPromise = fctx.ui.askUserQuestion(
      [{ id: "q1", header: "Q", question: "?", options: [{ label: "a" }, { label: "b" }] }],
      { title: "inject ask" },
    );

    const request = await runtime.host!.waitForFrame(
      (frame) =>
        frame.t === "push" &&
        (frame.data as Record<string, unknown> | undefined)?.method === "askUserQuestion",
      2_000,
      "askUserQuestion request",
    );

    // respondUI 注入（与桥宿主回答同一 pending 表，先到先得）
    fctx.respondUI((request.data as Record<string, unknown>).id as string, {
      action: "responded",
      answers: { q1: { selected: ["b"] } },
    });
    await expect(askPromise).resolves.toEqual({
      action: "responded",
      answers: { q1: { selected: ["b"] } },
    });
  });

  it("with the bridge disabled, askUserQuestion resolves undefined after handlers pass (fork noOpUIContext)", async () => {
    runtime = createExtensionTestRuntime({ bridge: false });
    const fctx = runtime.forkContext();

    const askPromise = fctx.ui.askUserQuestion(
      [{ id: "q1", header: "Q", question: "?", options: [{ label: "a" }, { label: "b" }] }],
      { timeout: 5 },
    );
    await expect(askPromise).resolves.toBeUndefined();
    expect(runtime.host).toBeNull();
  });

  it("emit dispatches only to handlers of that event and passes the same ctx instance", async () => {
    runtime = createExtensionTestRuntime();
    const seen: string[] = [];
    runtime.registrations.push(
      {
        event: "turn_end",
        handler: () => {
          seen.push("a");
          return "a";
        },
      },
      {
        event: "turn_end",
        handler: () => {
          seen.push("b");
          return "b";
        },
      },
      { event: "agent_end", handler: () => seen.push("c") },
    );
    const ctx = runtime.createContext();
    const results = await runtime.emit("turn_end", { turnIndex: 0 }, ctx);
    expect(seen).toEqual(["a", "b"]);
    expect(results).toEqual(["a", "b"]);
    // callTool / callCommand 对未注册名抛错
    await expect(runtime.callTool("missing")).rejects.toThrow('Tool "missing" not registered');
    await expect(runtime.callCommand("missing")).rejects.toThrow(
      'Command "missing" not registered',
    );
  });

  it("getFlag falls back to registered defaults and honors flagValues overrides", async () => {
    runtime = createExtensionTestRuntime({ flagValues: { "override-me": "custom" } });
    runtime.pi.registerFlag("defaulted", { type: "string", default: "block" });
    runtime.pi.registerFlag("override-me", { type: "string", default: "original" });
    expect(runtime.pi.getFlag("defaulted")).toBe("block");
    expect(runtime.pi.getFlag("override-me")).toBe("custom");
    expect(runtime.pi.getFlag("unset")).toBeUndefined();
  });

  it("callLLM records context/options and honors the error queue", async () => {
    runtime = createExtensionTestRuntime({ llmErrors: [new Error("boom")] });
    const api = createCompatApi(runtime.pi as ExtensionAPI, undefined, "llm-ext");
    // 先让 compat 看到一个 ctx（懒 getter / callLLM 需要当前 ctx）
    const ctx = runtime.createContext();
    const off = runtime.pi.on("session_start", () => {});
    void off;
    // 直接经 api.on 的分发刷新当前 ctx：
    const seen: unknown[] = [];
    api.on("session_start", (event) => {
      seen.push(event);
    });
    await runtime.emit("session_start", { reason: "startup" }, ctx);

    await expect(api.callLLM({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(
      "boom",
    );
    expect(runtime.llm.calls).toHaveLength(1);

    runtime.llm.responses.push("标题行");
    await expect(api.callLLM({ messages: [{ role: "user", content: "hi" }] })).resolves.toBe(
      "标题行",
    );
  });
});
