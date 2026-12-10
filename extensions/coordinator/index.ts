import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createCompatApi, createTypedChannel } from "../_compat/index.ts";
import {
  COORDINATOR_CHANNEL_NAME,
  type CoordinatorChannelContract,
  type CoordinatorInProcessApi,
  type DelegateSendMode,
  type DelegateTaskOutcome,
  type DelegateTaskParams,
} from "./types.ts";
import { createCoordinatorHandler, TaskStore } from "./handler.ts";
import { createServerProxy } from "./server-proxy.ts";
import { createIsolatedWorktree } from "./worktree-isolation.ts";
import { registerPrimaryChannel } from "./shared-channel.ts";

/**
 * Parse a structured completion signal from a delegated session message.
 *
 * Structured format: a line starting with `__COMPLETION_SIGNAL__` followed by
 * a JSON payload: `__COMPLETION_SIGNAL__{"result":"..."}`
 *
 * Falls back to legacy text markers: `[completed]`, `[done]`, `task completed`.
 * Returns `{ result }` on match, or `null` if no completion signal detected.
 */
function parseCompletionSignal(message: string): { result?: string } | null {
  // Structured signal: __COMPLETION_SIGNAL__{"result":"..."}
  for (const line of message.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("__COMPLETION_SIGNAL__")) {
      try {
        const payload = JSON.parse(trimmed.slice("__COMPLETION_SIGNAL__".length));
        return { result: typeof payload.result === "string" ? payload.result : undefined };
      } catch {
        // Malformed JSON — treat as completion with no result
        return { result: undefined };
      }
    }
  }

  // Legacy text markers (backward compat)
  const lower = message.toLowerCase();
  if (
    lower.includes("[completed]") ||
    lower.includes("[done]") ||
    lower.includes("task completed")
  ) {
    return { result: message };
  }

  return null;
}

const DelegateParams = Type.Object({
  task: Type.String({ description: "Task description to delegate to the background session" }),
  title: Type.Optional(Type.String({ description: "Short title for this delegated task" })),
  agent: Type.Optional(
    Type.String({
      description: "Agent role/name to switch the delegated session to before sending the task",
    }),
  ),
  agentName: Type.Optional(
    Type.String({
      description: "Alias for agent. Prefer agent; accepted for compatibility with UI/API naming.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Model to switch the delegated session to before sending the task, in provider/modelId format",
    }),
  ),
  projectPath: Type.Optional(
    Type.String({
      description:
        "Project directory to run the delegated session in. Defaults to the current working directory.",
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      description:
        "Hard timeout in milliseconds for the async delegate. Defaults to 10 minutes; invalid or non-positive values use the default.",
    }),
  ),
  replyMode: Type.Optional(
    Type.Union([Type.Literal("interrupt"), Type.Literal("followUp"), Type.Literal("auto")], {
      description:
        "How delegate replies should be delivered to the parent session. interrupt = insert/steer into the parent immediately (default); followUp = queue until the parent finishes; auto = immediate when idle, follow-up when busy.",
    }),
  ),
  worktree: Type.Optional(
    Type.Object(
      {
        branch: Type.String({ description: "Branch name to create a git worktree for isolation" }),
        sourceBranch: Type.Optional(
          Type.String({ description: "Optional source branch to branch from" }),
        ),
      },
      {
        description:
          "If set, creates an isolated git worktree for this delegated session before starting it.",
      },
    ),
  ),
});

const DelegateSendParams = Type.Object({
  targetSessionId: Type.String({ description: "Session ID to send the message to" }),
  message: Type.String({ description: "Message content to send" }),
  mode: Type.Optional(
    Type.Union(
      [
        Type.Literal("steer"),
        Type.Literal("followUp"),
        Type.Literal("prompt"),
        Type.Literal("auto"),
      ],
      {
        description:
          "Override delivery for this message. Omit to use the replyMode chosen when the delegate was created. steer/followUp only queue the message (an idle target will not wake up); prompt steers a running target and starts a new turn on an idle one.",
      },
    ),
  ),
});

