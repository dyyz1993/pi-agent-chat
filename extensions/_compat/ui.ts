/**
 * fork UI 机制的兼容层 —— ctx.ui.askUserQuestion / ctx.respondUI / pi.on("ui")。
 *
 * fork 语义来源（pi-momo-fork packages/coding-agent）：
 *  - src/core/extensions/types.ts：ExtensionUIContext.askUserQuestion、respondUI、
 *    UIEvent / UIEventResult、AskUserQuestion* 类型（本文件原样声明形状）；
 *  - src/core/extensions/runner.ts：wrapUIForInterception（ui 事件先派发给扩展
 *    处理器，处理器回包先到先得）+ pendingUIResponses（respondUI 异步注入，
 *    晚到的被忽略；未知 id 走默认 respondUIFn no-op 并返回取消函数）+
 *    noOpUIContext（无 UI 环境的降级：askUserQuestion = async () => undefined）；
 *  - src/modes/rpc/rpc-ui.ts：createDialogPromise 的 timeout/signal 语义
 *    （signal 已 abort → 立即默认值不发请求；timeout 归一化，非法值回退 60s；
 *    落定时发 extension_ui_resolved {id, reason}）。
 *
 * 桥协议（与 app 侧 src/shared/agent/upstream-backend/upstream-ui.ts 对应）：
 *  - 请求：向保留 channel `__ui` push
 *    `{ type:"extension_ui_request", id, method:"askUserQuestion", title, message?,
 *    questions, toolCallId?, hookMeta?, permissionMeta?, timeout }`
 *    （字段与 fork 当年 stdout 上发的形状一致，JSON 序列化后 undefined 字段自然掉）；
 *  - 回答：宿主对 `__ui` 发 call 帧 data `{ __call:"respond", id, ...answer }`；
 *    本侧解析后落定 pending，并回 ack `{ ok:true, invokeId }`（宿主 call 落定）；
 *  - 已解决：本侧向 `__ui` push `{ type:"extension_ui_resolved", id, reason }`
 *    （app 侧不重复发；宿主回答 / respondUI 注入 / 超时 / abort 四种落定都会发）。
 *
 * 与 fork 的差异见 README.md「UI 机制」一节（要点：fork 的 confirm/select/
 * input/editor/notify 也会派发 ui 事件，兼容层只有 askUserQuestion 派发——上游
 * 原生对话框在 CLI 进程内不可观察；fork 在 respondUI 回答缺 answers 时会重新
 * 打开对话框，兼容层按 rpc-ui 的 parseResponse 语义落定为 undefined）。
 */

import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { getSharedBridge, type RawChannel } from "./bridge";
import type { CompatApi } from "./compat";

// ── fork types.ts 的 UI 类型形状（原样声明；fork 内部泛型放宽见注释）──────

export interface AskUserQuestionOption {
  label: string;
  description?: string;
  preview?: string;
}

export interface AskUserQuestion {
  id: string;
  header: string;
  question: string;
  options: AskUserQuestionOption[];
  multiSelect?: boolean;
}

export interface AskUserQuestionAnswer {
  selected: string[];
  text?: string;
}

export interface AskUserQuestionResponse {
  action: "responded";
  answers: Record<string, AskUserQuestionAnswer>;
  annotations?: Record<string, unknown>;
}

export type AskUserQuestionOptions = ExtensionUIDialogOptions & {
  title?: string;
  message?: string;
};

/** fork ExtensionUIDialogOptions（原样；hookMeta 字段集与 fork 一致）。 */
export interface ExtensionUIDialogOptions {
  /** AbortSignal to programmatically dismiss the dialog. */
  signal?: AbortSignal;
  /** Timeout in milliseconds. Dialog auto-dismisses with live countdown display. */
  timeout?: number;
  /** Allow multiple selections for select dialogs. */
  multiple?: boolean;
  /** Tool call associated with the dialog, if any. */
  toolCallId?: string;
  /** Confirm button label override for confirmation dialogs. */
  confirmText?: string;
  /** Cancel button label override for confirmation dialogs. */
  cancelText?: string;
  /** Hook-specific metadata used by RPC clients to render permission prompts. */
  hookMeta?: {
    toolName?: string;
    matcher?: string;
    description?: string;
    command?: string;
    hookCommand?: string;
    eventName?: string;
    source?: string;
    reason?: string;
    confirmText?: string;
    cancelText?: string;
  };
  /**
   * fork ExtensionUIPermissionMeta（结构照抄）。fork 内部类型 PermissionAction /
   * PermissionRequest["rememberOptions"] 不在本包类型面里，放宽为 string[] /
   * unknown（字段名与层级不变，见 README 差异表）。
   */
  permissionMeta?: ExtensionUIPermissionMeta;
}

