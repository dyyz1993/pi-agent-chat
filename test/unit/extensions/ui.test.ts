/**
 * @vitest-environment node
 *
 * fork UI 机制兼容层的单测（内存流对接，绝不碰真实 fd 3——vitest worker 自己
 * 持有 fd 3）：扩展侧 CompatUIHub × app 侧 UpstreamBridge + UpstreamUIChannel。
 *
 * 覆盖（fork 语义来源：runner.ts wrapUIForInterception / pendingUIResponses /
 * noOpUIContext，rpc-ui.ts createDialogPromise）：
 *  - askUserQuestion → app 收到 extension_ui_request（形状钉死）→ app respondUI
 *    → 扩展侧 Promise 落定为 fork 形状 + extension_ui_resolved（responded）；
 *  - respondUI 先到先得、取消函数、未知 id 静默（fork runner.respondUI）；
 *  - 超时（resolved reason=timeout）与 timeout 归一化（fork rpc-ui）；
 *  - signal：预先 aborted 不发请求；中途 abort → undefined + resolved(aborted)；
 *  - 桥不可用降级：fork 无 UI 环境（noOpUIContext.askUserQuestion = undefined），
 *    ui 事件仍派发给处理器（wrapUIForInterception 也包 noOp UI）；
 *  - pi.on("ui") 观察 fork 形状 UIEvent；处理器回包先到先得（不发桥请求）；
 *  - 来源记账：stdout 与桥 id 重叠不串（first-wins + respondUI 路由正确）；
 *  - stdout 原生帧分类 + fork RpcClient.respondUI 的 stdin 序列化逐字段一致；
 *  - 保留 channel（__ui/__bridge）不进能力表；
 *  - createCompatApi：api.on("ui") / ctx.ui.askUserQuestion / ctx.respondUI 的
 *    fork 迁移写法成立（forkCtx 包装随事件分发）。
 */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  ExtensionBridge,
  resetSharedBridgeForTests,
  setSharedBridgeForTests,
  type BridgeEndpoints,
} from "../../../extensions/_compat/bridge";
import { createCompatApi } from "../../../extensions/_compat/compat";
import {
  getSharedUIHub,
  normalizeDialogTimeout,
  resetSharedUIHubForTests,
  type AskUserQuestion,
  type UIEvent,
} from "../../../extensions/_compat/ui";
import { UpstreamBridge } from "../../../src/shared/agent/upstream-backend/upstream-bridge";
import {
  RESERVED_BRIDGE_CHANNELS,
  UI_BRIDGE_CHANNEL,
  UpstreamUIChannel,
} from "../../../src/shared/agent/upstream-backend/upstream-ui";
import { upstreamBridgeCapabilities } from "../../../src/shared/agent/upstream-backend/upstream-capability";
import type {
  ExtensionUIRequestEvent,
  ExtensionUIResolvedEvent,
} from "../../../src/shared/agent/protocol";

/** 用一对 PassThrough 把扩展侧桥与 app 侧桥对接起来（同 bridge.test.ts）。 */
function pairBridges() {
  const extToApp = new PassThrough(); // 扩展写的 → app 读
  const appToExt = new PassThrough(); // app 写的 → 扩展读
  const endpoints: BridgeEndpoints = {
    readStream: () => appToExt,
    writeChunk: (chunk, callback) => {
      extToApp.write(chunk, () => callback(null));
    },
  };
  const extBridge = new ExtensionBridge(endpoints);
  const appBridge = new UpstreamBridge({
    write: (line: string) => {
      appToExt.write(line);
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event === "data") {
        extToApp.on("data", (chunk: Buffer) => listener(chunk.toString("utf8")));
        return extToApp;
      }
      if (event === "close") {
        extToApp.on("close", () => listener());
        return extToApp;
      }
      return extToApp;
    },
  });
  return { extBridge, appBridge, extToApp, appToExt };
}

function flush(times = 3): Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  for (let i = 0; i < times; i++) {
    chain = chain.then(() => new Promise((resolve) => setTimeout(resolve, 5)));
  }
  return chain;
}

const QUESTIONS: AskUserQuestion[] = [
  {
    id: "q1",
    header: "Pick",
    question: "Which one?",
    options: [
      { label: "A", description: "alpha" },
      { label: "B", description: "beta", preview: "b-preview" },
    ],
    multiSelect: false,
  },
];

