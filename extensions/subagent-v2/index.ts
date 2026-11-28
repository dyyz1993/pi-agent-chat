import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type TUnsafe, Type } from "typebox";
import { createCompatApi, createTypedChannel } from "../_compat/index.ts";
import {
  type AgentScope,
  discoverAgents,
  getExtensionRuntimeResourcePolicy,
} from "./agent-discovery.ts";

import { type SubagentChannelContract } from "./subagent-shared/index.ts";
import { createIsolatedWorktree } from "../coordinator/worktree-isolation.ts";
import { COORDINATOR_CHANNEL_NAME, type CoordinatorChannelContract } from "../coordinator/types.ts";
import { attachChannel, registerPrimaryChannel } from "../coordinator/shared-channel.ts";

/**
 * fork `@dyyz1993/pi-ai` 的 StringEnum（packages/ai/src/utils/typebox-helpers.ts
 * 搬运；发出的 JSON schema 相同）：上游 pi-ai 没有同名导出，作为扩展私有 helper
 * 随迁。`enum` 用展开后的可变数组满足 typebox 的 TSchema 类型（同 todo-ext 的
 * stringEnumSchema 写法），不做类型断言。
 */
function StringEnum<T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: [...values],
    ...(options?.description && { description: options.description }),
    ...(options?.default && { default: options.default }),
  });
}

interface SubagentDetails {
  agentScope: AgentScope;
  projectAgentsDir: string | null;
  requestedAgentName?: string;
  resolvedAgentName?: string;
  usedDefaultAgent?: boolean;
  result: {
    sessionId: string;
    status: string;
    exitCode: number;
    finalText: string;
    error?: string;
  } | null;
}

const DEFAULT_SUBAGENT_TIMEOUT_SECONDS = 1800;

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
  description:
    'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
  default: "user",
});

type AgentCandidate = { name: string };

export function resolveSubagentAgentName(
  requested: string | undefined,
  agents: AgentCandidate[],
): { requestedAgentName?: string; resolvedAgentName: string | null; usedDefaultAgent: boolean } {
  const requestedAgentName = requested?.trim() || undefined;
  const normalized = requestedAgentName?.toLowerCase();
  const shouldUseDefault = !requestedAgentName || normalized === "default" || normalized === "auto";
  if (!shouldUseDefault) {
    return { requestedAgentName, resolvedAgentName: requestedAgentName, usedDefaultAgent: false };
  }

  const preferred =
    agents.find((agent) => agent.name === "worker") ??
    agents.find((agent) => agent.name === "build") ??
    agents[0] ??
    null;

  return {
    requestedAgentName,
    resolvedAgentName: preferred?.name ?? null,
    usedDefaultAgent: true,
  };
}

const SubagentParams = Type.Object({
  agent: Type.Optional(
    Type.String({
      description: [
        "Name of the agent to invoke.",
        "If omitted, auto, or default, the runtime resolves to worker, then build, then the first available agent.",
        "Use interactive-worker when the subtask may need to ask the user with ask-user-question.",
        'Do not pass the literal string "default" unless you intentionally want automatic resolution.',
      ].join(" "),
    }),
  ),
  agentName: Type.Optional(
    Type.String({
      description: "Alias for agent. Prefer agent; accepted for compatibility with UI/API naming.",
    }),
  ),
  task: Type.String({ description: "Task instruction to delegate to the agent" }),
  description: Type.Optional(
    Type.String({
      description:
        "Short (3-5 word) summary of the task, shown in UI. If omitted, derived from the task parameter.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Model override for the subagent (e.g. 'claude-sonnet-4-20250514'). Takes precedence over the agent definition's model. If omitted, inherits from the agent definition or parent.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({ description: "Run in background mode. Default: false.", default: false }),
  ),
  timeout: Type.Optional(
    Type.Number({
      description: "Timeout in seconds. Default: 1800 (30 minutes).",
      default: DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
    }),
  ),
  cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
  agentScope: Type.Optional(AgentScopeSchema),
  confirmProjectAgents: Type.Optional(
    Type.Boolean({
      description: "Prompt before running project-local agents. Default: true.",
      default: true,
    }),
  ),
  maxDepth: Type.Optional(
    Type.Number({ description: "Max recursion depth for subagent chain. Default: 5.", default: 5 }),
  ),
  variables: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description:
        "Variables to pass to the subagent. Use $variable_name in task to reference them.",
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
          "If set, creates an isolated git worktree for this subagent before starting it.",
      },
    ),
  ),
});

