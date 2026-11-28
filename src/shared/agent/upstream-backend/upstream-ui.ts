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

/** 桥上承载 UI 请求/回答的保留 channel 名（扩展侧 `_compat/ui.ts` 同名字面量）。 */
export const UI_BRIDGE_CHANNEL = "__ui";

/**
 * 保留 channel：内部用途，不得出现在能力表（getChannelCapabilities）里。
 *  - `__ui`：fork UI 机制（askUserQuestion / respondUI，见 upstream-ui 本文件）；
 *  - `__app`：权限扩展的 fork-only 控制 RPC（get/set_permission_mode，见
 *    extensions/permissions/index.ts 的 APP_CONTROL_CHANNEL）；
 *  - `__bridge`：桥探针（历史保留名）。
 */
export const RESERVED_BRIDGE_CHANNELS: ReadonlySet<string> = new Set(["__ui", "__app", "__bridge"]);

/** 权限扩展的控制 channel（extensions/permissions 的 APP_CONTROL_CHANNEL 同名）。 */
export const APP_CONTROL_CHANNEL = "__app";

/** UI 请求来源。 */
export type UiRequestSource = "stdout" | "bridge";

const UI_RESOLVE_REASONS: ReadonlySet<string> = new Set(["responded", "timeout", "aborted"]);

/**
 * 未决 UI 请求的来源记账。同 id 重复登记按"先登记者为准"（两边 id 空间重叠时
 * 保持确定性，不互相覆盖）；解决/关闭时删除。
 */
export class UpstreamUIRegistry {
  private sources = new Map<string, UiRequestSource>();

  noteRequest(id: string, source: UiRequestSource): void {
    if (this.sources.has(id)) return;
    this.sources.set(id, source);
  }

  noteResolved(id: string): void {
    this.sources.delete(id);
  }

  sourceOf(id: string): UiRequestSource | undefined {
    return this.sources.get(id);
  }

  /** CLI 退出：全部清空。 */
  reset(): void {
    this.sources.clear();
  }

  /** 桥关闭：只清桥来源（stdout 侧未决请求不受桥影响）。 */
  resetBridge(): void {
    for (const [id, source] of [...this.sources]) {
      if (source === "bridge") this.sources.delete(id);
    }
  }

  /** 诊断/测试用：未决请求数。 */
  get size(): number {
    return this.sources.size;
  }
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
    this.registry.noteRequest(frame.id, source);
    // 字段不变透传（谓词已按契约 method 全集校验）
    return frame;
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