export type ExtensionUIPermissionMeta =
  | {
      type: "path_boundary";
      path: string;
      cwd: string;
      toolName: string;
      scope: "read" | "write";
      relativeTo: string;
    }
  | {
      type: "permission_runtime";
      requestId: string;
      provider: string;
      subject: string;
      actions: string[];
      rememberOptions?: unknown;
      toolCallId?: string;
      metadata?: unknown;
    }
  | {
      type: "goal_approval";
      kind: "contract" | "authority_amendment" | "pending_risk";
      goalId: string;
      generation: number;
      objective?: string;
      rationale?: string;
      authorities?: Array<Record<string, unknown>>;
    };

/** fork UIEvent：pi.on("ui") 处理器收到的事件（原样声明）。 */
export interface UIEvent {
  type: "ui";
  id: string;
  method: "askUserQuestion" | "confirm" | "select" | "input" | "notify" | "editor";
  title: string;
  message?: string;
  options?: string[];
  questions?: AskUserQuestion[];
  placeholder?: string;
  prefill?: string;
  notifyType?: "info" | "warning" | "error";
  multiple?: boolean;
  toolCallId?: string;
  hookMeta?: {
    toolName?: string;
    matcher?: string;
    description?: string;
    command?: string;
    hookCommand?: string;
    eventName?: string;
    source?: string;
    reason?: string;
  };
  permissionMeta?: ExtensionUIPermissionMeta;
  signal?: AbortSignal;
  timeout?: number;
}

/** fork UIEventResult：ui 处理器 / respondUI 的回答形状（原样声明）。 */
export type UIEventResult =
  | { action: "responded"; confirmed: boolean }
  | { action: "responded"; value: string }
  | AskUserQuestionResponse
  | undefined;

export type UIEventHandler = (
  event: UIEvent,
  ctx: CompatExtensionContext,
) => UIEventResult | Promise<UIEventResult>;

export type UiResolveReason = "responded" | "timeout" | "aborted";

/**
 * fork 形状的 ExtensionContext：上游 ctx 原样继承（原型链），额外挂 fork 私有
 * 成员 respondUI 与 fork 形状的 ui（askUserQuestion；select/confirm 等原生方法
 * 经原型链保持上游行为）。forkCtx(api, ctx) 产出。
 */
export type CompatExtensionContext = ExtensionContext & {
  /** fork ctx.respondUI：向本进程内未决的 UI 请求注入回答（先到先得）。 */
  respondUI(id: string, result: UIEventResult): () => void;
  ui: ExtensionContext["ui"] & {
    askUserQuestion(
      questions: AskUserQuestion[],
      opts?: AskUserQuestionOptions,
    ): Promise<AskUserQuestionResponse | undefined>;
  };
};

/** fork rpc-ui DEFAULT_EXTENSION_UI_TIMEOUT_MS（同值）。 */
export const DEFAULT_EXTENSION_UI_TIMEOUT_MS = 60_000;

/** fork rpc-ui normalizeDialogTimeout（同语义：非法值回退默认）。 */
export function normalizeDialogTimeout(timeout: unknown): number {
  if (typeof timeout !== "number") return DEFAULT_EXTENSION_UI_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout <= 0) return DEFAULT_EXTENSION_UI_TIMEOUT_MS;
  return timeout;
}

/** 桥上承载 UI 请求/回答的保留 channel 名（与 app 侧 upstream-ui.ts 双写一致）。 */
export const UI_BRIDGE_CHANNEL = "__ui";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * fork wrappedAskUserQuestion / rpc-ui parseResponse 的合并判定：回答必须是
 * `{ action:"responded", answers }` 才算 askUserQuestion 的有效回答；其余
 * （cancelled、confirmed、undefined 等）落定为 undefined。fork 在"respondUI 注入
 * 了缺 answers 的回答"时会重新打开对话框——兼容层不重开，按此判定落定 undefined
 * （README 差异表）。
 */
function isAskUserQuestionResponse(result: unknown): result is AskUserQuestionResponse {
  return (
    isRecord(result) &&
    result.action === "responded" &&
    isRecord(result.answers) &&
    (result.annotations === undefined || isRecord(result.annotations))
  );
}

