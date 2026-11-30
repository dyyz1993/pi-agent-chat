/**
 * 上游后端的 extension UI 子协议接线（app 侧）。
 *
 * 两条来源，同一个 app 事件出口（前端卡片无差别消费
 * `ExtensionUIRequestEvent` / `ExtensionUIResolvedEvent`，见 ../protocol）：
 *
 *  1. 原生（stdout 子协议，上游 docs/rpc-extension-ui.md）：上游 CLI 扩展调
 *     `ctx.ui.select / confirm / input / editor / notify / ...` 时在 stdout 发
 *     `{ type:"extension_ui_request", id, method, ...方法自己的字段 }`；客户端在
 *     stdin 回 `{ type:"extension_ui_response", id, ...answer }`（fork
 *     RpcClient.respondUI 逐字段一致的序列化）。上游 1.6.1 不发
 *     `extension_ui_resolved`（dist 无该字符串），这里的 resolved 分支是为
 *     fork 兼容保留的防御路径。
 *  2. 桥（fd3，fork 私有 UI 方法）：扩展侧 `_compat/ui.ts` 向保留 channel
 *     `__ui` push `{ type:"extension_ui_request", id, method, ... }`；app 回答时
 *     向 `__ui` 发 call 帧 `{ __call:"respond", id, ...answer }`；扩展侧落定后
 *     自行 push `{ type:"extension_ui_resolved", id, reason }`（app 不重复发）。
 *
 * 来源记账（UpstreamUIRegistry）：stdout 与桥两边 id 空间独立（各自 randomUUID），
 * 理论上可能重叠；按"先登记者为准"记每个 id 的来源，respondUI 按来源路由，
 * 不串线。来源未知（如进程重启后恢复的 id）时按 fork RpcClient.respondUI 的
 * 行为写 stdin——CLI 对不认识的 id 静默忽略，无害。
 */

import type { ExtensionUIRequestEvent, ExtensionUIResolvedEvent } from "../protocol";

// 保留 channel 名的唯一来源是 ./bridge-channels（无依赖模块，脚本也能直接
// 导入）；这里原样再导出，app 内既有的 import 路径不变。
export {
  APP_CONTROL_CHANNEL,
  RESERVED_BRIDGE_CHANNELS,
  UI_BRIDGE_CHANNEL,
} from "./bridge-channels";

/** UI 请求来源。 */
export type UiRequestSource = "stdout" | "bridge";

const UI_RESOLVE_REASONS: ReadonlySet<string> = new Set(["responded", "timeout", "aborted"]);

/** 需要人回答的 UI 请求；notify / setStatus / setWidget / setTitle / set_editor_text 是单向的，不算未决 */
const UI_INTERACTIVE_METHODS: ReadonlySet<string> = new Set([
  "askUserQuestion",
  "select",
  "confirm",
  "input",
  "editor",
]);

/**
 * 未决 UI 请求的来源记账。同 id 重复登记按"先登记者为准"（两边 id 空间重叠时
 * 保持确定性，不互相覆盖）；解决/关闭时删除。
 *
 * 桥来源的交互式请求原文也留着：上游 `get_state` 的 `pendingUIRequests` 只认它自己的
 * 原生对话框，fork 机制的 askUserQuestion / 权限确认（走 `__ui`）不在里面——不留的话
 * 断线重连的客户端和 MCP 的 `status` 工具都看不到它们。解决 / 桥关闭 / CLI 退出时一起清，
 * 数量天然有界（每个请求要么被回答要么在扩展侧超时）。
 */
export class UpstreamUIRegistry {
  private sources = new Map<string, UiRequestSource>();
  private bridgeRequests = new Map<string, ExtensionUIRequestEvent>();

  noteRequest(id: string, source: UiRequestSource, frame?: ExtensionUIRequestEvent): void {
    if (this.sources.has(id)) return;
    this.sources.set(id, source);
    if (source === "bridge" && frame && UI_INTERACTIVE_METHODS.has(frame.method)) {
      this.bridgeRequests.set(id, frame);
    }
  }

