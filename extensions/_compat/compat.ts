/**
 * fork 私有 ExtensionAPI 成员的兼容层 —— createCompatApi(pi, ctx, extensionName)。
 *
 * 返回对象 = 上游 1.6.1 ExtensionAPI 全部成员（原样转发）+ fork 私有成员：
 *  - registerChannel / createTypedChannel：桥接 channel（见 ./bridge、./channel）；
 *  - cwdDataDir / projectDataDir / sessionDataDir / globalDataDir：fork ctx 的
 *    懒 getter 语义（fork runner.ts createContext 的 guarded getters），每次访问
 *    都从"当前 ctx"重算；当前 ctx 由包装过的 on() 在每次事件分发时刷新；
 *  - callLLM / callLLMSafe：无工具路径用 ctx.modelRegistry.streamSimple（上游
 *    文档 docs/extensions.md "Streaming model calls" 的受支持方式）；带 tools
 *    的路径上游 1.6.1 没有受支持的进程内临时 agent 循环构造方式（官方 subagent
 *    示例是另起一个 pi 进程），显式抛 "not supported yet"，不硬凑；
 *  - on(event, handler)：fork 事件名映射到上游事件；无等价物的事件注册为
 *    no-op 并只告警一次（对照表见 README.md）。
 *
 * 上游 ctx 语义差异（照实说明）：上游 ExtensionContext 是每次事件分发传入的
 * 参数，没有 fork 的 runtime.assertActive() / ctx 过期概念；本兼容层把
 * "最后一次事件分发看到的 ctx" 当作当前 ctx，callLLM 与 callLLMSafe 行为一致
 * （callLLMSafe 保留名字以兼容 fork 扩展源码，二者都不做过期检查）。
 *
 * 类型说明：CompatApi = ExtensionAPI & ForkExtras（交叉类型，不是 Proxy）。
 * 装配处有一处窄断言（见 assemble 的注释）：唯一原因是包装过的 on 无法在
 * 不重写上游 41 个字面量重载的前提下满足 ExtensionAPI["on"]；运行时行为是
 * 纯透传 + ctx 刷新，其余成员全部结构化满足。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  Api,
  AssistantMessage,
  Context as LlmContext,
  ImageContent,
  Message,
  Model,
  TextContent,
  TextContent as TextBlock,
  Usage,
} from "@earendil-works/pi-ai";

import { getSharedBridge, type RawChannel } from "./bridge";
import { createTypedChannel, type ChannelContract, type TypedChannel } from "./channel";
import type { FileSnapshotManager } from "./file-store/file-snapshot-manager";
import type { FileSystemCapability } from "./file-store/filesystem-capability";
import {
  createLocalFileSystemCapability,
  getSessionFileSnapshotManager,
} from "./file-store/index";
import {
  getCwdDataDir,
  getGlobalDataDir,
  getProjectDataDir,
  getSessionDataDir,
  resolveProjectIdentity,
} from "./storage";
import {
  forkCtx,
  getBareForkCtx,
  getSharedUIHub,
  type CompatExtensionContext,
  type UIEventHandler,
} from "./ui";

// ── callLLM（fork extensions/types.ts 的 CallLLMOptions 形状）──────────

/** fork CallLLMContentBlock：纯文本或内联图片块。 */
export type CallLLMContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface CallLLMOptions {
  systemPrompt?: string;
  /** content 可以是纯字符串或文本/图片块混排（视觉输入需要模型支持图片）。 */
  messages: Array<{ role: "user" | "assistant"; content: string | CallLLMContentBlock[] }>;
  tools?: string[];
  maxTurns?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

// ── fork 事件名 → 上游 1.6.1 事件名 ─────────────────────────────────
// fork 扩展里实际用到的 pi.on(...) 事件名（grep 全部 23 个扩展所得）与上游
// ExtensionAPI 的 41 个事件对账后的映射。无等价物的注册为 no-op + 只告警一次，
// 完整对照表与差异说明见 README.md。

/** fork 事件名 → 上游事件名（同名的直接透传；上游 1.6.1 原生有 session_tree）。 */
const FORK_TO_UPSTREAM_EVENTS: Readonly<Record<string, string>> = {
  after_provider_response: "after_provider_response",
  agent_end: "agent_end",
  agent_start: "agent_start",
  before_agent_start: "before_agent_start",
  context: "context",
  input: "input",
  message_end: "message_end",
  message_start: "message_start",
  resources_discover: "resources_discover",
  session_before_compact: "session_before_compact",
  session_compact: "session_compact",
  session_shutdown: "session_shutdown",
  session_start: "session_start",
  session_tree: "session_tree",
  tool_call: "tool_call",
  tool_execution_end: "tool_execution_end",
  tool_execution_start: "tool_execution_start",
  tool_result: "tool_result",
  turn_end: "turn_end",
  turn_start: "turn_start",
};

/** fork 有、上游 1.6.1 没有等价物的事件（注册为 no-op，只告警一次）。
 *  fork 的 `ui` 事件由兼容层 UI hub 承接（见 ./ui），不再是 no-op。 */
const FORK_ONLY_EVENTS: ReadonlySet<string> = new Set([
  "entries_invalidated", // fork 删除/分段摘要后的上下文失效通知
  "permission_request", // fork 权限运行时的请求回调
]);

// ── fork 私有成员的类型面 ────────────────────────────────────────────

/** fork pi.background：任务句柄（fork extensions/types.ts 的 BackgroundTask）。 */
export interface BackgroundTask<T> {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly promise: Promise<T>;
  /** fork 接口声明是 `cancel(): () => void`，loader 实现返回 void；按实现声明。 */
  cancel(): void;
}

export interface ForkExtras {
  /** fork pi.registerChannel：桥上注册原始 channel（同名替换处理器并重发 hello）。 */
  registerChannel(name: string): RawChannel;
  /** fork createTypedChannel：包一层 Server/Client 类型化通道。 */
  createTypedChannel<T extends ChannelContract>(raw: RawChannel): TypedChannel<T>;
  /** fork ctx 的懒 getter 语义：每次访问都从当前 ctx 重算。 */
  readonly cwdDataDir: string;
  readonly projectDataDir: string;
  readonly sessionDataDir: string;
  readonly globalDataDir: string;
  /** fork ctx.fileSnapshotManager：按（session id + cwd）缓存，驱动点对照见 ./file-store/registry。 */
  readonly fileSnapshotManager: FileSnapshotManager;
  /** fork ctx.fs：上游没有 workspace provider，恒为本地实现（fork 的缺省分支语义）。 */
  readonly fs: FileSystemCapability;
  /** fork pi.callLLM：无工具单轮调用返回文本；带 tools 未支持（显式抛错）。 */
  callLLM(options: CallLLMOptions): Promise<string>;
  /** fork pi.callLLMSafe：上游没有 ctx 过期概念，行为与 callLLM 一致（名字保留）。 */
  callLLMSafe(options: CallLLMOptions): Promise<string>;
  /**
   * fork pi.background：起一个带 abort signal 的后台任务，返回可取消句柄。
   * fork 语义（src/core/extensions/loader.ts）：每次调用新建 AbortController，
   * 立即以 controller.signal 执行 fn；cancel() 调 controller.abort()。实现无
   * 模块级状态，天然对"jiti 复制多份"安全。上游没有 runtime 级任务登记
   * （fork 也只是 fire-and-forget），行为一致。
   */
  background<T>(fn: (signal: AbortSignal) => Promise<T>): BackgroundTask<T>;
  /**
   * fork pi.set/getToolOperationsProvider：fork 里由 sandbox/remote 运行时注入
   * 的工具操作提供方（bash-ext 用它的 bash 分支）。上游没有这个机制，运行时
   * 无人注入 —— getToolOperationsProvider 恒为 undefined（bash-ext 走本地
   * spawn 分支）；提供 setter 让测试可以注入假 provider 覆盖 provider 分支。
   * 存储挂 globalThis（fork 是 runtime 级、全进程唯一；jiti 会复制本模块）。
   */
  setToolOperationsProvider(provider: unknown): void;
  getToolOperationsProvider(): unknown;
  /**
   * fork 事件名兼容入口：上游事件名走透传（处理器拿到的 ctx 是 forkCtx 包装的
   * fork 形状，respondUI / ctx.ui.askUserQuestion 可直接用——类型面与运行时
   * 一致，迁移的 fork 处理器零改动、零断言）；fork-only 事件名（见
   * FORK_ONLY_EVENTS）注册为 no-op 并只告警一次。`ui` 事件由兼容层 UI hub
   * 承接（fork 形状 UIEvent/UIEventResult，见 ./ui）。
   */
  on(event: "ui", handler: UIEventHandler): () => void;
  on(event: string, handler: (event: never, ctx: CompatExtensionContext) => unknown): () => void;
}

export type CompatApi = ExtensionAPI & ForkExtras;

// ── callLLM 辅助（fork agent-session.ts 的私有函数等价实现）────────────

function callLlmContentToBlocks(
  content: CallLLMOptions["messages"][number]["content"],
): (TextBlock | ImageContent)[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((block) =>
    block.type === "text"
      ? { type: "text" as const, text: block.text }
      : { type: "image" as const, data: block.data, mimeType: block.mimeType },
  );
}

function textFromAssistantMessage(message: AssistantMessage): string {
  return message.content
    .filter((content): content is TextContent => content.type === "text")
    .map((content) => content.text)
    .join("\n");
}

const EMPTY_CALL_LLM_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** fork toCallLlmMessages：assistant 消息是纯文本（图片块丢弃）。 */
function toCallLlmMessages(messages: CallLLMOptions["messages"], model: Model<Api>): Message[] {
  return messages.map((message) => {
    const content = callLlmContentToBlocks(message.content);
    if (message.role === "user") {
      return {
        role: "user",
        content,
        timestamp: Date.now(),
      };
    }
    return {
      role: "assistant",
      // Assistant messages in this API are text-only; image blocks (if any) are dropped.
      content: content.filter((block): block is TextContent => block.type === "text"),
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: EMPTY_CALL_LLM_USAGE,
      stopReason: "stop",
      timestamp: Date.now(),
    };
  });
}

// ── createCompatApi ─────────────────────────────────────────────────

/**
 * warn-once 集合（跨 jiti 副本共享）：上游 loader 对每个 `-e` 扩展建独立
 * jiti 实例（moduleCache: false），本模块会被复制成多份——fork 语义是每个
 * 事件名全进程只告警一次，模块级 Set 在副本间不共享，放 globalThis 共享槽
 * （写法与 bridge.ts / ui.ts 的共享单例一致）。
 */
const SHARED_WARN_ONCE_GLOBAL_KEY = "__pi_agent_chat_compat_shared_warn_once__";
const globalWarnStore = globalThis as typeof globalThis & {
  [SHARED_WARN_ONCE_GLOBAL_KEY]?: Set<string> | null;
};
let setSharedWarnedForkEvents: Set<string> | null = null;

/** ctx.fs 的本地实现单例（无状态，跨扩展共享）。 */
let localWorkspaceFs: FileSystemCapability | null = null;

function getSharedWarnedForkEvents(): Set<string> {
  const shared = setSharedWarnedForkEvents ?? globalWarnStore[SHARED_WARN_ONCE_GLOBAL_KEY] ?? null;
  if (shared) {
    setSharedWarnedForkEvents = shared;
    return shared;
  }
  const created = new Set<string>();
  setSharedWarnedForkEvents = created;
  globalWarnStore[SHARED_WARN_ONCE_GLOBAL_KEY] = created;
  return created;
}

/** 测试用：清空 warn-once 记录。 */
export function resetCompatWarnStateForTests(): void {
  setSharedWarnedForkEvents = null;
  globalWarnStore[SHARED_WARN_ONCE_GLOBAL_KEY] = null;
}

// ── fork 的 runtime 级 tool operations provider（全进程唯一）──────────
// fork：sandbox/remote 运行时经 pi.setToolOperationsProvider 注入，bash-ext 等
// 用 pi.getToolOperationsProvider()?.bash 路由命令执行。上游没有注入方，恒为
// undefined；槽挂 globalThis 与 bridge/ui 同一写法（jiti 复制安全）。

const TOOL_OPS_GLOBAL_KEY = "__pi_agent_chat_compat_tool_operations_provider__";
const globalToolOpsStore = globalThis as typeof globalThis & {
  [TOOL_OPS_GLOBAL_KEY]?: { provider: unknown } | null;
};
let toolOpsHolder: { provider: unknown } | null = null;

function getSharedToolOpsHolder(): { provider: unknown } {
  const shared = toolOpsHolder ?? globalToolOpsStore[TOOL_OPS_GLOBAL_KEY] ?? null;
  if (shared) {
    toolOpsHolder = shared;
    return shared;
  }
  const created: { provider: unknown } = { provider: undefined };
  toolOpsHolder = created;
  globalToolOpsStore[TOOL_OPS_GLOBAL_KEY] = created;
  return created;
}

/** 测试用：清空 provider 槽（testing 工具包 cleanup 调用）。 */
export function resetCompatToolOperationsProviderForTests(): void {
  toolOpsHolder = null;
  globalToolOpsStore[TOOL_OPS_GLOBAL_KEY] = null;
}

/** 测试用：注入 fork 语义的 tool operations provider（bash-ext provider 分支覆盖）。 */
export function setToolOperationsProviderForTests(provider: unknown): void {
  getSharedToolOpsHolder().provider = provider;
}

/** 测试用：读取当前 provider 槽（断言 remote-ssh 的 set/clear 等接线）。 */
export function getToolOperationsProviderForTests(): unknown {
  return getSharedToolOpsHolder().provider;
}

export function createCompatApi(
  pi: ExtensionAPI,
  ctx?: ExtensionContext,
  extensionName = "unknown",
): CompatApi {
  const state: { currentCtx: ExtensionContext | null } = { currentCtx: ctx ?? null };
  // 模块级 warn-once：上游在 switch_session / reload 时会重新执行扩展工厂，
  // 每个 api 实例各告警一次会刷屏（实测 capture 场景 4 次）。
  const warnedForkEvents = getSharedWarnedForkEvents();

  function noteContext(seen: ExtensionContext | undefined): void {
    if (seen) state.currentCtx = seen;
  }

  function requireContext(): ExtensionContext {
    if (!state.currentCtx) {
      throw new Error(
        "pi-agent-chat compat: no extension context seen yet; data-dir getters and " +
          "callLLM need an event-handler ctx (they refresh on every pi.on dispatch)",
      );
    }
    return state.currentCtx;
  }

  // UI hub（./ui）的 ctx 来源：最后一次事件分发看到的 ctx（forkCtx 包装成 fork
  // 形状再给 ui 处理器——fork 每次 emit ui 事件都带 ctx）；尚无 ctx 时用兜底。
  getSharedUIHub().setContextProvider(() =>
    state.currentCtx ? forkCtx(null, state.currentCtx) : getBareForkCtx(),
  );

  async function callLLMImpl(options: CallLLMOptions): Promise<string> {
    const current = requireContext();
    const model = current.model;
    if (!model) {
      throw new Error("No model selected");
    }
    if (options.signal?.aborted) {
      throw new Error("Aborted");
    }
    if (options.tools && options.tools.length > 0) {
      // 上游 1.6.1 没有受支持的进程内临时 agent 循环构造方式（官方 subagent
      // 示例是另起 pi 进程）；不硬凑，显式暴露缺口。
      throw new Error(
        "pi-agent-chat compat: callLLM with tools is not supported yet on the upstream " +
          "backend (upstream 1.6.1 exposes no supported in-process temp agent loop for " +
          "extensions); call without tools or run a subagent pi process",
      );
    }
    const context: LlmContext = {
      systemPrompt: options.systemPrompt ?? "",
      messages: toCallLlmMessages(options.messages, model),
    };
    const thinkingLevel = current.thinkingLevel ?? "off";
    const stream = current.modelRegistry.streamSimple(model, context, {
      maxTokens: options.maxTokens,
      signal: options.signal,
      reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
    });
    return stream.result().then(textFromAssistantMessage);
  }

  const impl: ForkExtras = {
    registerChannel(name: string): RawChannel {
      return getSharedBridge().registerChannel(name);
    },
    createTypedChannel<T extends ChannelContract>(raw: RawChannel): TypedChannel<T> {
      return createTypedChannel<T>(raw);
    },
    get cwdDataDir(): string {
      return getCwdDataDir(requireContext().cwd, extensionName);
    },
    get projectDataDir(): string {
      return getProjectDataDir(resolveProjectIdentity(requireContext().cwd), extensionName);
    },
    get sessionDataDir(): string {
      const current = requireContext();
      return getSessionDataDir(
        current.sessionManager.getSessionDir(),
        current.sessionManager.getSessionId(),
        extensionName,
      );
    },
    get globalDataDir(): string {
      return getGlobalDataDir(extensionName);
    },
    get fileSnapshotManager(): FileSnapshotManager {
      return getSessionFileSnapshotManager(requireContext());
    },
    get fs(): FileSystemCapability {
      // fork runner.ts:1110 ctx.fs = toolOperationsProvider?.fs ?? local；上游没有
      // workspace provider，恒走缺省分支。单例：文件能力无状态，避免每次访问重建。
      return localWorkspaceFs ?? (localWorkspaceFs = createLocalFileSystemCapability());
    },
    callLLM(options: CallLLMOptions): Promise<string> {
      return callLLMImpl(options);
    },
    callLLMSafe(options: CallLLMOptions): Promise<string> {
      return callLLMImpl(options);
    },
    background<T>(fn: (signal: AbortSignal) => Promise<T>): BackgroundTask<T> {
      // fork loader.ts 的实现：无 runtime 登记，fire-and-forget；每次调用独立
      // AbortController（无模块级状态 → jiti 复制多份安全）。
      const controller = new AbortController();
      const id = `bg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const promise = fn(controller.signal);
      return {
        id,
        signal: controller.signal,
        promise,
        cancel: () => controller.abort(),
      };
    },
    setToolOperationsProvider(provider: unknown): void {
      getSharedToolOpsHolder().provider = provider;
    },
    getToolOperationsProvider(): unknown {
      return getSharedToolOpsHolder().provider;
    },
    on(event: string, handler: (event: never, ctx: never) => unknown): () => void {
      if (event === "ui") {
        // fork 的 ui 事件由兼容层 UI hub 承接（fork 形状 UIEvent/UIEventResult，
        // 见 ./ui）。impl 入参的 ctx 收窄为 never 只为同时满足 ForkExtras.on 的
        // 两个重载；运行时形状由调用方类型保证。
        return getSharedUIHub().onUI(handler as UIEventHandler);
      }
      if (FORK_ONLY_EVENTS.has(event)) {
        if (!warnedForkEvents.has(event)) {
          warnedForkEvents.add(event);
          console.error(
            `[pi-agent-chat-compat] fork event "${event}" has no upstream equivalent; ` +
              "registered as a no-op (warn once)",
          );
        }
        return () => {};
      }
      const upstream = FORK_TO_UPSTREAM_EVENTS[event];
      if (!upstream) {
        // 未知事件名：与上游一致按普通名字注册（上游 on 只认识 41 个字面量，
        // 走到这里说明是未知 fork 事件），no-op + 只告警一次。
        if (!warnedForkEvents.has(event)) {
          warnedForkEvents.add(event);
          console.error(
            `[pi-agent-chat-compat] unknown event "${event}" is not part of the fork event ` +
              "mapping; registered as a no-op (warn once)",
          );
        }
        return () => {};
      }
      const upstreamHandler = (upstreamEvent: never, seen: ExtensionContext): unknown => {
        noteContext(seen);
        // fork ctx 形状包装：处理器拿到的 ctx 带 respondUI / ctx.ui.askUserQuestion，
        // 迁移的 fork 处理器零改动；上游 ctx 成员经原型链完整保留。
        // 处理器返回值（tool_call 的 block、tool_result 的 content 替换等）必须
        // 透传给上游 runner——fork 处理器靠返回值拦截事件；先前版本在这里丢掉了
        // 返回值，file-time-guard 的 block 路径迁移时暴露（2026-11-28 ext-b1 修复）。
        // 上游 runner.emit 还会 await 处理器返回的 promise（file-store 的 turn_end
        // 快照提交驱动依赖这一点），session_before_* 的 cancel/override 结果也依赖它。
        const dispatch = handler as (e: never, c: CompatExtensionContext) => unknown;
        return dispatch(upstreamEvent, forkCtx(null, seen));
      };
      // 上游 on() 按事件名字面量重载（41 个）；映射表保证 upstream 是合法上游
      // 事件名、upstreamHandler 运行时形状就是该事件的 handler。bind 保持
      // this，整型收窄为单一入口签名。
      const subscribe = pi.on.bind(pi) as (
        event: string,
        handler: (event: never, ctx: ExtensionContext) => unknown,
      ) => () => void;
      return subscribe(upstream, upstreamHandler);
    },
  };

  // 装配：Object.create(pi) 让上游全部成员经原型链可用（不展开、方法 this
  // 保持正确）；再挂 impl 的自有属性。必须用属性描述符复制而不是对象展开——
  // 展开（{...impl}）会立刻求值数据目录的懒 getter（fork 语义是每次访问重算）。
  // 唯一需要断言的原因是包装过的 on 的类型面无法满足上游 41 个字面量重载
  // （运行时是纯透传 + ctx 刷新）；其余成员与 ForkExtras 结构完全一致，
  // `extras satisfies ForkExtras` 在下方静态核对。
  const extras: ForkExtras = impl;
  void extras;
  const api = Object.create(pi) as CompatApi;
  Object.defineProperties(api, Object.getOwnPropertyDescriptors(impl));
  return api;
}
