/**
 * 插件 UI 面板（会话优先第 4 期 PR-H）——扩展侧。
 *
 * 扩展声明一个面板（一段 HTML，app 放进沙箱 iframe 里跑），app 把它列进工作区「+」菜单、
 * 画成一个页签；面板里的脚本经 postMessage 调这里注册的方法、收扩展主动推的事件。
 *
 * 传输：fd 3 桥上的保留 channel `__panels`（不进能力表，和 `__ui` / `__host` 一类）：
 *   app → 扩展  { __call:"list" }                         → { panels:[…], invokeId }
 *   app → 扩展  { __call:"call", panelId, method, params } → { ok:true, result } | { ok:false, error }（都带 invokeId）
 *   扩展 → app  { type:"event", panelId, data }            → push 帧，app 广播给前端
 *
 * 进程级唯一：上游给每个 `-e` 入口开一个 jiti 实例，本模块会被复制多份——面板注册表挂 globalThis
 * （和 bridge.ts / coordinator/shared-channel.ts 同一模式）。同名面板（extension:id 相同）按"替换"处理，
 * 这正好是 reload / switch_session 重跑工厂时想要的语义。
 *
 * 安全边界（app 侧实现，这里只约定）：面板 HTML 跑在 `sandbox="allow-scripts"` 的 iframe 里（不给
 * allow-same-origin），拿不到页面的 DOM / localStorage / token；它只能 `piPanel.call()` 到这里注册过的方法。
 * 所以**别把危险能力原样暴露成方法**——方法就是扩展愿意让面板代码调用的全部。
 */

import { getSharedBridge } from "./bridge.ts";

/** app ↔ 扩展的保留 channel 名（app 侧同名字面量见 src/shared/agent/upstream-backend/bridge-channels.ts） */
export const PANELS_CHANNEL = "__panels";

/** 面板 HTML 的上限（桥上单帧 4 MB；留足余量，防失控的扩展把整页塞进来） */
export const MAX_PANEL_HTML_CHARS = 512 * 1024;

export interface UiPanelDefinition {
  /** 命名空间 = 扩展名；app 侧完整面板 id 为 `plugin:<extension>:<id>` */
  extension: string;
  /** 这个扩展内唯一 */
  id: string;
  /** 「+」菜单和页签上显示的名字 */
  title: string;
  /** lucide 图标名（可选，缺省拼图） */
  icon?: string;
  /**
   * 整个 HTML 文档或片段。app 会在 `<head>` 后注入一段运行时（`window.piPanel`，见 app 侧
   * `injectPanelRuntime`），再放进沙箱 iframe。
   */
  html: string;
}

export interface UiPanelCallContext {
  /** 发起调用的会话（app 传过来的；没有会话的面板调用没有它） */
  sessionId?: string;
}

export type UiPanelMethodHandler = (
  params: Record<string, unknown>,
  ctx: UiPanelCallContext,
) => unknown | Promise<unknown>;

export interface UiPanelHandle {
  /** 给这个面板的 iframe 推一条事件（面板里 `piPanel.onEvent(fn)` 收） */
  emit: (data: unknown) => void;
  unregister: () => void;
}

interface PanelEntry {
  panel: UiPanelDefinition;
  handlers: Map<string, UiPanelMethodHandler>;
}

const REGISTRY_GLOBAL_KEY = "__pi_agent_chat_compat_ui_panels__";
type Registry = Map<string, PanelEntry>;
const globalStore = globalThis as typeof globalThis & { [REGISTRY_GLOBAL_KEY]?: Registry };

function getRegistry(): Registry {
  const existing = globalStore[REGISTRY_GLOBAL_KEY];
  if (existing) return existing;
  const created: Registry = new Map();
  globalStore[REGISTRY_GLOBAL_KEY] = created;
  return created;
}

