/**
 * 事件累积：把 server 推来的 agent.event 流拼成可读的东西。
 *
 * 纯函数、无 IO——这是整个 CLI 最该被单测钉死的部分。
 *
 * 事件形状（见 src/shared/agent/protocol/index.ts 的 AppAgentEvent）：
 *   agent_start / agent_end / agent_settled{aborted}
 *   message_start{message} / message_update{message(累积), assistantMessageEvent(增量)} / message_end{message}
 *   tool_execution_start{toolCallId, toolName, args} / tool_execution_update{…, partialResult} / tool_execution_end{…, result, isError, durationMs}
 *   extension_ui_request{id, method, …} / extension_ui_resolved{id, reason}（id 字段就叫 id；respondUI 的参数才叫 requestId）
 *   以及 compaction_* / auto_retry_* / queue_update / entry_appended / custom_entry / extension_error …
 */

/** 一轮运行从 agent_start 到 agent_settled 的累积结果。 */
export function createRunAccumulator() {
  return {
    started: false,
    ended: false,
    settled: false,
    aborted: false,
    /** 最终助手文本（按 message 拼接）。 */
    text: "",
    /** thinking 文本（默认不显示，留着给 --json）。 */
    thinking: "",
    /** 工具调用：id → { name, args, status, durationMs, isError, output }。 */
    tools: new Map(),
    toolOrder: [],
    /** stopReason：done | aborted | error | length … */
    stopReason: null,
    errorMessage: null,
    /** 期间收到的非主流事件（compaction / retry / queue …）。 */
    notes: [],
    /** 期间出现的 UI 请求 id（已由外部应答的会在这里留下记录）。 */
    uiRequests: [],
  };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

/**
 * 把一个 agent 事件喂进累积器。返回这次事件产生的"渲染动作"列表（纯数据，由 render.mjs 决定怎么打印）：
 *   {kind:"start"} {kind:"text_delta", delta} {kind:"thinking_delta", delta} {kind:"tool_start", id, name, args}
 *   {kind:"tool_end", id, name, isError, durationMs, output} {kind:"note", text} {kind:"settled", aborted}
 *   {kind:"ui_request", request} {kind:"ui_resolved", requestId}
 */
export function applyEvent(acc, event) {
  if (!event || typeof event.type !== "string") return [];
  const out = [];
  switch (event.type) {
    case "agent_start":
      acc.started = true;
      out.push({ kind: "start" });
      break;
    case "message_update": {
      const message = event.message;
      if (message?.role === "assistant") {
        // server 同时给累积 message 和 assistantMessageEvent（字段名是 delta，见 pi-ai types）。
        // 增量只用来"流式打印新增的那一段"；累积文本以 message_end 为准（下面会修正）。
        const delta = event.assistantMessageEvent;
        if (delta?.type === "text_delta" && typeof delta.delta === "string") {
          acc.text += delta.delta;
          out.push({ kind: "text_delta", delta: delta.delta });
        } else if (delta?.type === "thinking_delta" && typeof delta.delta === "string") {
          acc.thinking += delta.delta;
          out.push({ kind: "thinking_delta", delta: delta.delta });
        } else if (delta?.type === "toolcall_end") {
          out.push({ kind: "toolcall", toolCall: delta.toolCall });
        } else if (!delta && Array.isArray(message.content)) {
          // 没有增量信息（某些路径只给累积 message）：按差值回退
          const full = textOf(message.content);
          if (full.startsWith(acc.text) && full.length > acc.text.length) {
            const diff = full.slice(acc.text.length);
            acc.text += diff;
            out.push({ kind: "text_delta", delta: diff });
          }
        }
      }
      break;
    }
    case "message_end": {
      const message = event.message;
      if (message?.role === "assistant") {
        // 以 message_end 的完整内容为准（修正累积误差）
        const full = textOf(message.content);
        if (full !== acc.text) {
          const diff = full.startsWith(acc.text) ? full.slice(acc.text.length) : "";
          if (diff) out.push({ kind: "text_delta", delta: diff });
          acc.text = full;
        }
        if (message.stopReason && message.stopReason !== "toolUse")
          acc.stopReason = message.stopReason;
        if (message.errorMessage) acc.errorMessage = message.errorMessage;
      }
      break;
    }
    case "tool_execution_start": {
      const id = event.toolCallId;
      if (!acc.tools.has(id)) {
        acc.tools.set(id, {
          name: event.toolName,
          args: event.args,
          status: "running",
          isError: false,
          startedAt: Date.now(),
        });
        acc.toolOrder.push(id);
      }
      out.push({ kind: "tool_start", id, name: event.toolName, args: event.args });
      break;
    }
    case "tool_execution_update": {
      const tool = acc.tools.get(event.toolCallId);
      if (tool && event.partialResult?.output !== undefined)
        tool.partial = event.partialResult.output;
      break;
    }
    case "tool_execution_end": {
      const id = event.toolCallId;
      let tool = acc.tools.get(id);
      if (!tool) {
        tool = { name: event.toolName, args: undefined, status: "done", isError: false };
        acc.tools.set(id, tool);
        acc.toolOrder.push(id);
      }
      tool.status = "done";
      tool.isError = event.isError === true;
      // 上游的 durationMs 在"工具没真跑"（参数校验失败等）时缺省：用本地记的开始时间兜底
      tool.durationMs =
        event.durationMs ??
        (typeof tool.startedAt === "number" ? Date.now() - tool.startedAt : undefined);
      tool.output = summarizeToolOutput(event.result);
      out.push({
        kind: "tool_end",
        id,
        name: tool.name,
        isError: tool.isError,
        durationMs: tool.durationMs,
        output: tool.output,
      });
      break;
    }
    case "agent_end":
      acc.ended = true;
      if (event.messages) {
        // agent_end 带本轮全部消息：取最后一条助手的 stopReason / error
        const last = [...event.messages].reverse().find((m) => m.role === "assistant");
        if (last?.stopReason && last.stopReason !== "toolUse") acc.stopReason = last.stopReason;
        if (last?.errorMessage) acc.errorMessage = last.errorMessage;
      }
      break;
    case "agent_settled":
      acc.settled = true;
      acc.aborted = event.aborted === true;
      out.push({ kind: "settled", aborted: acc.aborted });
      break;
    case "extension_ui_request":
      // 事件里 id 字段就叫 id（respondUI 的参数才叫 requestId）；同一请求可能重发，按 id 去重
      if (!acc.uiRequests.includes(event.id)) acc.uiRequests.push(event.id);
      out.push({ kind: "ui_request", request: event });
      break;
    case "extension_ui_resolved":
      out.push({ kind: "ui_resolved", id: event.id, reason: event.reason });
      break;
    case "compaction_start":
      out.push({ kind: "note", text: `压缩中（${event.reason ?? "manual"}）…` });
      break;
    case "auto_retry_start":
      out.push({
        kind: "note",
        text: `模型请求失败，${Math.round((event.delayMs ?? 0) / 1000)}s 后重试（${event.attempt}/${event.maxAttempts}）${event.errorMessage ? `：${event.errorMessage}` : ""}`,
      });
      break;
    case "auto_retry_end":
      if (event.success) out.push({ kind: "note", text: "重试成功" });
      break;
    case "extension_error":
      acc.notes.push(`扩展错误：${event.error ?? ""}`.trim());
      out.push({ kind: "note", text: `扩展错误：${event.error ?? ""}` });
      break;
    default:
      break;
  }
  return out;
}

/** 工具输出的一行摘要（给状态行用，不打印整段）。 */
export function summarizeToolOutput(result) {
  if (result === undefined || result === null) return "";
  const text =
    typeof result === "string" ? result : textOf(result.content) || JSON.stringify(result);
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (!firstLine) return "";
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
}

/** 一轮结束后给人的"结果摘要"（--json 的最终对象也基于它）。 */
export function summarizeRun(acc, { includeThinking = false } = {}) {
  const tools = acc.toolOrder.map((id) => {
    const tool = acc.tools.get(id);
    return { id, name: tool.name, isError: tool.isError, durationMs: tool.durationMs ?? null };
  });
  const outcome = acc.aborted
    ? "aborted"
    : acc.stopReason === "error" || acc.errorMessage
      ? "error"
      : acc.stopReason === "length"
        ? "length"
        : acc.settled
          ? "done"
          : "unsettled";
  return {
    outcome,
    text: acc.text,
    ...(includeThinking ? { thinking: acc.thinking } : {}),
    stopReason: acc.stopReason,
    errorMessage: acc.errorMessage,
    tools,
    uiRequests: [...acc.uiRequests],
    notes: [...acc.notes],
  };
}