  noteResolved(id: string): void {
    this.sources.delete(id);
    this.bridgeRequests.delete(id);
  }

  sourceOf(id: string): UiRequestSource | undefined {
    return this.sources.get(id);
  }

  /** 桥来源、还没解决的交互式请求（上游 state 里看不到的那部分）。 */
  pendingBridgeRequests(): ExtensionUIRequestEvent[] {
    return [...this.bridgeRequests.values()];
  }

  /** CLI 退出：全部清空。 */
  reset(): void {
    this.sources.clear();
    this.bridgeRequests.clear();
  }

  /** 桥关闭：只清桥来源（stdout 侧未决请求不受桥影响）。 */
  resetBridge(): void {
    for (const [id, source] of [...this.sources]) {
      if (source === "bridge") this.sources.delete(id);
    }
    this.bridgeRequests.clear();
  }

  /** 诊断/测试用：未决请求数。 */
  get size(): number {
    return this.sources.size;
  }
}

/**
 * `pendingUIRequests` = 上游 state 里的 + 桥来源的（按 id 去重，上游的在前面）。
 * client 没有 `getPendingBridgeUiRequests`（ion 后端等）时只返回上游那部分。
 */
export function mergePendingUiRequests(
  upstream: ExtensionUIRequestEvent[] | undefined,
  client: unknown,
): ExtensionUIRequestEvent[] {
  const fromUpstream = Array.isArray(upstream) ? upstream : [];
  const getter = (client as { getPendingBridgeUiRequests?: unknown } | null | undefined)
    ?.getPendingBridgeUiRequests;
  if (typeof getter !== "function") return fromUpstream;
  const seen = new Set(fromUpstream.map((request) => request.id));
  const merged = [...fromUpstream];
  for (const request of getter.call(client) as ExtensionUIRequestEvent[]) {
    if (seen.has(request.id)) continue;
    seen.add(request.id);
    merged.push(request);
  }
  return merged;
}

/** respondUI 的 I/O 面：写 stdin 与回桥（桥不存在时为 no-op）。 */
export interface UpstreamUIDeps {
  /**
   * fork RpcClient.respondUI 的写 stdin 语义：CLI 不在或 stdin 不可写时返回
   * false（静默）。入参是不带换行的 JSON 文本。
   */
  writeToStdin: (jsonLine: string) => boolean;
  /** 桥来源的回答：向 `__ui` 发 call 帧 `{ __call:"respond", id, ...answer }`。 */
  bridgeCallRespond: (params: Record<string, unknown>) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** resolved 事件的 reason 合法性（扩展侧 hub 只发这三种）。 */
export function isUiResolveReason(value: unknown): value is ExtensionUIResolvedEvent["reason"] {
  return typeof value === "string" && UI_RESOLVE_REASONS.has(value);
}

/** app 契约里 extension_ui_request 的 method 全集（前端 switch 的消费面）。 */
const UI_REQUEST_METHODS: ReadonlySet<string> = new Set([
  "askUserQuestion",
  "select",
  "confirm",
  "input",
  "editor",
  "notify",
  "setStatus",
  "setWidget",
  "setTitle",
  "set_editor_text",
]);

/**
 * 帧谓词：`Record<string, unknown>` → app 事件类型 + 保留透传字段的交集。
 * 不做断言转换；字段透传语义由交集里的索引签名承载（原样作为 app 事件发出，
 * 字段不变）。method/reason 按契约全集聚合校验，谓词不撒谎。
 */
type UiRequestEvent = ExtensionUIRequestEvent & { [key: string]: unknown };
type UiResolvedEvent = ExtensionUIResolvedEvent & { [key: string]: unknown };

function isUiRequestEvent(frame: Record<string, unknown>): frame is UiRequestEvent {
  return (
    frame.type === "extension_ui_request" &&
    typeof frame.id === "string" &&
    typeof frame.method === "string" &&
    UI_REQUEST_METHODS.has(frame.method)
  );
}

function isUiResolvedEvent(frame: Record<string, unknown>): frame is UiResolvedEvent {
  return (
    frame.type === "extension_ui_resolved" &&
    typeof frame.id === "string" &&
    isUiResolveReason(frame.reason)
  );
}

/**
 * app 侧 UI 子协议 glue：帧分类（stdout/桥 → app 事件）+ respondUI 路由。
 * 纯逻辑可单测（内存 io，不 spawn 进程）；UpstreamRpcClient 持有一个实例。
 */
export class UpstreamUIChannel {
  readonly registry = new UpstreamUIRegistry();

