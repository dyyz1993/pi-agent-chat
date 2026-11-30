/**
 * 协议模块（protocol）：app 与上游 pi 包（@earendil-works/pi-*）之间唯一的类型接缝。
 *
 * 规则：
 *  - app 源码/测试不允许直接 import `@earendil-works/pi-ai` / `@earendil-works/pi-agent-core`
 *    / `@earendil-works/pi-coding-agent`，一律从这里转口；
 *  - 上游导出的类型形状与 app 需要一致（或为超集）时直接转口；
 *  - fork（@dyyz1993 scope 的 pi-* 0.78）独有、上游没有或形状漂移、而 app 仍按 fork 形状
 *    消费的类型，在下面由 app 自有声明，注释标明来源；
 *  - fork 独有的运行时类（AuthStorage 等）不在这里转口：app 已改用上游
 *    ModelRuntime + ModelRegistry 组合（见 agent-client-model-operations / model-proxy）。
 *
 * 运行时接缝（RuntimeClientAPI）见 ../runtime-client-api。
 */

// ── @earendil-works/pi-ai（上游 1.6.1）─────────────────────────────
// 与 fork 0.78 的漂移（只读方向均兼容，写方向见各消费点）：
//  - Message 多了 SystemMessage 成员（role:"system"）；上游后端会显式丢弃，
//    fork 后端不产生该成员；
//  - StopReason 多了 "pending" / "deferred"；
//  - ToolCall.arguments 收窄为 JsonObject；ToolResultMessage.details 收窄为
//    JsonValue（fork 是 any）；Usage/AssistantMessage 增加若干可选字段。
export type {
  Api,
  Model,
  Message,
  SystemMessage,
  UserMessage,
  AssistantMessage,
  ToolResultMessage,
  TextContent,
  ThinkingContent,
  ImageContent,
  ToolCall,
  Usage,
  StopReason,
  AssistantMessageEvent,
} from "@earendil-works/pi-ai";

