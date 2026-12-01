/**
 * @vitest-environment node
 *
 * 插件 UI 面板的扩展侧（_compat/ui-panels，第 4 期 PR-H）：保留通道 `__panels` 上的 list / call / event。
 * 测试注入内存端点的共享桥（setSharedBridgeForTests，绝不探测真实 fd 3），用假宿主扮演 app：
 * 往桥里写 app → 扩展的 call 帧、读桥写出的 reply / push / hello。
 *
 * 钉住的语义：
 *  - 注册面板 = 注册 `__panels`（hello 里有它）+ 进程级注册表（globalThis）；同名面板替换（reload 语义）；
 *  - list 把 html 原样带给 app；call 一定回 ok（处理器抛错也是 ok:false，不沉默）；ctx 带 sessionId；
 *  - emit 是 push 帧 `{ type:"event", panelId, data }`；
 *  - globalThis.__piAgentChat.registerUiPanel 装得上（仓库外的扩展靠它）。
 */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ExtensionBridge,
  resetSharedBridgeForTests,
  setSharedBridgeForTests,
} from "../../../extensions/_compat/bridge";
import {
  MAX_PANEL_HTML_CHARS,
  PANELS_CHANNEL,
  dispatchUiPanelCall,
  listUiPanels,
  registerUiPanel,
  resetUiPanelsForTests,
} from "../../../extensions/_compat/ui-panels";

let bridgeOut: PassThrough;
let bridgeIn: PassThrough;
let frames: Array<Record<string, unknown>>;

function collect(chunk: string) {
  for (const line of chunk.split("\n")) {
    if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
  }
}

beforeEach(() => {
  resetSharedBridgeForTests();
  resetUiPanelsForTests();
  frames = [];
  bridgeOut = new PassThrough();
  bridgeIn = new PassThrough();
  bridgeOut.setEncoding("utf8");
  bridgeOut.on("data", collect);
  setSharedBridgeForTests(
    new ExtensionBridge({
      readStream: () => bridgeIn,
      writeChunk: (chunk, callback) => {
        bridgeOut.write(chunk, () => callback(null));
      },
    }),
  );
});

afterEach(() => {
  bridgeOut.destroy();
  bridgeIn.destroy();
  resetSharedBridgeForTests();
  resetUiPanelsForTests();
});

