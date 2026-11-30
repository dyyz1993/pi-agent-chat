/**
 * 会话流程：把连接、事件累积、UI 请求应答串成"建会话 → 启动 → 发送 → 等收尾"的完整链路。
 *
 * 依赖的 RPC（声明见 src/shared/modules/*.ts）：
 *   session.create {projectPath} → {sessionId, sessionPath}
 *   agent.start {sessionId, projectPath, sessionPath} → {agentId, status}
 *   agent.send {sessionId, content} → {ok}
 *   agent.steer / agent.followUp {sessionId, content}
 *   agent.abort {sessionId} / agent.stop {sessionId}
 *   agent.getState {sessionId} → { isStreaming, pendingUIRequests?, model?, … } | null
 *   agent.respondUI {sessionId, requestId, response} → {ok}
 *   agent.getFullMessages {sessionId, sessionPath?, limit?} → {messages, …}
 *   project.scanSessions {projectPath} → {sessions: SessionMeta[], statuses}
 *
 * 等待"收尾"的信号是 agent_settled（上游文档：agent_end 之后，自动重试 / 压缩 / 排队续跑都不会再发生）。
 * server 没有事件重放：重连后要重拉 getFullMessages；未决的 UI 请求从 getState().pendingUIRequests 恢复。
 */

import { createRunAccumulator, applyEvent, summarizeRun } from "./events.mjs";
import { isInteractive } from "./ui-request.mjs";

export { isInteractive };

export class SessionError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message);
    this.name = "SessionError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

/** 对齐会话：先订阅事件再 start，避免漏掉最早的 agent_start。 */
export async function openSession(
  connection,
  { projectPath, sessionId, sessionPath, log = () => {} },
) {
  let id = sessionId;
  let path = sessionPath;
  if (!id) {
    const created = await connection.call("session.create", { projectPath });
    id = created.sessionId;
    path = created.sessionPath;
  }
  if (!path) {
    const metas = await listSessions(connection, projectPath);
    const meta = metas.find((s) => s.sessionId === id);
    if (!meta)
      throw new SessionError(`找不到会话 ${id}（项目 ${projectPath}）`, {
        code: "session_not_found",
      });
    path = meta.sessionPath;
  }
  await connection.call("agent.start", { sessionId: id, projectPath, sessionPath: path });
  log("session open", { sessionId: id });
  return { sessionId: id, sessionPath: path, projectPath };
}

/** 按 id 前缀在项目里找会话。 */
export async function listSessions(connection, projectPath) {
  const result = await connection.call("project.scanSessions", { projectPath });
  return Array.isArray(result?.sessions) ? result.sessions : [];
}

/** 按 id（完整或前缀）在项目里找会话；前缀匹配到多个时返回 null（不猜）。 */
export async function findSessionByIdPrefix(connection, projectPath, prefix) {
  const sessions = await listSessions(connection, projectPath);
  const exact = sessions.find((s) => s.sessionId === prefix);
  if (exact) return exact;
  const byPrefix = sessions.filter((s) => s.sessionId.startsWith(prefix));
  return byPrefix.length === 1 ? byPrefix[0] : null;
}

/**
 * 一次"发送并等待收尾"。返回 Promise<RunResult>。
 *
 * @param options.content   要发的文本；null = 不发送，只订阅并等收尾（续跑 / 接管一轮已在跑的运行）
 * @param options.onEvent   (agentEvent, payload) => void   每个事件都会回调（调用方负责渲染）
 * @param options.onAction (action) => void                 applyEvent 产生的渲染动作
 * @param options.answerUi async (request) => response      交互请求的应答器；不传 = 全部取消
 * @param options.deferUi  true = 不在这里应答也不取消：请求只经 onAction 冒出去，由别的通道
 *                        （MCP 的 status + respond_ui）回答；收尾时也不等它们
 * @param options.timeoutMs 等待收尾的上限；超时抛 SessionError(code=timeout)，**不**中止会话
 * @param options.signal    AbortSignal：中止等待（不发 abort；要停用 stopRun）
 *
 * 断线：server 没有事件重放，断线期间可能漏掉 agent_settled。重连后问一次 getState：
 *   不在跑 → 按收尾处理（notes 里记一笔）；未决的 UI 请求重新拿出来应答（deferUi 时不拿）。
 *   重连失败 → 抛 SessionError(code=disconnected)。
 */