// ── @earendil-works/pi-agent-core（上游 1.6.1）──────────────────────
// AgentEvent 是 core 层事件（agent_start/end、turn_*、message_*、
// tool_execution_*）。fork 独有的 `tool_execution_start.timestamp` /
// `tool_execution_end.timestamp` 在上游没有；上游 tool_execution_end 的
// durationMs 是可选。RPC 层其余事件见下面的 AppAgentEvent 合成。
export type { AgentEvent, AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";

/**
 * app 可见的 tool_execution_start/end 事件：fork 在这两个事件上带必填
 * timestamp（end 还有必填 durationMs）；上游没有/可选，但上游适配层
 * （upstream-backend/upstream-event-map）已按 fork 形状补齐 timestamp。
 * 因此 AppAgentEvent 里把上游这两个成员替换成 fork 可见形状。
 */
type UpstreamAgentEventWithoutToolExecTiming = Exclude<
  AgentEvent,
  { type: "tool_execution_start" } | { type: "tool_execution_end" }
>;
export type ToolExecutionStartEvent = Extract<AgentEvent, { type: "tool_execution_start" }> & {
  timestamp: number;
};
export type ToolExecutionEndEvent = Extract<AgentEvent, { type: "tool_execution_end" }> & {
  timestamp: number;
  durationMs: number;
};

// ── @earendil-works/pi-coding-agent（上游 1.6.1）────────────────────
// ModelRegistry：上游 1.6.1 的构造签名是 new ModelRegistry(runtime: ModelRuntime)，
// 与 fork 的 ModelRegistry.create(AuthStorage) 不同；refresh() 也从同步变为
// Promise。app 侧组合方式见 agent-client-model-operations.ts / model-proxy.ts。
export { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
export type { CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";
// 上游 CompactionResult 是 fork 的超集（多 estimatedTokensAfter?/usage?），直接转口。
export type { CompactionResult } from "@earendil-works/pi-coding-agent";
// 上游导出的 extension UI 子协议类型（RpcSessionState.pendingUIRequests 使用）。
export type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
// getAvailableModels 的元素类型：fork 与上游 1.6.1 同为这四个字段。
export type { ModelInfo } from "@earendil-works/pi-coding-agent";

// ── app 自有事件类型（来源：fork 0.78 RPC 事件流，形状与 app 现行事件契约一致）──
// fork 的 RPC 事件层在 core AgentEvent 之外还有大量事件；上游 1.6.1 没有这些，
// app 的事件处理仍然要处理它们，因此在这里由 app 声明并合成 AppAgentEvent。

/** fork channel_data 帧：extension channel 事件转发（fork extensions/channel-manager）。 */
export interface ChannelDataEvent {
  type: "channel_data";
  name: string;
  data: Record<string, unknown>;
}

export interface HookMeta {
  toolName: string;
  matcher: string;
  description?: string;
  command?: string;
  hookCommand?: string;
  eventName?: string;
  source?: string;
  reason: string;
  confirmText?: string;
  cancelText?: string;
}

export type PermissionMeta =
  | {
      type: "path_boundary" | "dangerous_bash" | "hook_approval";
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
      toolCallId?: string;
      metadata?: Record<string, unknown>;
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

export interface AskUserQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AskUserQuestion {
  id: string;
  question: string;
  header: string;
  options: AskUserQuestionOption[];
  multiSelect?: boolean;
}

export interface AskUserQuestionAnswer {
  selected: string[];
  text?: string;
}

/**
 * extension UI 请求事件（fork extension ui 子协议）。形状是 app 侧的扁平化
 * 契约（与 fork d.ts 的 discriminated union 不同，这里是 app 现行契约）。
 */
export interface ExtensionUIRequestEvent {
  type: "extension_ui_request";
  id: string;
  method:
    | "askUserQuestion"
    | "select"
    | "confirm"
    | "input"
    | "editor"
    | "notify"
    | "setStatus"
    | "setWidget"
    | "setTitle"
    | "set_editor_text";
  title?: string;
  message?: string;
  options?: string[];
  questions?: AskUserQuestion[];
  multiple?: boolean;
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  toolCallId?: string;
  confirmText?: string;
  cancelText?: string;
  hookMeta?: HookMeta;
  notifyType?: "info" | "warning" | "error";
  statusKey?: string;
  statusText?: string;
  widgetKey?: string;
  widgetLines?: string[];
  widgetPlacement?: "aboveEditor" | "belowEditor";
  text?: string;
  permissionMeta?: PermissionMeta;
}

export interface ExtensionUIResolvedEvent {
  type: "extension_ui_resolved";
  id: string;
  reason: "responded" | "timeout" | "aborted";
}

/** compaction_end 事件携带的压缩结果摘要（app 事件形状；完整结果见上游 CompactionResult）。 */
export interface CompactionEventResult {
  tokensAfter?: number;
  tokensBefore?: number;
}

/**
 * app 事件联合 = 上游 core AgentEvent + app 自有的 RPC 层事件。
 * app 内泛指"Agent 事件"的类型用这一个（fork 0.78 时代由
 * src/shared/modules/agent.ts 合成，现收口到这里）。
 */
export type AppAgentEvent =
  | UpstreamAgentEventWithoutToolExecTiming
  | ToolExecutionStartEvent
  | ToolExecutionEndEvent
  | { type: "compaction_start"; reason: string }
  | { type: "compaction_end"; reason: string; result: CompactionEventResult; aborted: boolean }
  | { type: "queue_update"; steering: string[]; followUp: string[] }
  // 上游 coding-agent 在一轮真正落定时经 RPC 发出（不在 pi-agent-core 的 AgentEvent 里）：
  // 自动重试 / 压缩 / 排队续跑都不会再发生。run-resume 扩展在这一刻才把"运行中"清掉。
  | { type: "agent_settled"; aborted: boolean }
  | ExtensionUIRequestEvent
  | ExtensionUIResolvedEvent
  | ChannelDataEvent
  | { type: "custom_entry"; customType: string; data: unknown; id: string; display?: boolean }
  | { type: "session_rename"; oldName: string | undefined; newName: string }
  | { type: "session_info_changed"; name: string }
  | {
      type: "auto_retry_start";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage: string;
    }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
  | { type: "auto_continue"; reason: string; iteration: number }
  | { type: "extension_llm_error"; error: string; source?: string }
  | {
      type: "mcp_connection_change";
      name: string;
      status: "connecting" | "connected" | "error" | "disconnected";
      error?: string;
      tools: Array<{ originalName: string; fullName: string; description: string }>;
    };

// ── app 自有 RPC 会话类型（来源：fork 0.78 modes/rpc/rpc-types.d.ts）────────
// 上游 1.6.1 的 RpcSessionState 没有 permissionMode / streamingMessage /
// pendingUIRequests；fork 后端（默认后端）返回它们，app 也消费 permissionMode，
// 因此这里保持 fork 形状。

/** fork 的 extension context 使用明细（上游的 ContextUsage 只有前三项）。 */
export interface ContextUsageBreakdownItem {
  id:
    | "system_base"
    | "tools"
    | "mcp_tools"
    | "context_files"
    | "skills"
    | "agents"
    | "tool_inputs"
    | "tool_outputs"
    | "conversation"
    | "thinking"
    | "memory"
    | "rules"
    | "lsp"
    | "provider_system"
    | "provider_messages"
    | "provider_tools"
    | "provider_options"
    | "unclassified";
  label: string;
  tokens: number;
  source: "core" | "extension";
  estimated: boolean;
  details?: Array<{
    label: string;
    tokens: number;
  }>;
  compaction?: {
    count: number;
    tokensBefore: number;
    summaryTokens: number;
    estimatedSavedTokens: number;
  };
}

/** fork 的最近一次 provider 请求负载摘要（无 prompt 正文）。 */
export interface ProviderRequestContextUsage {
  version: 1;
  provider: string;
  modelId: string;
  api?: string;
  timestamp: string;
  payloadChars: number;
  payloadTokens: number;
  topLevelKeys: string[];
  sections: Array<{
    id: "system" | "messages" | "tools" | "options";
    label: string;
    chars: number;
    tokens: number;
    count?: number;
  }>;
  toolDefinitions?: Array<{
    name: string;
    chars: number;
    tokens: number;
  }>;
  toolInteractions?: Array<{
    name: string;
    inputCount: number;
    inputChars: number;
    inputTokens: number;
    avgInputTokens: number;
    outputCount: number;
    outputChars: number;
    outputTokens: number;
    avgOutputTokens: number;
  }>;
}

/** getContextUsage() 的返回（fork 形状；上游后端只填前三项）。 */
export interface RpcContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  breakdown?: ContextUsageBreakdownItem[];
  providerRequest?: ProviderRequestContextUsage;
}

/** getSessionStats() 的返回（fork 形状；上游后端的 contextUsage 只有前三项）。 */
export interface SessionStats {
  sessionFile: string | undefined;
  sessionId: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
    breakdown?: ContextUsageBreakdownItem[];
    providerRequest?: ProviderRequestContextUsage;
  };
}

export interface RpcSessionState {
  model?: Model<Api>;
  thinkingLevel: ThinkingLevel;
  isStreaming: boolean;
  isCompacting: boolean;
  steeringMode: "all" | "one-at-a-time";
  followUpMode: "all" | "one-at-a-time";
  permissionMode: string;
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled: boolean;
  messageCount: number;
  pendingMessageCount: number;
  streamingMessage?: AgentMessage;
  pendingUIRequests?: RpcExtensionUIRequest[];
}

/** extension channel（fork channel-manager；上游没有 channel 系统）。 */
export interface Channel {
  name: string;
  /** @deprecated 请求-响应用 call()，服务端事件用 ServerChannel.emit()。 */
  send: (data: unknown) => void;
  /** @deprecated 类型化请求-响应用 call()。 */
  onReceive: (handler: (data: unknown) => void) => () => void;
  invoke: (data: unknown, timeoutMs?: number) => Promise<unknown>;
  call: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
}
