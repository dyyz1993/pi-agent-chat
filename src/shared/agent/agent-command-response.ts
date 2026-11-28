import type { RuntimeClientAPI } from "./runtime-client-api";

export interface AgentCommandClient {
  send: (command: unknown) => Promise<unknown>;
}

export interface AgentListItem {
  name: string;
  description?: string;
  tier?: string;
  tools?: string[];
  permissionMode?: string;
  source?: string;
  filePath?: string;
  color?: string;
  avatar?: AgentAvatar;
}

export type AgentAvatar = { type: "emoji"; value: string } | { type: "image"; src: string };

export interface NormalizedAgentListItem {
  name: string;
  description?: string;
  tier?: string;
  tools?: string[];
  permissionMode?: string;
  source: string;
  filePath: string;
  color?: string;
  avatar?: AgentAvatar;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function asAgentCommandClient(client: unknown): AgentCommandClient {
  return client as AgentCommandClient;
}

/**
 * 优先走运行时客户端的类型化方法（`RuntimeClientAPI` 上的 `getAgents()` 等）。
 * 上游后端的 `UpstreamRpcClient` 只有类型化方法、没有 `send(command)`——这几个
 * 操作以前只发 fork 时代的原始命令（`{ type: "get_agents" }`），在上游后端上会以
 * "send is not a function" 失败并被吞成空结果（Agent 面板恒为空）。
 * 客户端没有该方法时返回 `{ ok: false }`，调用方回落到原始命令（只有 `send` 的旧客户端）。
 */
export async function callTypedAgentCommand<T>(
  client: unknown,
  method: keyof RuntimeClientAPI,
  args: unknown[],
): Promise<{ ok: true; value: T } | { ok: false }> {
  const fn = (client as Partial<RuntimeClientAPI> | null | undefined)?.[method];
  if (typeof fn !== "function") return { ok: false };
  const value = await (fn as (...callArgs: unknown[]) => unknown).apply(client, args);
  return { ok: true, value: value as T };
}

export function getResponseData<T>(response: unknown): T | undefined {
  if (!isRecord(response) || !("data" in response)) return undefined;
  return response.data as T | undefined;
}

export function getResponseError(response: unknown): string | undefined {
  if (!isRecord(response) || !("error" in response)) return undefined;
  const error = response.error;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return undefined;
}

export function normalizeAgentList(agents: AgentListItem[] | undefined): NormalizedAgentListItem[] {
  return (agents ?? []).map((agent) => ({
    ...agent,
    source: agent.source ?? "builtin",
    filePath: agent.filePath ?? "",
  }));
}