export async function sendAndWait(
  connection,
  {
    sessionId,
    content,
    deliverAs = "send",
    onEvent,
    onAction,
    answerUi,
    deferUi = false,
    timeoutMs = 10 * 60_000,
    signal,
    log = () => {},
  },
) {
  const acc = createRunAccumulator();
  let unsubscribe = null;
  let unwatch = null;
  /** 收尾只结算一次（settled 事件 / 超时 / 中断 / 重连后发现不在跑 / 重连失败） */
  let done = false;
  let settledResolve;
  const settled = new Promise((resolve) => {
    settledResolve = resolve;
  });
  const settle = (why) => {
    if (done) return;
    done = true;
    settledResolve(why);
  };
  const answered = new Set();
  /** 在飞的 UI 应答（request.id → Promise）：重复事件按 id 去重，收尾前要等它们把 respondUI 发完 */
  const inflightUi = new Map();

  const handleActions = (actions) => {
    for (const action of actions) {
      onAction?.(action);
      if (!deferUi && action.kind === "ui_request" && isInteractive(action.request)) {
        queueAnswer(action.request);
      }
    }
  };

  /** 一个交互请求最多应答一次（事件重发 / 重连后 getState 重新拿到都按 id 去重） */
  const queueAnswer = (request) => {
    if (answered.has(request.id) || inflightUi.has(request.id)) return;
    const pending = answerAndSend(request);
    inflightUi.set(request.id, pending);
    void pending.finally(() => {
      inflightUi.delete(request.id);
      answered.add(request.id);
    });
  };

  unsubscribe = connection.onAgentEvent(sessionId, (event, payload) => {
    if (signal?.aborted || done) return;
    const actions = applyEvent(acc, event);
    onEvent?.(event, payload);
    handleActions(actions);
    if (actions.some((a) => a.kind === "settled")) settle();
  });
  unwatch = watchConnection(connection, sessionId, {
    onReconnected: async () => {
      if (done) return;
      // 断线期间漏掉的未决请求：重新拿出来问（deferUi 时只冒出去，由别的通道回答）
      try {
        for (const request of await fetchPendingUiRequests(connection, sessionId)) {
          if (done) return;
          if (!acc.uiRequests.includes(request.id)) acc.uiRequests.push(request.id);
          handleActions([{ kind: "ui_request", request }]);
        }
      } catch {
        /* 拿不到就算了 */
      }
      if (done || (await isStillStreaming(connection, sessionId, acc))) return;
      acc.notes.push("断线期间可能漏了部分事件");
      // settled 事件漏了，但运行确实结束：按收尾算（否则 outcome 是 unsettled）
      acc.settled = true;
      settle("reconnected_idle");
    },
    onFailed: () => settle("disconnected"),
    log,
  });

  async function answerAndSend(request) {
    let response;
    try {
      response = answerUi ? await answerUi(request) : { cancelled: true };
    } catch (error) {
      log("ui answer failed:", error?.message ?? String(error));
      response = { cancelled: true };
    }
    try {
      await connection.call("agent.respondUI", { sessionId, requestId: request.id, response });
    } catch (error) {
      log("respondUI failed:", error?.message ?? String(error));
    }
  }

  const cleanup = () => {
    unsubscribe?.();
    unwatch?.();
  };

  // 先订阅再发送：send 的响应回来时 agent_start 可能已经发出
  if (content != null) {
    const method =
      deliverAs === "steer"
        ? "agent.steer"
        : deliverAs === "followUp"
          ? "agent.followUp"
          : "agent.send";
    try {
      await connection.call(method, { sessionId, content });
    } catch (error) {
      cleanup();
      throw new SessionError(`发送失败：${error?.message ?? String(error)}`, {
        code: "send_failed",
        cause: error,
      });
    }
  }

  const timer = setTimeout(() => {
    if (done) return;
    cleanup();
    settle("timeout");
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  signal?.addEventListener(
    "abort",
    () => {
      if (done) return;
      clearTimeout(timer);
      cleanup();
      settle("aborted");
    },
    { once: true },
  );

  const why = await settled;
  clearTimeout(timer);
  cleanup();
  // 收尾时可能还有 UI 应答在飞（用户刚回答、respondUI 还没到 server）：真等它发完
  if (why !== "timeout" && why !== "disconnected") await Promise.all([...inflightUi.values()]);
  if (why === "timeout") {
    throw new SessionError("等待收尾超时（会话仍在运行，可用 /status 查看）", { code: "timeout" });
  }
  if (why === "disconnected") {
    throw new SessionError("与 app server 断开且重连失败（会话可能仍在运行）", {
      code: "disconnected",
    });
  }
  return { ...summarizeRun(acc), abortedWait: why === "aborted" };
}

/**
 * 重连 / 重连失败的统一处理。onReconnected 在重连成功后调用；onFailed 在重试耗尽后调用。
 * 返回取消函数。
 */
function watchConnection(connection, sessionId, { onReconnected, onFailed, log = () => {} }) {
  if (typeof connection.onStatus !== "function") return () => {};
  return connection.onStatus((status) => {
    if (status === "reconnected") {
      Promise.resolve()
        .then(onReconnected)
        .catch((error) => log("reconnect recovery failed:", error?.message ?? String(error)));
    } else if (status === "failed") {
      onFailed();
    }
  });
}

/**
 * 重连后判断这一轮是否还在跑。刚重连时运行可能还没开始（acc.started 为 false），
 * 给它 1.5s 再看一次，避免把"尚未开始"误判成"已经结束"。
 */
async function isStillStreaming(connection, sessionId, acc) {
  const state = await connection.call("agent.getState", { sessionId });
  if (state?.isStreaming) return true;
  if (acc.started) return false;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const again = await connection.call("agent.getState", { sessionId });
  return Boolean(again?.isStreaming);
}

/** 拉历史消息（重连 / 打开旧会话时用）。 */
export async function fetchHistory(connection, { sessionId, sessionPath, limit }) {
  const result = await connection.call("agent.getFullMessages", {
    sessionId,
    ...(sessionPath ? { sessionPath } : {}),
    ...(limit ? { limit } : {}),
  });
  return Array.isArray(result?.messages) ? result.messages : [];
}

/** 恢复未决的 UI 请求（重连 / 刚打开会话时）。返回需要应答的请求列表。 */
export async function fetchPendingUiRequests(connection, sessionId) {
  const state = await connection.call("agent.getState", { sessionId });
  return Array.isArray(state?.pendingUIRequests)
    ? state.pendingUIRequests.filter(isInteractive)
    : [];
}

/**
 * 停止当前运行（abort = 立刻停；再等 settled）。
 * abort 之后先问一次状态：已经不在跑（或 agent 进程根本没起）就直接返回，不等永远不会来的 settled。
 */
export async function stopRun(connection, sessionId, { waitMs = 15_000 } = {}) {
  try {
    await connection.call("agent.abort", { sessionId });
  } catch (error) {
    // 已经 idle 时 abort 可能报错，不算失败
    void error;
  }
  try {
    const state = await connection.call("agent.getState", { sessionId });
    if (!state || state.isStreaming === false) return { aborted: true, alreadyIdle: true };
  } catch {
    /* 拿不到状态就照常等 settled */
  }
  return waitForSettled(connection, sessionId, waitMs);
}

/** 只等收尾，不发送。断线重连后发现不在跑 → 按收尾处理；重连失败 → reject(code=disconnected)。 */
export function waitForSettled(connection, sessionId, timeoutMs = 10 * 60_000) {
  return new Promise((resolve, reject) => {
    let unsubscribe = null;
    let unwatch = null;
    const finish = (fn) => {
      clearTimeout(timer);
      unsubscribe?.();
      unwatch?.();
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new SessionError("等待收尾超时", { code: "timeout" }))),
      timeoutMs,
    );
    if (typeof timer.unref === "function") timer.unref();
    unsubscribe = connection.onAgentEvent(sessionId, (event) => {
      if (event?.type === "agent_settled")
        finish(() => resolve({ aborted: event.aborted === true }));
    });
    unwatch = watchConnection(connection, sessionId, {
      onReconnected: async () => {
        const state = await connection.call("agent.getState", { sessionId });
        if (!state?.isStreaming) finish(() => resolve({ aborted: false, recovered: true }));
      },
      onFailed: () =>
        finish(() =>
          reject(new SessionError("与 app server 断开且重连失败", { code: "disconnected" })),
        ),
    });
  });
}

/** 等到事件流里出现指定类型（用于 REPL 里"等 agent_start 再接受输入"之类的场景）。 */
export function waitForAgentEvent(connection, sessionId, type, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    let unsubscribe = null;
    const timer = setTimeout(() => {
      unsubscribe?.();
      reject(new SessionError(`等不到事件 ${type}`, { code: "timeout" }));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    unsubscribe = connection.onAgentEvent(sessionId, (event) => {
      if (event?.type === type) {
        clearTimeout(timer);
        unsubscribe?.();
        resolve(event);
      }
    });
  });
}