const SubagentResumeParams = Type.Object({
  sessionId: Type.Optional(Type.String({ description: "Session ID from previous run" })),
  sessionPath: Type.Optional(Type.String({ description: "Path to the saved session file" })),
  instruction: Type.Optional(
    Type.String({ description: "Additional instruction for the resumed agent" }),
  ),
  background: Type.Optional(
    Type.Boolean({ description: "Run in background mode. Default: false.", default: false }),
  ),
  timeout: Type.Optional(
    Type.Number({
      description: "Timeout in seconds. Default: 1800 (30 minutes).",
      default: DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
    }),
  ),
});

export function resolveSessionPath(sessionId: string, sessionsBase?: string): string | null {
  const base = sessionsBase ?? join(homedir(), ".pi", "agent", "sessions");
  if (!existsSync(base)) return null;

  function scanDir(dir: string): string | null {
    try {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const stat = statSync(full);
        if (stat.isDirectory()) {
          const candidate = join(full, `${sessionId}.jsonl`);
          if (existsSync(candidate)) return candidate;
          const nested = scanDir(full);
          if (nested) return nested;
        } else if (entry === `${sessionId}.jsonl`) {
          return full;
        }
      }
    } catch {
      // ignore permission errors etc
    }
    return null;
  }

  return scanDir(base);
}

