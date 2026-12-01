/**
 * 插件 UI 面板的运行时注入与消息协议（第 4 期 PR-H）——纯函数，单测直接喂。
 *
 * 面板 HTML 跑在 `sandbox="allow-scripts"` 的 iframe 里（不给 allow-same-origin：拿不到页面的
 * DOM / localStorage / token）。app 在 HTML 的 <head> 后注入一段脚本定义 `window.piPanel`：
 *   piPanel.call(method, params) → Promise          调扩展注册的方法（经 app → fd 3 → 扩展）
 *   piPanel.onEvent(fn) → unsubscribe                收扩展 panel.emit(data) 推来的事件
 *   piPanel.onReady(fn) / piPanel.context            app 给的上下文（panelId / sessionId / theme）
 *
 * 消息都带 `"pi-panel": 1` 标记，父窗口只认 event.source 是这个 iframe 的消息；面板只认 e.source 是 parent。
 */

export const PANEL_MESSAGE_MARK = "pi-panel";

export type PanelContext = {
  panelId: string;
  extension: string;
  title: string;
  sessionId: string | null;
  theme: "dark" | "light";
};

/** iframe → 父窗口 */
export type PanelOutboundMessage =
  | { type: "ready" }
  | { type: "call"; id: number; method: string; params: Record<string, unknown> }
  | { type: "call-cancel"; id: number };

/** 父窗口 → iframe */
export type PanelInboundMessage =
  | { type: "init"; context: PanelContext }
  | { type: "result"; id: number; ok: true; result: unknown }
  | { type: "result"; id: number; ok: false; error: string }
  | { type: "event"; data: unknown };

type PanelMessage<T extends PanelOutboundMessage | PanelInboundMessage> = T & { [PANEL_MESSAGE_MARK]: 1 };

/** 只认带标记、形状对的 iframe → 父窗口消息；别的（别的窗口、探针、乱发的一律丢） */
export function parsePanelOutbound(data: unknown): PanelOutboundMessage | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const msg = data as Record<string, unknown>;
  if (msg[PANEL_MESSAGE_MARK] !== 1) return null;
  if (msg.type === "ready") return { type: "ready" };
  if (msg.type === "call" && typeof msg.id === "number" && Number.isFinite(msg.id) && typeof msg.method === "string") {
    return {
      type: "call",
      id: msg.id,
      method: msg.method,
      params: typeof msg.params === "object" && msg.params !== null && !Array.isArray(msg.params) ? (msg.params as Record<string, unknown>) : {},
    };
  }
  if (msg.type === "call-cancel" && typeof msg.id === "number") return { type: "call-cancel", id: msg.id };
  return null;
}

export function markInbound<T extends PanelInboundMessage>(message: T): PanelMessage<T> {
  return { ...message, [PANEL_MESSAGE_MARK]: 1 } as PanelMessage<T>;
}

/** 注入到面板里的运行时（ES5，不依赖任何库；不能出现 "</script>" 字面量，否则会把自己的 <script> 截断） */
export const PANEL_RUNTIME_SCRIPT = `(function () {
  var seq = 0;
  var pending = new Map();
  var listeners = [];
  var readyListeners = [];
  var context = null;
  function post(msg) {
    msg["${PANEL_MESSAGE_MARK}"] = 1;
    window.parent.postMessage(msg, "*");
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || m["${PANEL_MESSAGE_MARK}"] !== 1) return;
    if (m.type === "init") {
      context = m.context || null;
      readyListeners.forEach(function (fn) { try { fn(context); } catch (err) { console.error(err); } });
      readyListeners = [];
      return;
    }
    if (m.type === "result") {
      var p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(new Error(m.error || "panel call failed"));
      return;
    }
    if (m.type === "event") {
      listeners.forEach(function (fn) { try { fn(m.data); } catch (err) { console.error(err); } });
    }
  });
  window.piPanel = {
    call: function (method, params) {
      return new Promise(function (resolve, reject) {
        var id = ++seq;
        pending.set(id, { resolve: resolve, reject: reject });
        post({ type: "call", id: id, method: String(method), params: params || {} });
      });
    },
    onEvent: function (fn) {
      listeners.push(fn);
      return function () {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    onReady: function (fn) {
      if (context) { try { fn(context); } catch (err) { console.error(err); } }
      else readyListeners.push(fn);
    },
  };
  Object.defineProperty(window.piPanel, "context", { get: function () { return context; } });
  post({ type: "ready" });
})();`;

/**
 * 把运行时脚本插进面板 HTML：有 <head …> 就紧跟其后，没有就插在 <html …> 之后，连 <html> 都没有
 * （作者只给了片段）就放最前面——都在面板自己的脚本之前执行，`piPanel` 一定先于面板代码存在。
 */
export function injectPanelRuntime(html: string): string {
  // 运行时里出现 </script 就会把自己的 <script> 截断——构造上不会有，但改脚本时撞上了要在模块加载时就炸
  if (/<\/script/i.test(PANEL_RUNTIME_SCRIPT)) {
    throw new Error("PANEL_RUNTIME_SCRIPT must not contain a closing script tag");
  }
  const script = `<script>${PANEL_RUNTIME_SCRIPT}</script>`;
  const headOpen = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return `${html.slice(0, at)}${script}${html.slice(at)}`;
  }
  const htmlOpen = /<html(?:\s[^>]*)?>/i.exec(html);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}${script}${html.slice(at)}`;
  }
  return `${script}${html}`;
}

export function readPanelTheme(doc: Document | undefined): "dark" | "light" {
  return doc?.documentElement?.classList.contains("dark") ? "dark" : "light";
}
