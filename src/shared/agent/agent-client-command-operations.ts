import { createLogger } from "../lib/logger";
import {
  asAgentCommandClient,
  callTypedAgentCommand,
  getResponseData,
  getResponseError,
  normalizeAgentList,
  type AgentListItem,
  type NormalizedAgentListItem,
} from "./agent-command-response";

const log = createLogger("agent");

interface ManagedClientLike {
  client: unknown;
}

interface ManagedClientAccess<TManaged extends ManagedClientLike> {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
}

async function resolveManagedClient<TManaged extends ManagedClientLike>(
  access: ManagedClientAccess<TManaged>,
): Promise<TManaged | null> {
  let managed = access.getActiveManaged(access.sessionId);
  managed ??= await access.ensureManagedClient(access.sessionId);
  return managed;
}

function warnAndLog<T>(fallback: T, label: string, sessionId: string) {
  return (err: unknown): T => {
    log.warn(`${label} error`, {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return fallback;
  };
}

export async function getTierModelsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
  retryDelayMs?: number;
}): Promise<{ models: Record<string, string> }> {
  let managed = options.getActiveManaged(options.sessionId);
  if (!managed && options.retryDelayMs !== 0) {
    await new Promise((r) => setTimeout(r, options.retryDelayMs ?? 200));
    managed = options.getActiveManaged(options.sessionId);
  }
  managed ??= await options.ensureManagedClient(options.sessionId);
  if (!managed) return { models: {} };
  const typed = await callTypedAgentCommand<Record<string, string>>(
    managed.client,
    "getTierModels",
    [],
  ).catch(warnAndLog(null, "getTierModels", options.sessionId));
  if (typed === null) return { models: {} };
  if (typed.ok) return { models: typed.value ?? {} };
  const response = await asAgentCommandClient(managed.client)
    .send({ type: "get_tier_models" })
    .catch(warnAndLog(null, "getTierModels", options.sessionId));
  if (!response) return { models: {} };
  const data = getResponseData<{ models: Record<string, string> }>(response);
  return { models: data?.models ?? {} };
}

export async function setTierModelsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  models: Record<string, string>;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ ok: boolean }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { ok: false };
  const warn = warnAndLog(undefined, "setTierModels", options.sessionId);
  // 与 fork 的 set_tier_models 一样：失败只记日志，调用方以运行时为准
  let typedHandled = false;
  try {
    const typed = await callTypedAgentCommand<void>(managed.client, "setTierModels", [
      options.models,
    ]);
    typedHandled = typed.ok;
  } catch (err: unknown) {
    warn(err);
    return { ok: true };
  }
  if (typedHandled) return { ok: true };
  await asAgentCommandClient(managed.client)
    .send({ type: "set_tier_models", models: options.models })
    .catch(warn);
  return { ok: true };
}

export async function getAgentsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
}): Promise<{ agents: NormalizedAgentListItem[] }> {
  const managed = await resolveManagedClient(options);
  if (!managed) return { agents: [] };
  try {
    const typed = await callTypedAgentCommand<AgentListItem[]>(managed.client, "getAgents", []);
    if (typed.ok) return { agents: normalizeAgentList(typed.value ?? []) };
    const response = await asAgentCommandClient(managed.client).send({ type: "get_agents" });
    const data = getResponseData<{ agents: AgentListItem[] }>(response);
    return { agents: normalizeAgentList(data?.agents) };
  } catch (err: unknown) {
    log.warn("getAgents error", {
      sessionId: options.sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return { agents: [] };
  }
}

export async function switchAgentOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  agentName: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
}): Promise<{
  agentName: string;
  tools: string[];
  tier?: string;
  thinkingLevel?: string;
}> {
  const managed = await resolveManagedClient(options);
  if (!managed) throw new Error("No agent process for session");
  const typed = await callTypedAgentCommand<{
    agentName: string;
    tools: string[];
    tier?: string;
    thinkingLevel?: string;
  }>(managed.client, "switchAgent", [options.agentName]).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`switch_agent failed: ${message}`);
  });
  if (typed.ok) {
    if (!typed.value) throw new Error("switch_agent returned no data");
    return typed.value;
  }
  const response = await asAgentCommandClient(managed.client).send({
    type: "switch_agent",
    agentName: options.agentName,
  });
  const data = getResponseData<{
    agentName: string;
    tools: string[];
    tier?: string;
    thinkingLevel?: string;
  }>(response);
  if (!data) {
    const error = getResponseError(response);
    throw new Error(error ? `switch_agent failed: ${error}` : "switch_agent returned no data");
  }
  return data;
}

export async function getCurrentAgentOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
}): Promise<{ agentName: string | null }> {
  const managed = await resolveManagedClient(options);
  if (!managed) return { agentName: null };
  try {
    const typed = await callTypedAgentCommand<{ agentName: string }>(
      managed.client,
      "getCurrentAgent",
      [],
    );
    if (typed.ok) return { agentName: typed.value?.agentName ?? null };
    const response = await asAgentCommandClient(managed.client).send({
      type: "get_current_agent",
    });
    const data = getResponseData<{ agentName: string | null }>(response);
    return { agentName: data?.agentName ?? null };
  } catch (err: unknown) {
    log.warn("getCurrentAgent error", {
      sessionId: options.sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return { agentName: null };
  }
}

export async function getLatestAgentChangeOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
}): Promise<{
  agentName: string;
  agentConfig?: Record<string, unknown>;
  timestamp: string;
} | null> {
  const managed = await resolveManagedClient(options);
  if (!managed) return null;
  try {
    const typed = await callTypedAgentCommand<{
      agentName: string;
      agentConfig?: unknown;
      timestamp: string;
    } | null>(managed.client, "getLatestAgentChange", []);
    if (typed.ok) {
      const change = typed.value ?? null;
      if (!change) return null;
      return {
        agentName: change.agentName,
        agentConfig: isRecord(change.agentConfig) ? change.agentConfig : undefined,
        timestamp: change.timestamp,
      };
    }
    const response = await asAgentCommandClient(managed.client).send({
      type: "get_latest_agent_change",
    });
    const data = getResponseData<{
      agentName: string;
      agentConfig?: Record<string, unknown>;
      timestamp: string;
    } | null>(response);
    return data ?? null;
  } catch (err: unknown) {
    log.warn("getLatestAgentChange error", {
      sessionId: options.sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