function parseAskUserQuestionResponse(result: unknown): AskUserQuestionResponse | undefined {
  // fork rpc-ui parseResponse 的提取语义：只取 {action, answers, annotations}，
  // 不透传桥帧上的其他 wire 字段（__call/id/invokeId 等）
  if (!isAskUserQuestionResponse(result)) return undefined;
  return {
    action: "responded",
    answers: result.answers,
    ...(result.annotations === undefined ? {} : { annotations: result.annotations }),
  };
}

interface PendingUI {
  settle: (result: unknown, reason: UiResolveReason) => void;
}

/**
 * UI hub（模块级单例，跨扩展共享——fork 的 pendingUIResponses / ui 处理器表也是
 * runner 级共享的）。职责：
 *  - 维护 ui 事件处理器表（pi.on("ui")）与未决请求表；
 *  - askUserQuestion：派发 ui 事件 → 处理器回包先到先得 → 否则经桥发请求，
 *    等 `__ui` 的 respond / 超时 / abort；
 *  - respondUI：向未决请求注入回答（fork runner.respondUI 语义）；
 *  - 落定时向宿主 push extension_ui_resolved（fork rpc-ui 在 CLI stdout 发，
 *    桥上由扩展侧发，app 不重复发）。
 */
export class CompatUIHub {
  private pending = new Map<string, PendingUI>();
  private handlers = new Set<UIEventHandler>();
  private channel: RawChannel | null = null;
  private closeListenerAttached = false;
  private contextProvider: (() => CompatExtensionContext) | null = null;

  /** compat api 装配时注入：ui 处理器派发时用的 fork 形状 ctx。 */
  setContextProvider(provider: () => CompatExtensionContext): void {
    this.contextProvider = provider;
  }

