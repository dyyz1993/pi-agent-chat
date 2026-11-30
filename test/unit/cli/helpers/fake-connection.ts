/**
 * CLI 单测用的假连接：PiConnection 的最小形状（call / onAgentEvent / onStatus）。
 *
 * - call 按 method 查 responders；没登记的返回 { ok: true }
 * - emit(sessionId, event) 把 agent 事件推给订阅了该会话的处理器
 * - setStatus 触发 onStatus 监听器（模拟断线重连的状态变化）
 */

export interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
}

export type Responder<T = unknown> = (
  params: Record<string, unknown>,
  call: RecordedCall,
) => T | Promise<T>;

type AgentEventHandler = (event: unknown, payload: unknown) => void;
type StatusListener = (status: string, extra?: Record<string, unknown>) => void;

export class FakeConnection {
  calls: RecordedCall[] = [];
  responders = new Map<string, Responder>();
  statusListeners = new Set<StatusListener>();
  status = "connected";
  closed = false;
  /** 置为 Error：connect() 抛它（模拟连不上） */
  connectError: Error | null = null;
  private agentHandlers = new Map<string, Set<AgentEventHandler>>();

  /** PiConnection 形状：入口会先 connect()、最后 close() */
  async connect(): Promise<void> {
    if (this.connectError) throw this.connectError;
  }

  close(): void {
    this.closed = true;
  }

  respond<T>(method: string, responder: Responder<T>): this {
    this.responders.set(method, responder as Responder);
    return this;
  }

  /** 某个方法被调用的参数列表（按顺序）。 */
  paramsOf(method: string): Array<Record<string, unknown>> {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const call = { method, params };
    this.calls.push(call);
    const responder = this.responders.get(method);
    if (!responder) return { ok: true };
    return responder(params, call);
  }

  onAgentEvent(sessionId: string, handler: AgentEventHandler): () => void {
    const set = this.agentHandlers.get(sessionId) ?? new Set<AgentEventHandler>();
    set.add(handler);
    this.agentHandlers.set(sessionId, set);
    return () => {
      set.delete(handler);
    };
  }

  listenerCount(sessionId: string): number {
    return this.agentHandlers.get(sessionId)?.size ?? 0;
  }

  emit(sessionId: string, event: unknown): void {
    const payload = { sessionId, event };
    for (const handler of [...(this.agentHandlers.get(sessionId) ?? [])]) handler(event, payload);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  setStatus(status: string, extra?: Record<string, unknown>): void {
    this.status = status;
    for (const listener of [...this.statusListeners]) listener(status, extra);
  }
}

// ── 事件构造（形状以 events.mjs / pi-ai types 为准）──────────────────────

const text = (t: string) => ({ type: "text", text: t });

export function textDelta(contentIndex: number, delta: string, cumulative: string) {
  return {
    type: "message_update",
    message: { role: "assistant", content: [text(cumulative)], stopReason: undefined },
    assistantMessageEvent: { type: "text_delta", contentIndex, delta },
  };
}

export function messageEnd(textValue: string, stopReason = "stop", errorMessage?: string) {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: textValue ? [text(textValue)] : [],
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
    },
  };
}

export function toolStart(id: string, name: string, args: Record<string, unknown> = {}) {
  return { type: "tool_execution_start", toolCallId: id, toolName: name, args };
}

export function toolEnd(id: string, name: string, output = "", isError = false, durationMs = 5) {
  return {
    type: "tool_execution_end",
    toolCallId: id,
    toolName: name,
    result: { content: [text(output)] },
    isError,
    durationMs,
  };
}

/** 一轮"回答一段文字然后收尾"的标准事件序列。 */
export function textRun(
  sessionId: string,
  answer: string,
  stopReason = "stop",
): Array<[string, unknown]> {
  return [
    [sessionId, { type: "agent_start" }],
    [sessionId, textDelta(0, answer, answer)],
    [sessionId, messageEnd(answer, stopReason)],
    [sessionId, { type: "agent_end", messages: [] }],
    [sessionId, { type: "agent_settled", aborted: stopReason === "aborted" }],
  ];
}

/** 把事件序列排进微任务 / 宏任务，让订阅方先挂上（模拟 server 的异步推送）。 */
export function scheduleEvents(
  connection: FakeConnection,
  events: Array<[string, unknown]>,
  delayMs = 0,
): void {
  for (const [sessionId, event] of events) {
    setTimeout(() => connection.emit(sessionId, event), delayMs);
  }
}