const ANSWER = { action: "responded", answers: { q1: { selected: ["B"] } } };

/** 全链路 harness：扩展侧 hub × app 侧 UpstreamUIChannel（内存 io）。 */
function makeHarness() {
  const bridges = pairBridges();
  setSharedBridgeForTests(bridges.extBridge);
  const events: Array<ExtensionUIRequestEvent | ExtensionUIResolvedEvent> = [];
  const rawAppFrames: unknown[] = [];
  const stdinLines: string[] = [];
  let stdinOpen = true;
  const uiChannel = new UpstreamUIChannel({
    writeToStdin: (line) => {
      if (!stdinOpen) return false;
      stdinLines.push(line);
      return true;
    },
    bridgeCallRespond: (params) => {
      void bridges.appBridge.call(UI_BRIDGE_CHANNEL, "respond", params).catch(() => {});
    },
  });
  const offs = [
    bridges.appBridge.onReceive(UI_BRIDGE_CHANNEL, (data) => {
      const event = uiChannel.onBridgeFrame(data);
      if (event) events.push(event);
    }),
    bridges.appBridge.onReceive(UI_BRIDGE_CHANNEL, (data) => rawAppFrames.push(data)),
  ];
  const hub = getSharedUIHub();
  return {
    ...bridges,
    hub,
    uiChannel,
    events,
    rawAppFrames,
    stdinLines,
    setStdinOpen: (open: boolean) => {
      stdinOpen = open;
    },
    cleanup: () => {
      for (const off of offs) off();
    },
  };
}

type Harness = ReturnType<typeof makeHarness>;

function requestEvents(harness: Harness): ExtensionUIRequestEvent[] {
  return harness.events.filter(
    (event): event is ExtensionUIRequestEvent => event.type === "extension_ui_request",
  );
}

function resolvedFrames(harness: Harness): Array<Record<string, unknown>> {
  return harness.rawAppFrames.filter(
    (frame): frame is Record<string, unknown> =>
      typeof frame === "object" &&
      frame !== null &&
      (frame as { type?: unknown }).type === "extension_ui_resolved",
  );
}