  /** fork pi.on("ui")：注册 ui 事件处理器，返回退订函数。 */
  onUI(handler: UIEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /**
   * fork ctx.ui.askUserQuestion（经 forkCtx 挂载；sourceCtx 是宿主 fork 形状
   * ctx，供 ui 事件派发时给处理器——fork 每次 emit 都带 ctx）。
   */
  async askUserQuestion(
    questions: AskUserQuestion[],
    opts?: AskUserQuestionOptions,
    sourceCtx?: CompatExtensionContext,
  ): Promise<AskUserQuestionResponse | undefined> {
    const id = randomUUID();
    // fork runner wrappedAskUserQuestion 的 UIEvent 形状（字段一一对应）
    const event: UIEvent = {
      type: "ui",
      id,
      method: "askUserQuestion",
      title: opts?.title ?? "Question",
      message: opts?.message,
      questions,
      toolCallId: opts?.toolCallId,
      hookMeta: opts?.hookMeta,
      permissionMeta: opts?.permissionMeta,
      signal: opts?.signal,
      timeout: opts?.timeout,
    };

    // fork wrapUIForInterception：先派发 ui 事件；处理器回包（含 answers）直接用
    const handlerResult = await this.emitUIEvent(event, sourceCtx);
    if (handlerResult?.action === "responded" && "answers" in handlerResult) {
      return handlerResult;
    }

    // 桥不可用 → fork 无 UI 环境（noOpUIContext.askUserQuestion = async () => undefined）
    const channel = this.ensureChannel();
    if (!channel) return undefined;

    // fork rpc-ui createDialogPromise：signal 已 abort → 立即默认值，不发请求
    if (opts?.signal?.aborted) return undefined;

    const timeoutMs = normalizeDialogTimeout(opts?.timeout);
    return new Promise<AskUserQuestionResponse | undefined>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = (): void => {
        settle(undefined, "aborted");
      };
      const settle = (result: unknown, reason: UiResolveReason): void => {
        if (!this.pending.delete(id)) return; // 先到先得；晚到的回答被忽略（fork 语义）
        if (timer) clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
        resolve(reason === "responded" ? parseAskUserQuestionResponse(result) : undefined);
        this.pushResolved(id, reason);
      };
      this.pending.set(id, { settle });
      timer = setTimeout(() => settle(undefined, "timeout"), timeoutMs);
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      // fork rpc-ui 的 stdout 请求载荷（字段一致；JSON 序列化时 undefined 字段自然掉）
      channel.send({
        type: "extension_ui_request",
        id,
        method: "askUserQuestion",
        title: event.title,
        message: opts?.message,
        questions,
        toolCallId: opts?.toolCallId,
        hookMeta: opts?.hookMeta,
        permissionMeta: opts?.permissionMeta,
        timeout: timeoutMs,
      });
    });
  }

  /**
   * fork ctx.respondUI（fork runner.respondUI 语义）：向本进程内未决请求注入
   * 回答，先到先得；未知 id 静默（fork 默认 respondUIFn 是 no-op）。返回取消
   * 函数（fork 默认 respondUIFn 的返回值是 no-op 函数）。
   */
  respondUI(id: string, result: UIEventResult): () => void {
    const entry = this.pending.get(id);
    if (entry) entry.settle(result, "responded");
    return () => {};
  }

  /** 诊断/测试用：未决请求数。 */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** 诊断/测试用：已注册的 ui 处理器数。 */
  get handlerCount(): number {
    return this.handlers.size;
  }

  /**
   * 测试工具用（extensions/_compat/testing）：直接派发一个 UI 事件给已注册的
   * ui 处理器（fork emitUIEventAsync 语义：顺序派发，回包 action=responded
   * 即返回）。兼容层只有 askUserQuestion 会自然产生 ui 事件；notify / confirm
   * 等方法的事件只能由此触发（上游原生对话框在 CLI 进程内不可观察，见
   * README「UI 机制」差异表）。
   */
  emitUIEventForTests(event: UIEvent, ctx?: CompatExtensionContext): Promise<UIEventResult> {
    return this.emitUIEvent(event, ctx);
  }

  /** 确保保留 channel `__ui` 已在共享桥上注册（懒注册，hello 会带上它）。 */
  private ensureChannel(): RawChannel | null {
    const bridge = getSharedBridge();
    if (!this.channel) {
      this.channel = bridge.registerChannel(UI_BRIDGE_CHANNEL);
      this.channel.onReceive((data) => this.handleRespondFrame(data));
    }
    if (bridge.getState() !== "active") return null;
    if (!this.closeListenerAttached) {
      this.closeListenerAttached = true;
      // 桥随宿主关闭：未决请求按 abort 落定（fork 无此场景——进程直接死亡；
      // 这里避免 askUserQuestion 悬挂到超时）
      bridge.onClosed(() => {
        for (const [, entry] of [...this.pending]) {
          entry.settle(undefined, "aborted");
        }
      });
    }
    return this.channel;
  }

  /** 宿主发来的 `__ui` call 帧：respond 方法解析回答；ack 用 invokeId reply。 */
  private handleRespondFrame(data: unknown): void {
    if (!isRecord(data) || data.__call !== "respond") return;
    if (typeof data.invokeId === "string") {
      // 回 ack（raw.send 对带 invokeId 的数据发 reply 帧；宿主 call 立即落定）
      this.channel?.send({ ok: true, invokeId: data.invokeId });
    }
    const id = typeof data.id === "string" ? data.id : "";
    if (!id) return;
    const entry = this.pending.get(id);
    if (entry) entry.settle(data, "responded");
  }

  /** 落定通知：fork rpc-ui 在 CLI stdout 发 extension_ui_resolved；桥上由本侧发。 */
  private pushResolved(id: string, reason: UiResolveReason): void {
    const bridge = getSharedBridge();
    if (bridge.getState() !== "active" || !this.channel) return;
    this.channel.send({ type: "extension_ui_resolved", id, reason });
  }

  /** fork emitUIEventAsync：顺序派发；某个处理器回包（action=responded）即用。 */
  private async emitUIEvent(
    event: UIEvent,
    sourceCtx?: CompatExtensionContext,
  ): Promise<UIEventResult> {
    const ctx = sourceCtx ?? this.contextProvider?.() ?? this.ensureBareCtx();
    for (const handler of [...this.handlers]) {
      try {
        // fork 同步/异步处理器都等结果；await 非 Promise 值原样通过
        const result: UIEventResult = await handler(event, ctx);
        if (result?.action === "responded") return result;
      } catch (err: unknown) {
        // fork：一个处理器的错误不中断派发（记日志继续）
        console.error(
          "[pi-agent-chat-compat] ui handler error:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return undefined;
  }

  /** 兜底 ctx（无任何 compat api 注入 provider 时；测试/裸用 hub 的场景）。 */
  private ensureBareCtx(): CompatExtensionContext {
    return getBareForkCtx();
  }
}

// ── forkCtx：把上游 ctx 包装成 fork 形状（迁移入口）────────────────────

/**
 * 包装上游 ctx 为 fork 形状（Object.create 原型链继承 + fork 私有成员）：
 *  - `respondUI`：兼容层 hub 的注入回答；
 *  - `ui`：上游原生方法（select/confirm/input/editor/notify/...）经原型链保持
 *    上游行为（走上游自己的 stdout 子协议，由 app 侧 A.1 接住），另挂 fork
 *    私有的 askUserQuestion（经桥）。
 *
 * `api` 参数保留调用位（迁移语义：以哪个扩展的 api 视角包装）；当前实现只用
 * ctx 与模块级 hub。兼容层的 `api.on(...)` 已在每次事件分发时自动以 forkCtx
 * 包装 ctx 传入处理器——只在 `pi.registerTool` 的 execute 等不经 on 的事件回调
 * 里才需要手动调用 forkCtx。
 */
export function forkCtx(api: CompatApi | null, ctx: ExtensionContext): CompatExtensionContext {
  void api;
  const wrapped = Object.create(ctx) as CompatExtensionContext;
  // 上游 ctx 的 ui 理论上总在；合成的空 ctx（兜底/测试）可能没有——缺省用空
  // 原型，此时 askUserQuestion / respondUI 仍可用（原生方法不可访问）
  const upstreamUi: ExtensionContext["ui"] | null = ctx.ui ?? null;
  const wrappedUi = Object.create(upstreamUi) as CompatExtensionContext["ui"];
  Object.defineProperties(wrappedUi, {
    askUserQuestion: {
      value: (
        questions: AskUserQuestion[],
        opts?: AskUserQuestionOptions,
      ): Promise<AskUserQuestionResponse | undefined> =>
        getSharedUIHub().askUserQuestion(questions, opts, wrapped),
      enumerable: true,
    },
  });
  Object.defineProperties(wrapped, {
    respondUI: {
      value: (id: string, result: UIEventResult): (() => void) =>
        getSharedUIHub().respondUI(id, result),
      enumerable: true,
    },
    ui: { value: wrappedUi, enumerable: true },
  });
  return wrapped;
}

/**
 * 跨 jiti 实例的共享槽：上游 loader 对每个 `-e` 扩展路径都新建一个 jiti 实例
 * （moduleCache: false，写法与 bridge.ts 的共享桥一致），_compat 是多份模块
 * 副本——fork 的 UI hub（ui 处理器表 / pendingUIResponses）与 bare ctx 是
 * runner 级共享，必须全进程唯一，否则 message-bridge 的 ui 处理器与
 * ask-tools 的 askUserQuestion 会落在不同的 hub 副本上互相看不到
 * （ext-b1 批次的 live 测试抓到过）。
 */
const SHARED_UI_HUB_GLOBAL_KEY = "__pi_agent_chat_compat_shared_ui_hub__";
const SHARED_BARE_FORK_CTX_GLOBAL_KEY = "__pi_agent_chat_compat_shared_bare_fork_ctx__";
const globalUiStore = globalThis as typeof globalThis & {
  [SHARED_UI_HUB_GLOBAL_KEY]?: CompatUIHub | null;
  [SHARED_BARE_FORK_CTX_GLOBAL_KEY]?: CompatExtensionContext | null;
};

let sharedUIHub: CompatUIHub | null = null;

/** 进程级单例：整个 CLI 进程一个 UI hub（跨 jiti 副本共享）。 */
export function getSharedUIHub(): CompatUIHub {
  const shared = sharedUIHub ?? globalUiStore[SHARED_UI_HUB_GLOBAL_KEY] ?? null;
  if (shared) {
    sharedUIHub = shared;
    return shared;
  }
  const created = new CompatUIHub();
  sharedUIHub = created;
  globalUiStore[SHARED_UI_HUB_GLOBAL_KEY] = created;
  return created;
}

let bareForkCtx: CompatExtensionContext | null = null;

/** 兜底 fork 形状 ctx（无真实 ctx 时的派发目标；respondUI/askUserQuestion 可用）。 */
export function getBareForkCtx(): CompatExtensionContext {
  const shared = bareForkCtx ?? globalUiStore[SHARED_BARE_FORK_CTX_GLOBAL_KEY] ?? null;
  if (shared) {
    bareForkCtx = shared;
    return shared;
  }
  // Object.create(null) 没有任何上游成员；forkCtx 只往上挂 respondUI 与 ui
  const created = forkCtx(null, Object.create(null) as ExtensionContext);
  bareForkCtx = created;
  globalUiStore[SHARED_BARE_FORK_CTX_GLOBAL_KEY] = created;
  return created;
}

/** 测试用：重置单例（连同桥重置一起用）。 */
export function resetSharedUIHubForTests(): void {
  sharedUIHub = null;
  bareForkCtx = null;
  globalUiStore[SHARED_UI_HUB_GLOBAL_KEY] = null;
  globalUiStore[SHARED_BARE_FORK_CTX_GLOBAL_KEY] = null;
}