const DelegateStatusParams = Type.Object({
  sessionId: Type.String({ description: "Session ID to check status for" }),
});

const DelegateStopParams = Type.Object({
  sessionId: Type.String({ description: "Session ID to stop" }),
});

const DelegateForkParams = Type.Object({
  sessionId: Type.String({ description: "Source session ID to fork from" }),
  task: Type.String({ description: "Task description for the forked session" }),
  title: Type.Optional(Type.String({ description: "Short title for the forked task" })),
  agent: Type.Optional(
    Type.String({
      description: "Agent role/name to switch the forked session to before sending the task",
    }),
  ),
  agentName: Type.Optional(
    Type.String({
      description: "Alias for agent. Prefer agent; accepted for compatibility with UI/API naming.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Model to switch the forked session to before sending the task, in provider/modelId format",
    }),
  ),
  projectPath: Type.Optional(
    Type.String({
      description:
        "Project directory to run the forked session in. Defaults to the current working directory.",
    }),
  ),
});

export { createServerProxy } from "./server-proxy.ts";

export default function coordinatorExtension(pi: ExtensionAPI) {
  const api = createCompatApi(pi, undefined, "coordinator");
  const rawChannel = registerPrimaryChannel(COORDINATOR_CHANNEL_NAME);

  const { server: serverChannel, client } =
    createTypedChannel<CoordinatorChannelContract>(rawChannel);

  let currentSessionId = "";
  let store: TaskStore | null = null;

  api.on("session_start", (_event, ctx) => {
    currentSessionId = ctx.sessionManager.getSessionId();
    store = new TaskStore(ctx.sessionManager.getSessionDir());
  });

  const serverProxy = createServerProxy(client as never);

  createCoordinatorHandler(
    serverChannel,
    serverProxy,
    () => currentSessionId,
    () => store ?? new TaskStore("/tmp/coordinator-fallback"),
  );

  function getRequestedAgent(params: { agent?: string; agentName?: string }): string | undefined {
    return params.agent ?? params.agentName;
  }

  function delegateOutcomeText(outcome: Extract<DelegateTaskOutcome, { ok: true }>): string {
    return `Delegated task to session ${outcome.sessionId} (status: ${outcome.status}, cwd: ${outcome.projectPath}, agent: ${outcome.agent ?? "default"}, model: ${outcome.model ?? "default"}, replyMode: ${outcome.replyMode}). This is asynchronous: do not poll for completion; the delegated session is instructed to call session_delegate_send back to this parent session when it has progress or a final result.`;
  }

  /**
   * 派活。`session_delegate` 工具和进程内入口（`globalThis.__piAgentChat.delegateTask`）走的是这一段。
   * 进程内入口给别的扩展用：需求流水线的总控在代码里派活，不靠模型转抄参数
   * （实测小模型会改写任务、把智能体名字写成不存在的）。
   */
  async function dispatchTask(
    params: DelegateTaskParams,
    context: { sessionId: string; cwd: string },
  ): Promise<DelegateTaskOutcome> {
    try {
      let projectPath = params.projectPath || context.cwd;

      if (params.worktree) {
        projectPath = createIsolatedWorktree(
          projectPath,
          params.worktree.branch,
          params.worktree.sourceBranch,
        );
        api.appendEntry("coordinator_worktree_created", {
          branch: params.worktree.branch,
          worktreePath: projectPath,
        });
      }

      const requestedAgent = getRequestedAgent(params);
      const result = await serverProxy.delegate(
        params.task,
        projectPath,
        params.replyMode,
        requestedAgent,
        params.model,
        params.timeoutMs,
      );

      if (!result.sessionId) {
        console.debug("[coordinator] delegate failed: no sessionId returned");
        api.appendEntry("coordinator_delegate_failed", { task: params.task, projectPath });
        return { ok: false, error: "no sessionId returned", threw: false };
      }

      api.appendEntry("coordinator_delegate", {
        sessionId: result.sessionId,
        status: result.status,
        task: params.task,
        title: params.title,
        agent: requestedAgent,
        model: params.model,
        projectPath,
        replyMode: params.replyMode ?? "interrupt",
        timeoutMs: params.timeoutMs,
        dispatchedBy: context.sessionId,
      });
      return {
        ok: true,
        sessionId: result.sessionId,
        status: result.status,
        projectPath,
        agent: requestedAgent,
        model: params.model,
        replyMode: params.replyMode ?? "interrupt",
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), threw: true };
    }
  }

  /** 给某个会话发消息（和 `session_delegate_send` 工具同一条路），委派方是当前会话。 */
  async function sendToSession(
    targetSessionId: string,
    message: string,
    mode?: DelegateSendMode,
  ): Promise<{ delivered: boolean; targetStatus?: string }> {
    const sid = currentSessionId;
    const result = await serverProxy.delegate_send(sid, targetSessionId, message, mode);
    api.appendEntry(result.delivered ? "coordinator_send" : "coordinator_send_failed", {
      fromSessionId: sid,
      toSessionId: targetSessionId,
      ...(result.delivered ? { status: result.targetStatus } : {}),
    });
    return result;
  }

  // 每个 jiti 副本都会装一遍：幂等（只是把函数换成自己这份），别的扩展拿到的一定是同一份注册表里的。
  const globalApi = globalThis as typeof globalThis & { __piAgentChat?: Record<string, unknown> };
  globalApi.__piAgentChat = {
    ...(globalApi.__piAgentChat ?? {}),
    delegateTask: (params: DelegateTaskParams, context?: { sessionId?: string; cwd?: string }) =>
      dispatchTask(params, {
        sessionId: context?.sessionId ?? currentSessionId,
        cwd: context?.cwd ?? process.cwd(),
      }),
    sendToSession,
  } satisfies CoordinatorInProcessApi;

  api.on("context", (event, _ctx) => {
    if (!store) return;
    const prompt = store.buildPrompt();
    if (prompt) {
      event.messages.push({
        role: "user",
        content: [{ type: "text", text: prompt }],
        timestamp: Date.now(),
      });
    }
  });

  api.registerTool({
    name: "session_delegate",
    label: "Session Delegate",
    description: [
      "Asynchronously dispatch/delegate a task to a background pi session.",
      "Use this only when the user explicitly asks for an async delegation/dispatch/background task, or says not to wait for completion.",
      "Do NOT use this for ordinary 'subtask', 'subagent', 'child task', or Chinese '子任务/子代理' requests; use the public subagent tool for those so the parent waits for and records the result.",
      "Optionally specify a projectPath to run the session in a specific project directory.",
      "Choose replyMode at creation time: interrupt (default, delegate replies are inserted into this parent immediately), followUp (queue replies until this parent finishes), or auto (idle sends immediately, busy queues).",
      "Returns immediately with a sessionId; do not poll session_delegate_status just to wait for completion.",
      "After delegating, stop and wait for the delegated session to report back by calling session_delegate_send to this parent session.",
      "Use session_delegate_status only for explicit user-requested diagnostics, recovery, or troubleshooting.",
      "The delegate session is automatically restarted if inactive when receiving messages.",
    ].join(" "),
    parameters: DelegateParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const outcome = await dispatchTask(params, {
        sessionId: currentSessionId || ctx.sessionManager.getSessionId(),
        cwd: ctx.cwd,
      });
      if (outcome.ok) {
        return {
          content: [{ type: "text" as const, text: delegateOutcomeText(outcome) }],
          details: { ...outcome, dispatchedBy: currentSessionId },
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: outcome.threw
              ? `Error: ${outcome.error}`
              : `Failed to delegate task: ${outcome.error}`,
          },
        ],
        details: { error: outcome.error === "no sessionId" ? "no sessionId" : outcome.error },
        isError: outcome.threw,
      };
    },
  });

  api.registerTool({
    name: "session_delegate_send",
    label: "Session Delegate Send",
    description: [
      "Send a message to a delegated session by sessionId.",
      "If the target session is not active, the server will automatically restart it",
      "(same as clicking on the session in the UI) and deliver the message.",
      "Omit mode to use the replyMode chosen when the delegate was created; pass mode=steer to interrupt/insert immediately, or mode=followUp to queue.",
      "This tool only fails if the session file has been physically deleted from disk.",
    ].join(" "),
    parameters: DelegateSendParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const sid = currentSessionId || ctx.sessionManager.getSessionId();
        const result = await serverProxy.delegate_send(
          sid,
          params.targetSessionId,
          params.message,
          params.mode,
        );

        if (!result.delivered) {
          api.appendEntry("coordinator_send_failed", {
            fromSessionId: sid,
            toSessionId: params.targetSessionId,
          });
          return {
            content: [
              {
                type: "text" as const,
                text: `Could not deliver message to ${params.targetSessionId}: session not found (the session file may have been deleted from disk)`,
              },
            ],
            details: { delivered: false, targetSessionId: params.targetSessionId },
          };
        }

        api.appendEntry("coordinator_send", {
          fromSessionId: sid,
          toSessionId: params.targetSessionId,
          status: result.targetStatus,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Message delivered to ${params.targetSessionId} (status: ${result.targetStatus})`,
            },
          ],
          details: result,
        };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${errorMsg}` }],
          details: { error: errorMsg },
          isError: true,
        };
      }
    },
  });

  api.registerTool({
    name: "session_delegate_status",
    label: "Session Delegate Status",
    description:
      "Diagnostic-only status check for a delegated task session. Do not use this in a polling loop after session_delegate; asynchronous delegates are expected to call session_delegate_send back when they have progress or final results.",
    parameters: DelegateStatusParams,
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const remote = await serverProxy.delegate_status(params.sessionId);
      const task = store?.get(params.sessionId);
      if (task) {
        const status = remote.status === "completed" ? "DONE" : remote.status.toUpperCase();
        const detailLines = remote.detail
          ? [
              `Phase: ${remote.detail.phase}`,
              `Type: ${remote.detail.waitingType}`,
              ...(remote.detail.lastMessages?.length
                ? ["Recent:", ...remote.detail.lastMessages.map((line) => `- ${line}`)]
                : []),
            ]
          : [];
        return {
          content: [
            {
              type: "text" as const,
              text: [`Task "${task.title}" (${params.sessionId}): ${status}`, ...detailLines].join(
                "\n",
              ),
            },
          ],
          details: {
            task: { ...task, status: remote.status },
            status: remote.status,
            detail: remote.detail,
          },
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Session ${params.sessionId} status: ${remote.status}${remote.detail?.phase ? `\nPhase: ${remote.detail.phase}` : ""}`,
          },
        ],
        details: { task: null, status: remote.status, detail: remote.detail },
      };
    },
  });

  api.registerTool({
    name: "session_delegate_fork",
    label: "Session Delegate Fork",
    description: [
      "Fork an existing session and delegate a new task to the forked session.",
      "The forked session starts with a copy of the source session's conversation history.",
      "Optionally specify a projectPath to run the forked session in a specific project directory.",
      "The original session continues running unchanged.",
    ].join(" "),
    parameters: DelegateForkParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        const sid = currentSessionId || ctx.sessionManager.getSessionId();
        const projectPath = params.projectPath || ctx.cwd;
        const requestedAgent = getRequestedAgent(params);
        const result = await serverProxy.delegate_fork(
          params.sessionId,
          params.task,
          params.title,
          projectPath,
          requestedAgent,
          params.model,
        );
        api.appendEntry("coordinator_fork", {
          sessionId: result.sessionId,
          forkedFrom: params.sessionId,
          status: result.status,
          task: params.task,
          title: params.title,
          agent: requestedAgent,
          model: params.model,
          projectPath,
          dispatchedBy: sid,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Forked session ${params.sessionId} → ${result.sessionId} (status: ${result.status}, cwd: ${projectPath}, agent: ${requestedAgent ?? "default"}, model: ${params.model ?? "default"}). Task: ${params.task}`,
            },
          ],
          details: {
            ...result,
            forkedFrom: params.sessionId,
            dispatchedBy: sid,
            projectPath,
            agent: requestedAgent,
            model: params.model,
          },
        };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error: ${errorMsg}` }],
          details: { error: errorMsg },
          isError: true,
        };
      }
    },
  });

  api.registerTool({
    name: "session_delegate_stop",
    label: "Session Delegate Stop",
    description: "Stop a delegated task session.",
    parameters: DelegateStopParams,
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const ok = await serverProxy.delegate_stop(params.sessionId);
      api.appendEntry("coordinator_stop", { sessionId: params.sessionId, ok });
      return {
        content: [
          {
            type: "text" as const,
            text: ok
              ? `Session ${params.sessionId} stopped.`
              : `Session ${params.sessionId} not found or already stopped.`,
          },
        ],
        details: { ok },
      };
    },
  });

  api.registerTool({
    name: "session_delegate_remove",
    label: "Session Delegate Remove",
    description: [
      "Remove a delegated task from the task list.",
      "Stops the session if still running, then removes the task entry.",
      "Use this to clean up completed, stopped, or zombie tasks.",
    ].join(" "),
    parameters: DelegateStatusParams,
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const ok = await serverProxy.delegate_remove(params.sessionId);
      api.appendEntry("coordinator_remove", { sessionId: params.sessionId, ok });
      return {
        content: [
          {
            type: "text" as const,
            text: ok ? `Task ${params.sessionId} removed.` : `Task ${params.sessionId} not found.`,
          },
        ],
        details: { ok },
      };
    },
  });

  api.registerTool({
    name: "session_delegate_clear_stopped",
    label: "Session Delegate Clear Stopped",
    description: [
      "Remove all stopped and completed tasks from the task list.",
      "Use this to clean up accumulated zombie tasks.",
    ].join(" "),
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      const removed = await serverProxy.delegate_clear_stopped();
      api.appendEntry("coordinator_clear_stopped", { removed });
      return {
        content: [{ type: "text" as const, text: `Cleared ${removed} stopped/completed task(s).` }],
        details: { removed },
      };
    },
  });

  client.on("message_received", (d) => {
    // Skip messages from sessions that have been stopped
    const task = store?.get(d.fromSessionId);
    if (task?.status === "stopped") return;

    // Detect completion signals from delegated sessions
    if (store && task) {
      const completion = parseCompletionSignal(d.message);
      if (completion) {
        store.update(d.fromSessionId, {
          status: "completed",
          completedAt: Date.now(),
          result: completion.result ?? d.message,
        });
        api.appendEntry("coordinator_task_completed", {
          sessionId: d.fromSessionId,
          task: task.title,
          result: (completion.result ?? d.message).slice(0, 200),
        });
      } else if (task.status !== "completed") {
        store.update(d.fromSessionId, { status: "streaming" });
      }
    }

    try {
      api.sendUserMessage(`[Coordinator] Message from session ${d.fromSessionId}:\n${d.message}`, {
        deliverAs: "followUp",
      });
    } catch (err) {
      // Silently ignore stale-ctx errors: the extension runtime may have been
      // invalidated by a concurrent session replacement or reload. The new
      // runtime's handler will take over.
      if (err instanceof Error && err.message.includes("stale")) {
        return;
      }
      throw err;
    }
  });
}