describe("fork UI 兼容层（扩展侧 hub × app 侧 glue，内存流）", () => {
  let harness: Harness;

  beforeEach(() => {
    resetSharedUIHubForTests();
    resetSharedBridgeForTests();
    harness = makeHarness();
  });

  afterEach(() => {
    harness.cleanup();
    harness.extToApp.destroy();
    harness.appToExt.destroy();
    resetSharedUIHubForTests();
    resetSharedBridgeForTests();
  });

  it("askUserQuestion 全链路：请求形状钉死 → respondUI → fork 形状落定 + resolved(responded)", async () => {
    const pending = harness.hub.askUserQuestion(QUESTIONS);
    await flush();
    // app 收到的原始 push 帧形状（fork rpc-ui 的 stdout 载荷；undefined 字段被
    // JSON 序列化自然掉：message/toolCallId/hookMeta/permissionMeta 不在帧上）
    expect(harness.rawAppFrames).toEqual([
      {
        type: "extension_ui_request",
        id: expect.any(String),
        method: "askUserQuestion",
        title: "Question",
        questions: QUESTIONS,
        timeout: 60_000,
      },
    ]);
    // app 事件出口（UpstreamUIChannel 分类后）与原始帧同形状
    const requests = requestEvents(harness);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      type: "extension_ui_request",
      method: "askUserQuestion",
      questions: QUESTIONS,
    });
    const requestId = requests[0].id;

    // 界面回答：respondUI（前端 agent.respondUI 的 app 侧入口）
    harness.uiChannel.respondUI(requestId, ANSWER);
    await expect(pending).resolves.toEqual(ANSWER);
    await flush();
    // 扩展侧落定后自行 push resolved；app 不重复发
    expect(harness.hub.pendingCount).toBe(0);
    const resolved = resolvedFrames(harness);
    expect(resolved).toEqual([
      { type: "extension_ui_resolved", id: requestId, reason: "responded" },
    ]);
    expect(harness.events.filter((event) => event.type === "extension_ui_resolved")).toEqual([
      { type: "extension_ui_resolved", id: requestId, reason: "responded" },
    ]);
  }, 10_000);

  it("opts 透传：title/message/timeout 进请求帧；cancelled 回答落定为 undefined（fork parseResponse）", async () => {
    const pending = harness.hub.askUserQuestion(QUESTIONS, {
      title: "Goal approval",
      message: "need ok",
      timeout: 1234,
      toolCallId: "tool-1",
    });
    await flush();
    expect(harness.rawAppFrames[0]).toMatchObject({
      title: "Goal approval",
      message: "need ok",
      timeout: 1234,
      toolCallId: "tool-1",
    });
    const requestId = requestEvents(harness)[0].id;
    harness.uiChannel.respondUI(requestId, { cancelled: true });
    await expect(pending).resolves.toBeUndefined();
    await flush();
    expect(resolvedFrames(harness)).toEqual([
      { type: "extension_ui_resolved", id: requestId, reason: "responded" },
    ]);
  }, 10_000);

  it("先到先得：respondUI 注入后晚到的回答被忽略；取消函数；未决 id 已解决后按 fork 写 stdin", async () => {
    const pending = harness.hub.askUserQuestion(QUESTIONS);
    await flush();
    const requestId = requestEvents(harness)[0].id;
    // 桥来源回答（app respondUI → __ui respond 帧）先落定
    harness.uiChannel.respondUI(requestId, ANSWER);
    await expect(pending).resolves.toEqual(ANSWER);
    await flush();
    // 扩展侧落定后已向 app 推送 resolved：app 侧该 id 记账已清除
    expect(resolvedFrames(harness)).toEqual([
      { type: "extension_ui_resolved", id: requestId, reason: "responded" },
    ]);
    // 晚到的回答被忽略：本地 respondUI 静默；app 侧再答按 fork RpcClient 写
    // stdin（CLI 对未决表外的 id 静默忽略）
    const cancel = harness.hub.respondUI(requestId, ANSWER);
    expect(typeof cancel).toBe("function");
    expect(() => cancel()).not.toThrow();
    await expect(pending).resolves.toEqual(ANSWER);
    // app 侧再答一个已解决的 id：来源记账已清 → 按 fork 序列化写 stdin（CLI 忽略）
    harness.uiChannel.respondUI(requestId, { cancelled: true });
    // 未知 id：fork 语义——静默返回取消函数；app 侧按 fork 序列化写 stdin
    const cancel2 = harness.hub.respondUI("no-such-id", ANSWER);
    expect(typeof cancel2).toBe("function");
    harness.uiChannel.respondUI("no-such-id", { confirmed: true });
    await flush();
    expect(harness.stdinLines).toEqual([
      `{"type":"extension_ui_response","id":"${requestId}","cancelled":true}`,
      '{"type":"extension_ui_response","id":"no-such-id","confirmed":true}',
    ]);
  }, 10_000);

  it("超时：落定 undefined + resolved(timeout)；normalizeDialogTimeout 非法值回退 60s", async () => {
    const pending = harness.hub.askUserQuestion(QUESTIONS, { timeout: 60 });
    await expect(pending).resolves.toBeUndefined();
    await flush();
    const requestId = requestEvents(harness)[0].id;
    expect(resolvedFrames(harness)).toEqual([
      { type: "extension_ui_resolved", id: requestId, reason: "timeout" },
    ]);
    // 超时后晚到的回答被忽略
    expect(() => harness.uiChannel.respondUI(requestId, ANSWER)).not.toThrow();
    // fork rpc-ui normalizeDialogTimeout：非法值回退默认
    expect(normalizeDialogTimeout(undefined)).toBe(60_000);
    expect(normalizeDialogTimeout(0)).toBe(60_000);
    expect(normalizeDialogTimeout(-5)).toBe(60_000);
    expect(normalizeDialogTimeout(Number.NaN)).toBe(60_000);
    expect(normalizeDialogTimeout(1234)).toBe(1234);
  }, 10_000);

  it("signal：预先 aborted 立即 undefined 且不发请求；中途 abort → undefined + resolved(aborted)", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      harness.hub.askUserQuestion(QUESTIONS, { signal: preAborted.signal }),
    ).resolves.toBeUndefined();
    expect(harness.rawAppFrames).toEqual([]);

    const controller = new AbortController();
    const pending = harness.hub.askUserQuestion(QUESTIONS, {
      signal: controller.signal,
      timeout: 60_000,
    });
    await flush();
    const requestId = requestEvents(harness)[0].id;
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
    await flush();
    expect(resolvedFrames(harness)).toEqual([
      { type: "extension_ui_resolved", id: requestId, reason: "aborted" },
    ]);
    expect(harness.hub.pendingCount).toBe(0);
  }, 10_000);

  it("pi.on(ui)：fork 形状 UIEvent 观察到每次请求；退订生效", async () => {
    const seen: UIEvent[] = [];
    const off = harness.hub.onUI((event) => {
      seen.push(event);
      return undefined;
    });
    const pending = harness.hub.askUserQuestion(QUESTIONS, { timeout: 200 });
    await flush();
    expect(seen).toHaveLength(1);
    // fork runner wrappedAskUserQuestion 构造的 UIEvent 形状（字段一一对应）
    expect(seen[0]).toEqual({
      type: "ui",
      id: expect.any(String),
      method: "askUserQuestion",
      title: "Question",
      message: undefined,
      questions: QUESTIONS,
      toolCallId: undefined,
      hookMeta: undefined,
      permissionMeta: undefined,
      signal: undefined,
      timeout: 200,
    });
    off();
    await expect(pending).resolves.toBeUndefined(); // 超时收尾，不留悬挂定时器
    const second = harness.hub.askUserQuestion(QUESTIONS, { timeout: 200 });
    await flush();
    expect(seen).toHaveLength(1); // 退订后不再派发
    await expect(second).resolves.toBeUndefined();
  }, 10_000);

  it("处理器回包先到先得：带 answers 直接落定且不发桥请求；缺 answers 不拦截（fork 语义）", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // 处理器回包（fork message-bridge 模式：远程回答直接返回）
    const offAnswers = harness.hub.onUI((event) => ({
      action: "responded",
      answers: { [event.questions?.[0]?.id ?? "q"]: { selected: ["A"] } },
    }));
    await expect(harness.hub.askUserQuestion(QUESTIONS)).resolves.toEqual({
      action: "responded",
      answers: { q1: { selected: ["A"] } },
    });
    expect(harness.rawAppFrames).toEqual([]); // 处理器回包：不发桥请求
    // 换成回包缺 answers 的处理器（如 {action:"responded", value}）：fork 会落
    // 到真对话框——兼容层落到桥请求
    offAnswers();
    harness.hub.onUI(() => ({ action: "responded", value: "x" }));
    const pending = harness.hub.askUserQuestion(QUESTIONS, { timeout: 200 });
    await flush();
    expect(harness.rawAppFrames).toHaveLength(1);
    harness.uiChannel.respondUI(requestEvents(harness)[0].id, ANSWER);
    await expect(pending).resolves.toEqual(ANSWER);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  }, 10_000);

  it("处理器抛错只记日志、不中断派发（fork emitUIEventAsync）", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    harness.hub.onUI(() => {
      throw new Error("handler boom");
    });
    harness.hub.onUI((event) => ({
      action: "responded",
      answers: { [event.questions?.[0]?.id ?? "q"]: { selected: ["B"] } },
    }));
    await expect(harness.hub.askUserQuestion(QUESTIONS)).resolves.toEqual({
      action: "responded",
      answers: { q1: { selected: ["B"] } },
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[pi-agent-chat-compat] ui handler error:"),
      expect.stringContaining("handler boom"),
    );
    errorSpy.mockRestore();
  }, 10_000);

  it("桥不可用：fork 无 UI 环境降级（undefined），ui 事件仍派发（wrapUIForInterception 语义）", async () => {
    harness.cleanup();
    harness.extToApp.destroy();
    harness.appToExt.destroy();
    resetSharedUIHubForTests();
    resetSharedBridgeForTests();
    // 探测注入 false：绝不碰真实 fd 3
    setSharedBridgeForTests(new ExtensionBridge(undefined, { isHostPipeAvailable: () => false }));
    const hub = getSharedUIHub();
    const seen: UIEvent[] = [];
    hub.onUI((event) => {
      seen.push(event);
      return undefined;
    });
    await expect(hub.askUserQuestion(QUESTIONS)).resolves.toBeUndefined();
    expect(seen).toHaveLength(1); // fork 无 UI 环境仍先派发 ui 事件
    // 处理器回包在无桥时依然生效（fork wrapUIForInterception 包 noOpUIContext）
    hub.onUI(() => ANSWER);
    await expect(hub.askUserQuestion(QUESTIONS)).resolves.toEqual(ANSWER);
  }, 10_000);

  it("app → ext 的 respond call 帧形状：{ __call:'respond', id, ...answer, invokeId }", async () => {
    // 独立桥对（不经 hub），钉住 app 侧回桥的帧契约
    const { extBridge, appBridge, extToApp, appToExt } = pairBridges();
    const frames: Array<Record<string, unknown>> = [];
    extBridge.registerChannel(UI_BRIDGE_CHANNEL).onReceive((data) => {
      frames.push(data as Record<string, unknown>);
    });
    await flush();
    void appBridge
      .call(UI_BRIDGE_CHANNEL, "respond", { id: "req-1", confirmed: true })
      .catch(() => {});
    await flush();
    expect(frames).toEqual([
      { id: "req-1", confirmed: true, __call: "respond", invokeId: expect.any(String) },
    ]);
    extToApp.destroy();
    appToExt.destroy();
  }, 10_000);
});