/** 假宿主：往桥里喂一个 app → 扩展 的 call 帧，等出对应 invokeId 的 reply */
function hostCall(data: Record<string, unknown>): Promise<Record<string, unknown>> {
  const invokeId = `inv_${frames.length}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply for ${String(data.__call)}`)), 2_000);
    const check = () => {
      const reply = frames.find((f) => f.t === "reply" && (f.data as Record<string, unknown>)?.invokeId === invokeId);
      if (reply) {
        clearTimeout(timer);
        resolve(reply.data as Record<string, unknown>);
        return true;
      }
      return false;
    };
    if (check()) return;
    bridgeOut.on("data", () => check() && clearTimeout(timer));
    bridgeIn.write(`${JSON.stringify({ t: "call", channel: PANELS_CHANNEL, data: { ...data, invokeId } })}\n`);
  });
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("registerUiPanel", () => {
  it("registers the reserved __panels channel and lists panels with their html", async () => {
    registerUiPanel({ extension: "ext-a", id: "board", title: "Board", html: "<b>hi</b>" });
    registerUiPanel({ extension: "ext-b", id: "notes", title: "Notes", icon: "list", html: "<i>notes</i>" });
    await tick(); // 写队列是串行异步冲出的
    const hello = frames.find((f) => f.t === "hello") as { channels: string[] } | undefined;
    expect(hello?.channels).toContain(PANELS_CHANNEL);
    // 每次注册都重发 hello（同名替换语义）
    expect(frames.filter((f) => f.t === "hello")).toHaveLength(2);

    const reply = await hostCall({ __call: "list" });
    const panels = reply.panels as Array<Record<string, unknown>>;
    expect(panels.map((p) => `${p.extension}:${p.id}`)).toEqual(["ext-a:board", "ext-b:notes"]);
    expect(panels[0].html).toBe("<b>hi</b>");
    expect(panels[1].icon).toBe("list");
    expect(listUiPanels()).toHaveLength(2);
  });

  it("dispatches calls to the panel's own handlers with ok:true / ok:false and the session id", async () => {
    registerUiPanel(
      { extension: "ext-a", id: "board", title: "Board", html: "<b>hi</b>" },
      {
        echo: (params, ctx) => ({ text: params.text, session: ctx.sessionId ?? null }),
        boom: () => {
          throw new Error("handler exploded");
      },
      },
    );
    expect(
      await hostCall({ __call: "call", panelId: "ext-a:board", method: "echo", params: { text: "x" }, sessionId: "s1" }),
    ).toMatchObject({ ok: true, result: { text: "x", session: "s1" } });
    expect(await hostCall({ __call: "call", panelId: "ext-a:board", method: "boom" })).toEqual({
      ok: false,
      error: "handler exploded",
      invokeId: expect.any(String),
    });
    // 没有的方法 / 没有的面板 / 不是对象的方法名：都是明确的 ok:false（面板在等回包，不能沉默）
    expect(await hostCall({ __call: "call", panelId: "ext-a:board", method: "nope" })).toMatchObject({
      ok: false,
      error: 'panel "ext-a:board" has no method "nope"',
    });
    expect(await hostCall({ __call: "call", panelId: "ext-zz:ghost", method: "echo" })).toMatchObject({
      ok: false,
      error: "panel not found: ext-zz:ghost",
    });
    expect(await hostCall({ __call: "call", method: "echo" })).toMatchObject({ ok: false });
    expect(await hostCall({ __call: "bogus" })).toMatchObject({ ok: false, error: expect.stringContaining("unknown method") });
    // 未知方法不带 invokeId 时回包也不带
    expect(await dispatchUiPanelCall({ __call: "bogus" })).toEqual({ ok: false, error: '__panels: unknown method "bogus"' });
  });

  it("emits events as push frames on __panels, and re-registering the same panel replaces it", async () => {
    const first = registerUiPanel({ extension: "ext-a", id: "board", title: "Board", html: "<b>1</b>" });
    first.emit({ kind: "settled", turns: 3 });
    await tick();
    expect(frames).toContainEqual({
      t: "push",
      channel: PANELS_CHANNEL,
      data: { type: "event", panelId: "ext-a:board", data: { kind: "settled", turns: 3 } },
    });

    const second = registerUiPanel(
      { extension: "ext-a", id: "board", title: "Board v2", html: "<b>2</b>" },
      { ping: () => "pong" },
    );
    expect(listUiPanels()).toHaveLength(1);
    expect(listUiPanels()[0].title).toBe("Board v2");
    expect(await hostCall({ __call: "call", panelId: "ext-a:board", method: "ping" })).toMatchObject({ ok: true, result: "pong" });
    // 旧 handle 的 emit 仍写到同一个 panelId（工厂重跑后旧闭包不该静默丢事件）
    first.emit({ late: true });
    await tick();
    expect(frames.at(-1)).toMatchObject({ t: "push", data: { panelId: "ext-a:board", data: { late: true } } });
    second.unregister();
    expect(listUiPanels()).toEqual([]);
  });

  it("installs globalThis.__piAgentChat.registerUiPanel for extensions outside the repo", () => {
    const globalApi = (globalThis as unknown as { __piAgentChat?: { registerUiPanel?: unknown } }).__piAgentChat;
    expect(typeof globalApi?.registerUiPanel).toBe("function");
    (globalApi as { registerUiPanel: typeof registerUiPanel }).registerUiPanel({
      extension: "user-ext",
      id: "p",
      title: "P",
      html: "x",
    });
    expect(listUiPanels().map((p) => p.extension)).toEqual(["user-ext"]);
  });

  it("rejects bad declarations up front", () => {
    expect(() => registerUiPanel({ extension: "", id: "p", title: "t", html: "x" })).toThrow(/extension is required/);
    expect(() => registerUiPanel({ extension: "e", id: " ", title: "t", html: "x" })).toThrow(/id is required/);
    expect(() => registerUiPanel({ extension: "e", id: "p", title: "t", html: "" })).toThrow(/html is required/);
    expect(() =>
      registerUiPanel({ extension: "e", id: "p", title: "t", html: "x".repeat(MAX_PANEL_HTML_CHARS + 1) }),
    ).toThrow(/over the .* limit/);
  });
});