export function panelKey(extension: string, id: string): string {
  return `${extension}:${id}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 喂给 app 的面板清单（html 原样带上：面板是 iframe srcdoc，不走文件服务） */
export function listUiPanels(): UiPanelDefinition[] {
  return listUiPanelsWith(getRegistry());
}

/** 测试用：清空进程级注册表 */
export function resetUiPanelsForTests(): void {
  globalStore[REGISTRY_GLOBAL_KEY] = undefined;
}

/**
 * 一次 app → 扩展 的面板调用（纯逻辑，单测直接喂帧）。
 * 返回值一定带 ok；处理器抛错也变成 ok:false（和 fork ServerChannel"抛错只打日志不回包"不同——
 * 面板在等回包，沉默就是一直转圈）。
 */
export async function dispatchUiPanelCall(
  frame: Record<string, unknown>,
  registry: Registry = getRegistry(),
): Promise<Record<string, unknown>> {
  const invokeId = typeof frame.invokeId === "string" ? frame.invokeId : undefined;
  const reply = (body: Record<string, unknown>): Record<string, unknown> =>
    invokeId ? { ...body, invokeId } : body;
  const method = frame.__call;
  if (method === "list") {
    return reply({ panels: listUiPanelsWith(registry) });
  }
  if (method !== "call") {
    return reply({ ok: false, error: `__panels: unknown method "${String(method)}"` });
  }
  const panelId = typeof frame.panelId === "string" ? frame.panelId : "";
  const entry = registry.get(panelId);
  if (!entry) return reply({ ok: false, error: `panel not found: ${panelId || "(missing panelId)"}` });
  const name = typeof frame.method === "string" ? frame.method : "";
  const handler = entry.handlers.get(name);
  if (!handler) return reply({ ok: false, error: `panel "${panelId}" has no method "${name}"` });
  const params = isRecord(frame.params) ? frame.params : {};
  try {
    const result = await handler(params, { sessionId: typeof frame.sessionId === "string" ? frame.sessionId : undefined });
    return reply({ ok: true, result: result === undefined ? null : result });
  } catch (err) {
    return reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

function listUiPanelsWith(registry: Registry): UiPanelDefinition[] {
  return [...registry.values()].map((entry) => entry.panel);
}

/** 把 `__panels` 的分发器挂到桥上（同名替换语义：每次注册面板都重挂一遍，分发器只认注册表）。返回可用的 channel handle。 */
function attachPanelsChannel() {
  const raw = getSharedBridge().registerChannel(PANELS_CHANNEL);
  raw.onReceive((data: unknown) => {
    if (!isRecord(data) || typeof data.__call !== "string") return;
    void dispatchUiPanelCall(data).then((reply) => raw.send(reply));
  });
  return raw;
}

/**
 * 声明一个面板。在扩展工厂里调用（工厂会在 reload / 会话切换时重跑，重跑 = 重新声明 = 替换）。
 *
 *   export default function (pi: ExtensionAPI) {
 *     const api = createCompatApi(pi, undefined, "my-ext");
 *     const panel = registerUiPanel(
 *       { extension: "my-ext", id: "board", title: "看板", html: PANEL_HTML },
 *       {
 *         async stats() { return { todo: await countTodos() }; },
 *         async add(params) { await addTodo(String(params.text)); return { ok: true }; },
 *       },
 *     );
 *     pi.on("agent_end", () => panel.emit({ kind: "changed" }));
 *   }
 */
export function registerUiPanel(
  panel: UiPanelDefinition,
  handlers: Record<string, UiPanelMethodHandler> = {},
): UiPanelHandle {
  if (!panel.extension?.trim()) throw new Error("registerUiPanel: extension is required");
  if (!panel.id?.trim()) throw new Error("registerUiPanel: id is required");
  if (typeof panel.html !== "string" || panel.html.length === 0) {
    throw new Error(`registerUiPanel(${panel.extension}:${panel.id}): html is required`);
  }
  if (panel.html.length > MAX_PANEL_HTML_CHARS) {
    throw new Error(
      `registerUiPanel(${panel.extension}:${panel.id}): html is ${panel.html.length} chars, over the ${MAX_PANEL_HTML_CHARS} limit`,
    );
  }
  const key = panelKey(panel.extension, panel.id);
  const registry = getRegistry();
  const entry: PanelEntry = { panel: { ...panel, extension: panel.extension.trim(), id: panel.id.trim() }, handlers: new Map(Object.entries(handlers)) };
  registry.set(key, entry);
  const raw = attachPanelsChannel();
  return {
    emit: (data: unknown) => raw.send({ type: "event", panelId: key, data }),
    unregister: () => {
      registry.delete(key);
    },
  };
}

/**
 * 仓库外的扩展（`~/.pi/agent/extensions/`、项目 `.pi/extensions/`）import 不到 `_compat`，所以模块一加载就把
 * `registerUiPanel` 挂到 globalThis（`_host` 每个进程都 import `_compat/index`，所以一定装得上）：
 *
 *   const { registerUiPanel } = (globalThis as any).__piAgentChat;
 *   registerUiPanel({ extension: "my-ext", id: "board", title: "看板", html }, { … });
 *
 * 每个 jiti 副本都会执行这段：幂等（只是把函数换成自己这份），注册表仍只有 globalThis 里那一份。
 */
const GLOBAL_API_KEY = "__piAgentChat";
const globalApi = globalThis as typeof globalThis & {
  [GLOBAL_API_KEY]?: { registerUiPanel: typeof registerUiPanel };
};
if (!globalApi[GLOBAL_API_KEY]) globalApi[GLOBAL_API_KEY] = { registerUiPanel };
else globalApi[GLOBAL_API_KEY].registerUiPanel = registerUiPanel;