// ── 来源记账 / 能力表（app 侧纯逻辑）────────────────────────────────

describe("UpstreamUIRegistry / 能力表（来源记账与保留 channel）", () => {
  it("stdout 与桥的 id 重叠：first-wins 记账，respondUI 按登记来源路由不串线", () => {
    const stdinLines: string[] = [];
    const bridged: Array<Record<string, unknown>> = [];
    const channel = new UpstreamUIChannel({
      writeToStdin: (line) => {
        stdinLines.push(line);
        return true;
      },
      bridgeCallRespond: (params) => bridged.push(params),
    });
    // 同一 id：先 stdout 登记再桥登记 → 保持 stdout
    channel.onStdoutRequest({
      type: "extension_ui_request",
      id: "dup",
      method: "confirm",
      title: "t",
      message: "m",
    });
    channel.onBridgeFrame({
      type: "extension_ui_request",
      id: "dup",
      method: "askUserQuestion",
      questions: QUESTIONS,
    });
    expect(channel.registry.sourceOf("dup")).toBe("stdout");
    channel.respondUI("dup", { confirmed: true });
    expect(bridged).toEqual([]); // 不回桥
    expect(stdinLines).toEqual(['{"type":"extension_ui_response","id":"dup","confirmed":true}']);
    // 反向：桥先登记 → 回桥，不写 stdin
    channel.onBridgeFrame({
      type: "extension_ui_request",
      id: "dup2",
      method: "askUserQuestion",
      questions: QUESTIONS,
    });
    channel.onStdoutRequest({
      type: "extension_ui_request",
      id: "dup2",
      method: "input",
      title: "t",
    });
    expect(channel.registry.sourceOf("dup2")).toBe("bridge");
    channel.respondUI("dup2", ANSWER);
    expect(bridged).toEqual([{ id: "dup2", action: "responded", answers: ANSWER.answers }]);
    expect(stdinLines).toHaveLength(1);
    // respondUI 后记账清除：同 id 再次回答按来源未知走 stdin（fork 行为）
    channel.respondUI("dup2", { cancelled: true });
    expect(stdinLines).toHaveLength(2);
    expect(channel.registry.size).toBe(0);
  });

  it("reset 清空全部记账；resetBridge 只清桥来源", () => {
    const channel = new UpstreamUIChannel({
      writeToStdin: () => true,
      bridgeCallRespond: () => {},
    });
    channel.onStdoutRequest({
      type: "extension_ui_request",
      id: "s1",
      method: "confirm",
      title: "t",
      message: "m",
    });
    channel.onBridgeFrame({
      type: "extension_ui_request",
      id: "b1",
      method: "askUserQuestion",
      questions: QUESTIONS,
    });
    channel.resetBridge();
    expect(channel.registry.sourceOf("s1")).toBe("stdout");
    expect(channel.registry.sourceOf("b1")).toBeUndefined();
    channel.reset();
    expect(channel.registry.sourceOf("s1")).toBeUndefined();
    expect(channel.registry.size).toBe(0);
  });

  it("stdout 帧分类：契约 method 全集之外的帧丢弃；resolved 需合法 reason", () => {
    const channel = new UpstreamUIChannel({
      writeToStdin: () => true,
      bridgeCallRespond: () => {},
    });
    const event = channel.onStdoutRequest({
      type: "extension_ui_request",
      id: "u1",
      method: "confirm",
      title: "Clear?",
      message: "sure",
      timeout: 5000,
    });
    expect(event).toEqual({
      type: "extension_ui_request",
      id: "u1",
      method: "confirm",
      title: "Clear?",
      message: "sure",
      timeout: 5000,
    });
    // 未知 method / 缺 id：丢弃（app 契约之外）
    expect(
      channel.onStdoutRequest({ type: "extension_ui_request", id: "u2", method: "bogus" }),
    ).toBeNull();
    expect(channel.onStdoutRequest({ type: "extension_ui_request", method: "confirm" })).toBeNull();
    // resolved：合法 reason 透传；非法丢弃
    expect(
      channel.onStdoutResolved({ type: "extension_ui_resolved", id: "u1", reason: "timeout" }),
    ).toEqual({ type: "extension_ui_resolved", id: "u1", reason: "timeout" });
    expect(
      channel.onStdoutResolved({ type: "extension_ui_resolved", id: "u1", reason: "bogus" }),
    ).toBeNull();
    expect(channel.registry.size).toBe(0);
  });

  it("stdin 不可写 / CLI 不在：respondUI 静默（fork 行为）", () => {
    const channel = new UpstreamUIChannel({
      writeToStdin: () => false,
      bridgeCallRespond: () => {},
    });
    channel.onStdoutRequest({
      type: "extension_ui_request",
      id: "u1",
      method: "confirm",
      title: "t",
      message: "m",
    });
    expect(() => channel.respondUI("u1", { confirmed: true })).not.toThrow();
  });

  it("保留 channel（__ui/__app/__host/__panels/__bridge）不进能力表", () => {
    // __app 是权限扩展的控制通道（get/set_permission_mode），与 __ui 同样的
    // 保留机制，不进能力表（2026-11-28 权限运行时迁移加入）。
    // __host 是宿主面扩展的控制通道（extensions/_host：fork-only RPC 的设置/
    // 面板资源/树导航/快照 diff 面），同样不进能力表（2026-11-28 上游化迁移加入）。
    // __panels 是插件 UI 面板（第 4 期 PR-H）：任何扩展声明面板就由它注册这一个通道，不是某个插件的能力。
    expect([...RESERVED_BRIDGE_CHANNELS].sort()).toEqual(["__app", "__bridge", "__host", "__panels", "__ui"]);
    const caps = upstreamBridgeCapabilities(["probe", UI_BRIDGE_CHANNEL, "__bridge", "__app", "__host", "__panels"]);
    const names = Object.keys(caps.channels);
    expect(names).not.toContain("__ui");
    expect(names).not.toContain("__bridge");
    expect(names).not.toContain("__app");
    expect(names).not.toContain("__host");
    expect(names).not.toContain("__panels");
    expect(caps.channels["probe"]).toMatchObject({ available: true, extensionLoaded: true });
  });
});