export default function (pi: ExtensionAPI) {
  const api = createCompatApi(pi, undefined, "subagent-v2");
  const runtimePolicy = getExtensionRuntimeResourcePolicy();
  const canLoadConfiguredAgents =
    runtimePolicy.canLoadUserAgents || runtimePolicy.canLoadProjectAgents;
  const rawChannel = registerPrimaryChannel("subagent");
  // fork 同样注册了类型化 server 但从不注册任何 handler（subagent channel 只有
  // 事件契约）；保留包装以维持注册副作用与帧分发行为一致（宿主误调方法时
  // server-channel 打 "no handler" 日志，fork 一致）。
  void createTypedChannel<SubagentChannelContract>(rawChannel);

  // Use the same coordinator channel as session_delegate. This keeps ordinary
  // subtask routing aligned with the delegate tool and avoids stale secondary
  // coordinator channels after runtime rebind/reload.
  const coordinatorRaw = attachChannel(COORDINATOR_CHANNEL_NAME);
  const coordinatorClient = createTypedChannel<CoordinatorChannelContract>(coordinatorRaw).client;

  api.registerTool({
    name: "subagent",
    label: "Subagent",
    description: !canLoadConfiguredAgents
      ? [
          "Run an ordinary subtask/child task in a builtin subagent with isolated context and wait for its result.",
          "Prefer this tool when the user says 'subtask', 'subagent', 'child task', or Chinese '子任务/子代理'.",
          "Do not use session_delegate for those ordinary subtask requests unless the user explicitly asks for async dispatch/delegation/background execution.",
          "SSH tool-proxy mode (quick SSH sandbox) does not expose local user or project agent files.",
          "The task is dispatched through the coordinator channel to Process Manager.",
        ].join(" ")
      : [
          "Run an ordinary subtask/child task in a specialized subagent with isolated context and wait for its result.",
          "Prefer this tool when the user says 'subtask', 'subagent', 'child task', or Chinese '子任务/子代理'.",
          "Do not use session_delegate for those ordinary subtask requests unless the user explicitly asks for async dispatch/delegation/background execution.",
          "Agents are discovered from ~/.pi/agent/agents/ (user) and .pi/agents/ (project).",
          'Use agentScope to control discovery: "user" (default), "project", or "both".',
          "The task is dispatched through the coordinator channel to Process Manager.",
        ].join(" "),
    parameters: SubagentParams,

    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const startedAt = Date.now();
      const agentScope: AgentScope = params.agentScope ?? "user";
      const discovery = discoverAgents(ctx.cwd, agentScope);
      const agents = discovery.agents;
      const timeoutMs = (params.timeout ?? DEFAULT_SUBAGENT_TIMEOUT_SECONDS) * 1000;

      // ── Recursion depth check ──
      const maxDepth = params.maxDepth ?? 5;
      const currentDepth = parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0;
      if (currentDepth >= maxDepth) {
        return {
          content: [
            {
              type: "text",
              text: `Max subagent recursion depth (${maxDepth}) reached. Current depth: ${currentDepth}. Refusing to delegate deeper.`,
            },
          ],
          details: { agentScope, projectAgentsDir: discovery.projectAgentsDir, result: null },
          isError: true,
        };
      }

      // ── Variable template injection ──
      let resolvedTask = params.task;
      if (params.variables) {
        // Sort keys longest-first to prevent shorter keys from matching
        // inside longer ones (e.g. $foo inside $foobar).
        const entries = Object.entries(params.variables).sort(([a], [b]) => b.length - a.length);
        for (const [key, value] of entries) {
          resolvedTask = resolvedTask.replaceAll(`$${key}`, value);
        }
      }

      const details: SubagentDetails = {
        agentScope,
        projectAgentsDir: discovery.projectAgentsDir,
        result: null,
      };
      const requestedAgent = params.agent ?? params.agentName;
      const agentResolution = resolveSubagentAgentName(requestedAgent, agents);
      if (agentResolution.requestedAgentName)
        details.requestedAgentName = agentResolution.requestedAgentName;
      if (agentResolution.resolvedAgentName)
        details.resolvedAgentName = agentResolution.resolvedAgentName;
      details.usedDefaultAgent = agentResolution.usedDefaultAgent;
      const resolvedAgentName = agentResolution.resolvedAgentName;
      if (!resolvedAgentName) {
        return {
          content: [
            {
              type: "text",
              text: "No subagent is available. Add an agent under ~/.pi/agent/agents/ or .pi/agents/.",
            },
          ],
          details,
          isError: true,
        };
      }
      const agent = agents.find((a) => a.name === resolvedAgentName);

      if (
        (agentScope === "project" || agentScope === "both") &&
        (params.confirmProjectAgents ?? true) &&
        ctx.hasUI
      ) {
        if (agent?.source === "project") {
          const dir = discovery.projectAgentsDir ?? "(unknown)";
          const ok = await ctx.ui.confirm(
            "Run project-local agent?",
            `Agent: ${agent.name}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
            { timeout: 30_000 },
          );
          if (!ok)
            return {
              content: [{ type: "text", text: "Canceled: project-local agent not approved." }],
              details,
            };
        }
      }

      if (!agent) {
        const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
        const requested = agentResolution.requestedAgentName ?? resolvedAgentName;
        return {
          content: [
            {
              type: "text",
              text: `Unknown agent: "${requested}". Available agents: ${available}.`,
            },
          ],
          details,
        };
      }

      const title = params.description ?? `${resolvedAgentName}: ${params.task.slice(0, 40)}`;

      // Subscribe to delegate_progress events during the sync call
      const unsubProgress = coordinatorClient.on("delegate_progress", (progressData) => {
        if (progressData.toolCallId !== toolCallId) return;
        api.appendEntry("subagent_progress", {
          toolCallId,
          sessionId: progressData.sessionId,
          eventType: progressData.eventType,
          data: progressData.data,
        });
      });

      let resolvedProjectPath = params.cwd ?? ctx.cwd;
      if (params.worktree) {
        resolvedProjectPath = createIsolatedWorktree(
          resolvedProjectPath,
          params.worktree.branch,
          params.worktree.sourceBranch,
        );
      }

      try {
        const result = await coordinatorClient.call(
          "session_delegate_sync",
          {
            task: resolvedTask,
            title,
            agent: resolvedAgentName,
            model: params.model,
            timeoutMs,
            projectPath: resolvedProjectPath,
            depth: currentDepth + 1,
            variables: params.variables,
            toolCallId,
          },
          timeoutMs + 30_000,
        );

        api.appendEntry("subagent", {
          toolCallId,
          sessionId: result.sessionId,
          sessionPath: "",
          description: params.description ?? resolvedAgentName,
          instruction: params.task,
          startedAt,
          completedAt: Date.now(),
          exitCode: result.exitCode,
          finalText: result.finalText,
        });

        if (result.exitCode !== 0) {
          return {
            content: [
              {
                type: "text",
                text: `Agent ${result.status}: ${result.error || result.finalText}`,
              },
            ],
            details: { ...details, result },
            isError: true,
          };
        }

        return {
          content: [{ type: "text", text: result.finalText }],
          details: { ...details, result },
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Agent failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          details,
          isError: true,
        };
      } finally {
        unsubProgress();
      }
    },

    renderCall(args, theme, _context) {
      const scope: AgentScope = args.agentScope ?? "user";
      const agentName = args.agent || args.agentName || "...";
      const desc = args.description || "";
      const preview = args.task
        ? args.task.length > 60
          ? `${args.task.slice(0, 60)}...`
          : args.task
        : "...";
      const currentDepth = parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0;
      const maxDepth = args.maxDepth ?? 5;
      const depthTag = currentDepth > 0 ? ` [depth ${currentDepth + 1}/${maxDepth}]` : "";
      let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", agentName);
      if (desc) text += theme.fg("muted", ` — ${desc}`);
      text += theme.fg("muted", ` [${scope}]${depthTag}`);
      text += `\n  ${theme.fg("dim", preview)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded: _expanded }, theme, _context) {
      const details = result.details as SubagentDetails | undefined;
      if (!details?.result) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
      }
      const r = details.result;
      return new Text(
        theme.fg("toolTitle", "subagent result") +
          (r.exitCode !== 0 ? theme.fg("error", ` [exit: ${r.exitCode}]`) : "") +
          `\n  ${r.finalText.slice(0, 300)}`,
        0,
        0,
      );
    },
  });

  api.registerTool({
    name: "subagent_resume",
    label: "Subagent Resume",
    description:
      "Resume a previously interrupted subagent session. If the session still exists, dispatches a non-blocking resume message via session_delegate_send. Falls back to creating a new sync session only if the target session is gone.",
    parameters: SubagentResumeParams,

    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      let sPath = params.sessionPath;
      if (!sPath && params.sessionId) {
        sPath = resolveSessionPath(params.sessionId) ?? undefined;
      }
      if (!sPath) {
        if (params.sessionId) {
          return {
            content: [
              { type: "text", text: `Session file not found for sessionId: ${params.sessionId}` },
            ],
            details: { agentScope: "user" as AgentScope, projectAgentsDir: null, result: null },
          };
        }
        return {
          content: [{ type: "text", text: "Either sessionId or sessionPath is required." }],
          details: { agentScope: "user" as AgentScope, projectAgentsDir: null, result: null },
        };
      }

      const sessionId = params.sessionId ?? basename(sPath, ".jsonl");
      const resumePrompt =
        params.instruction ?? "Continue the previous task from where you left off.";
      const details: SubagentDetails = { agentScope: "user", projectAgentsDir: null, result: null };
      const startedAt = Date.now();

      // ── Fast path: try to resume the EXISTING session non-blockingly. ──
      // This avoids the cost and recursive-timeout risk of spinning up a brand
      // new sync session (see issue #151 P3). We check status first; if the
      // session is alive (or stopped-but-resumable), session_delegate_send
      // will deliver the resume message and return immediately.
      try {
        const statusResult = await coordinatorClient.call(
          "session_delegate_status",
          { sessionId },
          15_000,
        );
        if (statusResult.status !== "not_found") {
          const sendResult = await coordinatorClient.call(
            "session_delegate_send",
            {
              targetSessionId: sessionId,
              message: `[Resuming from session: ${sPath.split("/").pop()}]\n\n${resumePrompt}`,
            },
            30_000,
          );

          api.appendEntry("subagent", {
            toolCallId,
            sessionId,
            sessionPath: sPath,
            description: "(resumed, non-blocking)",
            instruction: params.instruction ?? "(resume)",
            startedAt,
            completedAt: Date.now(),
            exitCode: sendResult.delivered ? 0 : 1,
            finalText: sendResult.delivered
              ? `Resume message delivered to session ${sessionId}. The session is running in the background — use session_delegate_status({"sessionId":"${sessionId}"}) to check progress.`
              : `Failed to deliver resume message (target status: ${sendResult.targetStatus}).`,
          });

          if (!sendResult.delivered) {
            return {
              content: [
                {
                  type: "text",
                  text: `Could not deliver resume message to session ${sessionId} (status: ${sendResult.targetStatus}). The session may have been removed.`,
                },
              ],
              details: {
                ...details,
                result: {
                  sessionId,
                  status: "failed",
                  exitCode: 1,
                  finalText: sendResult.targetStatus,
                },
              },
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text",
                text: `Resume message delivered to session ${sessionId} (was ${statusResult.status}). The session continues in the background.\n\nCheck progress with session_delegate_status({"sessionId":"${sessionId}"}).`,
              },
            ],
            details: {
              ...details,
              result: { sessionId, status: "resumed", exitCode: 0, finalText: "delivered" },
            },
          };
        }
      } catch {
        // Status check failed (e.g. session not registered as a delegate
        // child). Fall through to the sync-create path below so resume still
        // works for sessions that were never tracked by the coordinator.
      }

      // ── Fallback: target session is gone, create a new sync session. ──
      const timeoutMs = (params.timeout ?? DEFAULT_SUBAGENT_TIMEOUT_SECONDS) * 1000;
      const currentDepth = parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0;

      // Subscribe to delegate_progress events during the sync call
      const unsubProgress = coordinatorClient.on("delegate_progress", (progressData) => {
        if (progressData.toolCallId !== toolCallId) return;
        api.appendEntry("subagent_progress", {
          toolCallId,
          sessionId: progressData.sessionId,
          eventType: progressData.eventType,
          data: progressData.data,
        });
      });

      try {
        const result = await coordinatorClient.call(
          "session_delegate_sync",
          {
            task: `[Resuming from session: ${sPath.split("/").pop()}]\n\n${resumePrompt}`,
            title: `Resume: ${sPath.split("/").pop()}`,
            timeoutMs,
            projectPath: ctx.cwd,
            depth: currentDepth,
            toolCallId,
          },
          timeoutMs + 30_000,
        );

        api.appendEntry("subagent", {
          toolCallId,
          sessionId: result.sessionId,
          sessionPath: sPath,
          description: "(resumed)",
          instruction: params.instruction ?? "(resume)",
          startedAt,
          completedAt: Date.now(),
          exitCode: result.exitCode,
          finalText: result.finalText,
        });

        if (result.exitCode !== 0) {
          return {
            content: [
              {
                type: "text",
                text: `Agent ${result.status}: ${result.error || result.finalText}`,
              },
            ],
            details: { ...details, result },
            isError: true,
          };
        }

        return {
          content: [{ type: "text", text: result.finalText }],
          details: { ...details, result },
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Resume failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          details,
          isError: true,
        };
      } finally {
        unsubProgress();
      }
    },

    renderCall(args, theme, _context) {
      const sPath = args.sessionPath ?? args.sessionId ?? "...";
      return new Text(
        theme.fg("toolTitle", theme.bold("subagent_resume ")) + theme.fg("accent", sPath),
        0,
        0,
      );
    },

    renderResult(result, { expanded: _expanded }, theme, _context) {
      const details = result.details as SubagentDetails | undefined;
      if (!details?.result) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
      }
      const r = details.result;
      return new Text(
        theme.fg("toolTitle", "subagent_resume result") +
          (r.exitCode !== 0 ? theme.fg("error", ` [exit: ${r.exitCode}]`) : "") +
          `\n  ${r.finalText.slice(0, 300)}`,
        0,
        0,
      );
    },
  });
}

