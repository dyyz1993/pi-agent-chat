/**
 * 上游事件帧 → app（fork AgentEvent 形状）归一化：数据表 + 纯转换。
 *
 * 与 fork 事件流的实测对照：test/fixtures/pi-contract/
 * diff-fork-bare-vs-upstream-161.md（同一 mock 场景对两个 runtime 回放）。
 *
 * 两边结构差异与处理（逐条）：
 *  - message_update：上游 0.84 起只发增量（{usage, assistantMessageEvent}，
 *    无 cumulative `message`）；fork 发 {message, assistantMessageEvent} 且
 *    前端只读 `event.message` —— 这里维护累积 AssistantMessage，每帧快照发出；
 *  - message_start/end：上游带 role:"system" 的 prompt/tool 声明消息（fork
 *    从不发，前端不认识）—— 显式丢弃并计数；user/toolResult/assistant 原样
 *    （assistant 的 message_end 用上游权威 message 覆盖累积态）；
 *  - tool_execution_start/end：上游没有 timestamp（fork 有）—— 补 Date.now()；
 *  - tool_execution_update：上游新增，app 端 event-handler/throttle 已按
 *    fork 事件名处理，透传；
 *  - agent_settled / bash_execution_update / extension_error / entry_appended /
 *    compaction_* / auto_retry_* / thinking_level_changed：上游新增或 fork 也
 *    有但 app 不认识 —— agent-event-routing 对未知类型是安全透传（前端
 *    switch 落 default 忽略），透传并在 unknownTypes 记账；
 *  - ready / custom_entry：上游没有（fork 特有）—— 不会出现在输入里；
 *    app 不依赖 ready（就绪探测在 client 里用 get_state）。
 */

import type { AppAgentEvent } from "../protocol";
import type { UpstreamEvent } from "./upstream-types";

interface TextContentLike {
  type: "text";
  text: string;
}

interface ThinkingContentLike {
  type: "thinking";
  thinking: string;
}