// ── createCompatApi 迁移写法（forkCtx / api.on("ui") / ctx.respondUI）──

/** 记录 pi.on 注册的最小 fake ExtensionAPI（同 compat.test.ts）。 */
function makeFakePi(): {
  pi: ExtensionAPI;
  registrations: Array<{
    event: string;
    handler: (event: never, ctx: ExtensionContext) => unknown;
  }>;
} {
  const registrations: Array<{
    event: string;
    handler: (event: never, ctx: ExtensionContext) => unknown;
  }> = [];
  const pi: ExtensionAPI = Object.assign(Object.create(null), {
    on: (event: never, handler: (event: never, ctx: ExtensionContext) => unknown) => {
      registrations.push({ event: String(event), handler });
      return () => {
        const index = registrations.findIndex((r) => r.handler === handler);
        if (index >= 0) registrations.splice(index, 1);
      };
    },
  });
  return { pi, registrations };
}

function makeFakeCtx(options?: { withNativeUi?: boolean }): ExtensionContext {
  const base: Record<string, unknown> = { cwd: "/tmp" };
  if (options?.withNativeUi) {
    // 上游原生 ui 方法存根（forkCtx 需经原型链保留它们）
    base.ui = {
      confirm: () => Promise.resolve(false),
      select: () => Promise.resolve(undefined),
      input: () => Promise.resolve(undefined),
      notify: () => {},
    };
  }
  return Object.assign(Object.create(null), base);
}