export function extractParentTodos(
  branch: unknown[],
): Array<{ id: number; text: string; priority?: string; done: boolean }> {
  let todos: Array<{
    id: number;
    text: string;
    done: boolean;
    deleted?: boolean;
    priority?: string;
  }> = [];
  let nextId = 1;

  for (const entry of branch) {
    const e = entry as Record<string, unknown>;
    if (e.type === "custom" && (e as Record<string, unknown>).customType === "todo") {
      const data = (e as Record<string, unknown>).data as Record<string, unknown> | undefined;
      if (data?.todos) {
        todos = data.todos as typeof todos;
        nextId = (data.nextId as number) ?? nextId;
      }
      continue;
    }
    if (e.type !== "message") continue;
    const msg = (e as Record<string, unknown>).message as Record<string, unknown> | undefined;
    if (!msg || msg.role !== "toolResult" || (msg as Record<string, unknown>).toolName !== "todo")
      continue;
    const details = (msg as Record<string, unknown>).details as Record<string, unknown> | undefined;
    if (details?.todos) {
      todos = details.todos as typeof todos;
      nextId = (details.nextId as number) ?? nextId;
    }
  }

  return todos
    .filter((t) => !t.deleted && !t.done)
    .map((t) => ({ id: t.id, text: t.text, priority: t.priority, done: t.done }));
}