interface ToolCallLike {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

type AssistantContentItem = TextContentLike | ThinkingContentLike | ToolCallLike;

interface AssistantMessageLike {
  role: "assistant";
  content: AssistantContentItem[];
  api: string;
  provider: string;
  model: string;
  usage: Record<string, unknown>;
  stopReason: string | null;
  timestamp: number;
  [key: string]: unknown;
}

function cloneContent(content: AssistantContentItem[]): AssistantContentItem[] {
  return content.map((item) => {
    if (item.type === "toolCall") {
      return { ...item, arguments: { ...item.arguments } };
    }
    return { ...item };
  });
}

function asAgentEvent(event: unknown): AppAgentEvent {
  // AppAgentEvent 是精确联合类型；映射产物在字段层面对齐（message/content/usage/
  // stopReason，tool_execution_* 带 timestamp），在 emit 边界统一收窄。
  return event as AppAgentEvent;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 显式丢弃清单（映射表的数据部分）：上游 system 消息事件，app 无消费者。 */
const DROP_BY_TYPE_AND_ROLE = new Set(["message_start:system", "message_end:system"]);

/** 无条件透传的上游事件类型（与 fork 同形或 app 可安全忽略）。 */
const PASSTHROUGH_EVENT_TYPES = new Set([
  "agent_start",
  "turn_start",
  "turn_end",
  "agent_end",
  "agent_settled",
  "queue_update",
  "session_info_changed",
  "bash_execution_update",
  "tool_execution_update",
  "compaction_start",
  "compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "thinking_level_changed",
  "extension_error",
  "entry_appended",
]);

export interface UpstreamEventMapper {
  (event: UpstreamEvent): void;
  /** 被丢弃的事件标签（type:role），供日志/测试断言。 */
  takeDroppedEvents(): string[];
  /** 透传的未知事件类型集合，供日志/测试断言。 */
  takeUnknownEventTypes(): string[];
}

/**
 * 创建事件映射器。同一实例按时间顺序喂入一个 CLI 子进程的全部事件帧；
 * 内部为"进行中的 assistant 消息"维护累积状态（上游 wire 只给增量）。
 */
export function createUpstreamEventMapper(emit: (event: AppAgentEvent) => void): UpstreamEventMapper {
  let current: AssistantMessageLike | null = null;
  // contentIndex → 尚未 parse 成功的 toolcall arguments 增量原文
  const rawArgsByIndex = new Map<number, string>();
  const dropped: string[] = [];
  const unknownTypes = new Set<string>();

  const ensureCurrent = (): AssistantMessageLike => {
    current ??= {
      role: "assistant",
      content: [],
      api: "",
      provider: "",
      model: "",
      usage: {},
      stopReason: null,
      timestamp: Date.now(),
    };
    return current;
  };

  const applyUsage = (assistant: AssistantMessageLike, usage: unknown): void => {
    if (isRecord(usage)) assistant.usage = { ...usage };
  };

  const blockAt = (assistant: AssistantMessageLike, index: number): AssistantContentItem | null => {
    return assistant.content[index] ?? null;
  };

  const handleMessageStart = (event: UpstreamEvent): void => {
    const message = event.message;
    const role = isRecord(message) ? String(message.role ?? "") : "";
    const key = `message_start:${role}`;
    if (DROP_BY_TYPE_AND_ROLE.has(key)) {
      dropped.push(key);
      return;
    }
    if (role === "assistant" && isRecord(message)) {
      const assistant = message as unknown as AssistantMessageLike;
      current = {
        ...assistant,
        content: Array.isArray(assistant.content) ? cloneContent(assistant.content) : [],
      };
      emit(
        asAgentEvent({
          type: "message_start",
          message: { ...current, content: cloneContent(current.content) },
        }),
      );
      return;
    }
    // user / toolResult：fork 同形，透传
    emit(asAgentEvent(event));
  };

  const handleMessageEnd = (event: UpstreamEvent): void => {
    const message = event.message;
    const role = isRecord(message) ? String(message.role ?? "") : "";
    const key = `message_end:${role}`;
    if (DROP_BY_TYPE_AND_ROLE.has(key)) {
      dropped.push(key);
      return;
    }
    if (role === "assistant" && isRecord(message)) {
      const assistant = message as unknown as AssistantMessageLike;
      // 上游 message_end.message 是权威最终值（覆盖增量累积，含 toolCall 参数）
      current = {
        ...assistant,
        content: Array.isArray(assistant.content) ? cloneContent(assistant.content) : [],
      };
      rawArgsByIndex.clear();
      emit(
        asAgentEvent({
          type: "message_end",
          message: { ...current, content: cloneContent(current.content) },
        }),
      );
      current = null;
      return;
    }
    // user / toolResult：fork 同形，透传
    emit(asAgentEvent(event));
  };

  const handleMessageUpdate = (event: UpstreamEvent): void => {
    const assistant = ensureCurrent();
    applyUsage(assistant, event.usage);
    const ame = event.assistantMessageEvent;
    if (!isRecord(ame)) return;
    const kind = String(ame.type ?? "");
    const { partial: _partial, ...ameRest } = ame; // 上游 wire 本无 partial，防御性剥离
    const contentIndex =
      typeof ame.contentIndex === "number" ? ame.contentIndex : assistant.content.length - 1;

    if (kind === "text_start") {
      if (!blockAt(assistant, contentIndex))
        assistant.content[contentIndex] = { type: "text", text: "" };
    } else if (kind === "text_delta") {
      const block = blockAt(assistant, contentIndex);
      const delta = typeof ame.delta === "string" ? ame.delta : "";
      if (block && block.type === "text") block.text += delta;
      else assistant.content[contentIndex] = { type: "text", text: delta };
    } else if (kind === "text_end") {
      const content = typeof ame.content === "string" ? ame.content : "";
      const block = blockAt(assistant, contentIndex);
      if (block && block.type === "text") block.text = content;
      else assistant.content[contentIndex] = { type: "text", text: content };
    } else if (kind === "thinking_start") {
      if (!blockAt(assistant, contentIndex))
        assistant.content[contentIndex] = { type: "thinking", thinking: "" };
    } else if (kind === "thinking_delta") {
      const block = blockAt(assistant, contentIndex);
      const delta = typeof ame.delta === "string" ? ame.delta : "";
      if (block && block.type === "thinking") block.thinking += delta;
      else assistant.content[contentIndex] = { type: "thinking", thinking: delta };
    } else if (kind === "thinking_end") {
      const content = typeof ame.content === "string" ? ame.content : "";
      const block = blockAt(assistant, contentIndex);
      if (block && block.type === "thinking") block.thinking = content;
      else assistant.content[contentIndex] = { type: "thinking", thinking: content };
    } else if (kind === "toolcall_start") {
      // 上游给 {contentIndex, id, toolName}；fork 的 partial 被剥离，这里合成
      // 空 toolCall 块给前端实时工具卡锚点，参数由后续 delta/end 补齐。
      rawArgsByIndex.set(contentIndex, "");
      assistant.content[contentIndex] = {
        type: "toolCall",
        id: typeof ame.id === "string" ? ame.id : "",
        name: typeof ame.toolName === "string" ? ame.toolName : "",
        arguments: {},
      };
    } else if (kind === "toolcall_delta") {
      const block = blockAt(assistant, contentIndex);
      const delta = typeof ame.delta === "string" ? ame.delta : "";
      const raw = (rawArgsByIndex.get(contentIndex) ?? "") + delta;
      rawArgsByIndex.set(contentIndex, raw);
      if (block && block.type === "toolCall") {
        try {
          block.arguments = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // 增量还没拼成合法 JSON：保留上次可 parse 的值
        }
      }
    } else if (kind === "toolcall_end") {
      const toolCall = ame.toolCall;
      if (isRecord(toolCall) && blockAt(assistant, contentIndex)?.type === "toolCall") {
        assistant.content[contentIndex] = {
          type: "toolCall",
          id: String(toolCall.id ?? ""),
          name: String(toolCall.name ?? ""),
          arguments: isRecord(toolCall.arguments) ? { ...toolCall.arguments } : {},
        };
      }
      rawArgsByIndex.delete(contentIndex);
    }
    // start/done/error 等provider级事件：正常循环里不会出现在 message_update
    // 中（上游文档），落透传分支也无害。

    if (!current) return;
    emit(
      asAgentEvent({
        type: "message_update",
        message: { ...current, content: cloneContent(current.content) },
        assistantMessageEvent: ameRest,
      }),
    );
  };

  const mapper = ((event: UpstreamEvent): void => {
    const type = typeof event?.type === "string" ? event.type : "";
    switch (type) {
      case "message_start":
        handleMessageStart(event);
        break;
      case "message_end":
        handleMessageEnd(event);
        break;
      case "message_update":
        handleMessageUpdate(event);
        break;
      case "tool_execution_start":
      case "tool_execution_end":
        // fork 同形但带 timestamp；上游没有 —— 补齐对齐 fork 事件形状
        emit(asAgentEvent({ ...event, timestamp: Date.now() }));
        break;
      default:
        if (PASSTHROUGH_EVENT_TYPES.has(type)) {
          emit(asAgentEvent(event));
        } else if (type) {
          // 未知类型：agent-event-routing 对未知事件是安全透传（前端忽略），
          // 记账便于诊断，不静默丢。
          unknownTypes.add(type);
          emit(asAgentEvent(event));
        }
        break;
    }
  }) as UpstreamEventMapper;

  mapper.takeDroppedEvents = () => dropped;
  mapper.takeUnknownEventTypes = () => [...unknownTypes];
  return mapper;
}