describe("createCompatApi 的 UI 迁移写法", () => {
  let harness: Harness;

  beforeEach(() => {
    resetSharedUIHubForTests();
    resetSharedBridgeForTests();
    harness = makeHarness();
  });

  afterEach(() => {
    harness.cleanup();
    harness.extToApp.destroy();
    harness.appToExt.destroy();
    resetSharedUIHubForTests();
    resetSharedBridgeForTests();
  });

  it("api.on('ui')：不透传上游（ui 不在上游 41 个事件里），由 hub 承接", () => {
    const { pi, registrations } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    const off = api.on("ui", () => undefined);
    expect(registrations).toEqual([]); // 不向上游注册
    expect(typeof off).toBe("function");
    expect(() => off()).not.toThrow();
  });

  it("forkCtx：ctx.ui.askUserQuestion 经桥；ctx.respondUI 注入；上游原生 ui 方法保留", async () => {
    const { pi, registrations } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    // fork 扩展的写法：事件回调里直接用 ctx.ui / ctx.respondUI（compat 的 on
    // 把 ctx 包装成 fork 形状传入，类型面与运行时一致，扩展代码零改动零断言）
    let answerPromise: Promise<unknown> | null = null;
    let respond: ((id: string, result: unknown) => () => void) | null = null;
    let nativeUiMethods: string[] = [];
    api.on("session_start", (_event, ctx) => {
      answerPromise = ctx.ui.askUserQuestion(QUESTIONS, { title: "from ctx" });
      respond = ctx.respondUI;
      nativeUiMethods = ["confirm", "select", "input", "notify"].filter(
        (name) => typeof ctx.ui[name as "confirm"] === "function",
      );
    });
    // 触发一次分发（compat 的 on 包装会把 ctx 包成 fork 形状再传入；fake ctx
    // 带上游原生 ui 方法存根，验证原型链保留）
    registrations[0].handler({} as never, makeFakeCtx({ withNativeUi: true }));
    await flush();
    expect(answerPromise).not.toBeNull();
    // 请求已发到桥（forkCtx.ui.askUserQuestion → hub）
    const requests = requestEvents(harness);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "askUserQuestion", title: "from ctx" });
    // ctx.respondUI 注入回答（fork 消息桥的用法）
    respond?.(requests[0].id, ANSWER);
    await expect(answerPromise).resolves.toEqual(ANSWER);
    // 上游原生 ui 方法经原型链保留（走上游 stdout 子协议）
    expect(nativeUiMethods).toEqual(["confirm", "select", "input", "notify"]);
  }, 10_000);

  it("api.on('ui') 处理器收到的 ctx 是 fork 形状（respondUI 可用）", async () => {
    const { pi, registrations } = makeFakePi();
    const api = createCompatApi(pi, makeFakeCtx(), "demo");
    const respondFns: Array<(id: string, result: unknown) => () => void> = [];
    api.on("ui", (_event, ctx) => {
      respondFns.push(ctx.respondUI);
      return undefined;
    });
    // 触发事件分发刷新 provider 的当前 ctx，再发起一次 ask
    registrations[0]?.handler?.({} as never, makeFakeCtx());
    const pending = harness.hub.askUserQuestion(QUESTIONS, { timeout: 500 });
    await flush();
    expect(respondFns).toHaveLength(1);
    // fork message-bridge 模式：ui 处理器用 ctx.respondUI 注入远程回答
    const requestId = requestEvents(harness)[0].id;
    respondFns[0](requestId, ANSWER);
    await expect(pending).resolves.toEqual(ANSWER);
  }, 10_000);
});