  constructor(private readonly deps: UpstreamUIDeps) {}

  /**
   * stdout 上的 `extension_ui_request` 帧：原样作为 app 事件发出（字段不变），
   * 并按 stdout 记账。形状不符（无契约 method 等）时返回 null（丢弃）。
   */
  onStdoutRequest(frame: Record<string, unknown>): ExtensionUIRequestEvent | null {
    if (!isUiRequestEvent(frame)) return null;
    return this.noteRequest(frame, "stdout");
  }

  /** stdout 上的 `extension_ui_resolved` 帧（fork 语义；上游 1.6.1 不发）。 */
  onStdoutResolved(frame: Record<string, unknown>): ExtensionUIResolvedEvent | null {
    if (!isUiResolvedEvent(frame)) return null;
    this.registry.noteResolved(frame.id);
    return frame;
  }

  /**
   * 桥 `__ui` channel 的入站 data：UI 请求 / 已解决通知。请求按 bridge 记账，
   * 事件与原生帧走同一出口；respond 的 ack 帧（`{ok, invokeId}`）返回 null。
   */
  onBridgeFrame(data: unknown): ExtensionUIRequestEvent | ExtensionUIResolvedEvent | null {
    if (!isRecord(data)) return null;
    if (isUiRequestEvent(data)) return this.noteRequest(data, "bridge");
    if (isUiResolvedEvent(data)) {
      this.registry.noteResolved(data.id);
      return data;
    }
    return null;
  }

  private noteRequest(
    frame: UiRequestEvent,
    source: UiRequestSource,
  ): ExtensionUIRequestEvent | null {
    // 桥来源的交互式请求留原文（上游 state 里看不到它们）；stdout 来源上游自己会报
    this.registry.noteRequest(frame.id, source, source === "bridge" ? frame : undefined);
    // 字段不变透传（谓词已按契约 method 全集校验）
    return frame;
  }

  /** 桥来源、还没解决的交互式请求（合并进 getState 的 pendingUIRequests）。 */
  pendingBridgeRequests(): ExtensionUIRequestEvent[] {
    return this.registry.pendingBridgeRequests();
  }

  /**
   * respondUI（fork RpcClient.respondUI 的路由版）：桥来源回桥，其余写 stdin。
   * fire-and-forget：不等待扩展 ack，错误静默（fork 行为）。
   */
  respondUI(requestId: string, response: Record<string, unknown>): void {
    const source = this.registry.sourceOf(requestId);
    this.registry.noteResolved(requestId);
    if (source === "bridge") {
      this.deps.bridgeCallRespond({ id: requestId, ...response });
      return;
    }
    // stdout 来源（或来源未知）：fork 逐字段一致的序列化
    const line = JSON.stringify({ type: "extension_ui_response", id: requestId, ...response });
    this.deps.writeToStdin(line);
  }

  /** CLI 退出：清空全部记账。 */
  reset(): void {
    this.registry.reset();
  }

  /** 桥关闭：只清桥来源。 */
  resetBridge(): void {
    this.registry.resetBridge();
  }
}
