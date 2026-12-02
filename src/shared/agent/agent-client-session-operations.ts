import type { AgentsFile, ResourceFile, RuntimeClientAPI } from "./runtime-client-api";

import { createLogger } from "../lib/logger";

const log = createLogger("agent");

type McpServerInfo = Awaited<ReturnType<RuntimeClientAPI["getMcpServers"]>>[number];

export type QueueItemRef = { type: "steering" | "followUp"; index: number; text: string };
export type FollowUpQueueItemRef = { type: "followUp"; index: number; text: string };

interface ManagedClientLike {
  client: Pick<
    RuntimeClientAPI,
    | "compact"
    | "setAutoCompaction"
    | "setAutoRetry"
    | "abortRetry"
    | "setSteeringMode"
    | "setFollowUpMode"
    | "setPermissionMode"
    | "getActiveTools"
    | "setActiveTools"
    | "getQueue"
    | "getExtensions"
    | "getSkills"
    | "getAgentsFiles"
    | "readResourceFile"
    | "reload"
    | "getTools"
    | "getMcpServers"
    | "toggleMcpServer"
    | "restartMcpServer"
    | "getContextUsage"
    | "getProcessSnapshot"
  > & {
    clearQueue(item?: QueueItemRef): Promise<{ steering: string[]; followUp: string[] }>;
    promoteQueuedFollowUp?(
      item: FollowUpQueueItemRef,
    ): Promise<{ steering: string[]; followUp: string[] }>;
    /** 上游后端有：等 `__host` 通道 hello（冷起进程里它还在加载）。 */
    waitForHostChannel?(timeoutMs: number): Promise<boolean>;
  };
  info?: {
    projectPath?: string;
    sessionPath?: string;
    status?: string;
    activeToolExecutions?: unknown;
    permissionMode?: string;
  };
}

interface ManagedClientAccess<TManaged extends ManagedClientLike> {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out (${ms}ms)`)), ms),
    ),
  ]);
}

async function resolveManagedClient<TManaged extends ManagedClientLike>(
  access: ManagedClientAccess<TManaged>,
): Promise<TManaged | null> {
  let managed = access.getActiveManaged(access.sessionId);
  managed ??= await access.ensureManagedClient(access.sessionId);
  return managed;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTimeoutLikeError(message: string): boolean {
  return /\btimeout\b|timed out|Timeout waiting for response/i.test(message);
}

export async function compactOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  customInstructions?: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ summary: string; tokensBefore: number }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) throw new Error("Client not found");
  return withTimeout(managed.client.compact(options.customInstructions), 300_000, "compact");
}

export async function setAutoCompactionOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  enabled: boolean;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<void> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return;
  await managed.client.setAutoCompaction(options.enabled).catch((err: unknown) => {
    log.warn("setAutoCompaction error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
  });
}

export async function setAutoRetryOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  enabled: boolean;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<void> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return;
  await managed.client.setAutoRetry(options.enabled).catch((err: unknown) => {
    log.warn("setAutoRetry error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
  });
}

export async function abortRetryOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<void> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return;
  await managed.client.abortRetry().catch((err: unknown) => {
    log.warn("abortRetry error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
  });
}

export async function setSteeringModeOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  mode: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<void> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return;
  await managed.client
    .setSteeringMode(options.mode as Parameters<RuntimeClientAPI["setSteeringMode"]>[0])
    .catch((err: unknown) => {
      log.warn("setSteeringMode error", {
        sessionId: options.sessionId,
        err: errorMessage(err),
      });
    });
}

export async function setFollowUpModeOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  mode: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<void> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return;
  await managed.client
    .setFollowUpMode(options.mode as Parameters<RuntimeClientAPI["setFollowUpMode"]>[0])
    .catch((err: unknown) => {
      log.warn("setFollowUpMode error", {
        sessionId: options.sessionId,
        err: errorMessage(err),
      });
    });
}

export async function setPermissionModeOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  mode: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
}): Promise<{ mode: string }> {
  const managed = await resolveManagedClient(options);
  if (!managed) throw new Error("Client not found");
  const result = await withTimeout(
    managed.client.setPermissionMode(
      options.mode as Parameters<RuntimeClientAPI["setPermissionMode"]>[0],
    ),
    15_000,
    "setPermissionMode",
  );
  managed.info ??= {};
  managed.info.permissionMode = result.mode;
  return result;
}

export async function getActiveToolsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ toolNames: string[] }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { toolNames: [] };
  try {
    // 冷起的进程里 `_host` 可能还没 hello（CI 慢机实测：agent.start 刚回就查工具表，channel 还没
    // 注册上来，callHost 直接 not implemented → 下面吞成 []）；和 switchAgent 同一招，先等它一下。
    await managed.client.waitForHostChannel?.(10_000);
    const result = await withTimeout(managed.client.getActiveTools(), 10_000, "getActiveTools");
    return { toolNames: Array.isArray(result) ? result : [] };
  } catch (err: unknown) {
    log.warn("getActiveTools error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { toolNames: [] };
  }
}

export async function setActiveToolsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  toolNames: string[];
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<void> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return;
  await managed.client.setActiveTools(options.toolNames).catch((err: unknown) => {
    log.warn("setActiveTools error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
  });
}

export async function getQueueOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ steering: string[]; followUp: string[] }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { steering: [], followUp: [] };
  return managed.client.getQueue().catch((err: unknown) => {
    log.warn("getQueue error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { steering: [], followUp: [] };
  });
}

export async function clearQueueOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  item?: QueueItemRef;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ steering: string[]; followUp: string[] }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { steering: [], followUp: [] };
  return managed.client.clearQueue(options.item).catch((err: unknown) => {
    log.warn("clearQueue error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { steering: [], followUp: [] };
  });
}

export async function promoteQueuedFollowUpOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  item: FollowUpQueueItemRef;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ steering: string[]; followUp: string[] }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { steering: [], followUp: [] };
  if (!managed.client.promoteQueuedFollowUp) {
    throw new Error("promoteQueuedFollowUp RPC is not available in the active agent runtime");
  }
  return managed.client.promoteQueuedFollowUp(options.item).catch((err: unknown) => {
    log.warn("promoteQueuedFollowUp error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { steering: [], followUp: [] };
  });
}

export async function getExtensionsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{
  extensions: Array<{
    path: string;
    resolvedPath: string;
    toolNames: string[];
    commandNames: string[];
    channelNames: string[];
    eventNames: string[];
    permissionProviderNames: string[];
  }>;
}> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { extensions: [] };
  try {
    const result = await withTimeout(managed.client.getExtensions(), 10_000, "getExtensions");
    // CI installs pi-coding-agent 0.78.10 from npm, whose getExtensions type is
    // RpcExtension[] (missing the per-extension name fields the local fork
    // returns). Cast per the CI-vs-local guidance in AGENTS.md; drop the cast
    // once 0.78.11 with the full shape is published.
    const items = (Array.isArray(result) ? result : []) as unknown as Array<{
      path: string;
      resolvedPath: string;
      toolNames: string[];
      commandNames: string[];
      channelNames: string[];
      eventNames: string[];
      permissionProviderNames: string[];
    }>;
    return { extensions: items };
  } catch (err: unknown) {
    log.warn("getExtensions error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { extensions: [] };
  }
}

export async function getSkillsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{
  skills: Array<{
    name: string;
    description: string;
    filePath: string;
    baseDir: string;
    disableModelInvocation: boolean;
  }>;
}> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { skills: [] };
  try {
    const result = await withTimeout(managed.client.getSkills(), 10_000, "getSkills");
    return { skills: Array.isArray(result) ? result : [] };
  } catch (err: unknown) {
    log.warn("getSkills error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { skills: [] };
  }
}

/**
 * 上下文文件（AGENTS.md / CLAUDE.md）：经 `__host get_agents_files` 读运行时真实的加载结果
 * （全局 + cwd 向上逐级目录，按生效顺序）。Agent 没启动或读取失败时为空，不抛错。
 */
export async function getContextFilesOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ files: AgentsFile[] }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { files: [] };
  try {
    const result = await withTimeout(managed.client.getAgentsFiles(), 10_000, "getContextFiles");
    return { files: Array.isArray(result) ? result : [] };
  } catch (err: unknown) {
    log.warn("getContextFiles error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { files: [] };
  }
}

/**
 * 读一份"运行时已加载的资源文件"（上下文文件 / Agent 定义 / 技能 / 设置文件）。
 * 放行范围由 `__host read_resource_file` 把关；被拒绝时把运行时的错误原样抛给前端。
 */
export async function readResourceFileOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  path: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<ResourceFile> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) {
    throw new Error(`Agent not started for session ${options.sessionId}`);
  }
  return withTimeout(managed.client.readResourceFile(options.path), 10_000, "readResourceFile");
}

export async function reloadOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<void> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return;
  await withTimeout(managed.client.reload(), 30_000, "reload");
}

export async function getToolsOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ tools: Array<{ name: string; label: string; description: string }> }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { tools: [] };
  try {
    const result = await withTimeout(managed.client.getTools(), 10_000, "getTools");
    return { tools: Array.isArray(result) ? result : [] };
  } catch (err: unknown) {
    log.warn("getTools error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { tools: [] };
  }
}

export async function getMcpServersOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ servers: McpServerInfo[] }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { servers: [] };
  try {
    const servers = await withTimeout(managed.client.getMcpServers(), 10_000, "getMcpServers");
    return { servers: Array.isArray(servers) ? servers : [] };
  } catch (err: unknown) {
    log.warn("getMcpServers error", {
      sessionId: options.sessionId,
      err: errorMessage(err),
    });
    return { servers: [] };
  }
}

export async function toggleMcpServerOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  name: string;
  enabled: boolean;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ success: boolean; error?: string }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { success: false, error: "Client not found" };
  try {
    await managed.client.toggleMcpServer(options.name, options.enabled);
    return { success: true };
  } catch (err: unknown) {
    const msg = errorMessage(err);
    log.warn("toggleMcpServer error", { sessionId: options.sessionId, err: msg });
    return { success: false, error: msg };
  }
}

export async function restartMcpServerOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  name: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
}): Promise<{ success: boolean; error?: string }> {
  const managed = options.getActiveManaged(options.sessionId);
  if (!managed) return { success: false, error: "Client not found" };
  try {
    await managed.client.restartMcpServer(options.name);
    return { success: true };
  } catch (err: unknown) {
    const msg = errorMessage(err);
    log.warn("restartMcpServer error", { sessionId: options.sessionId, err: msg });
    return { success: false, error: msg };
  }
}

export async function getContextUsageOperation<TManaged extends ManagedClientLike>(options: {
  sessionId: string;
  getActiveManaged: (sessionId: string) => TManaged | null;
  ensureManagedClient: (sessionId: string) => Promise<TManaged | null>;
  isClientAlive: (sessionId: string, managed: TManaged) => Promise<boolean>;
  cleanupDeadClient: (sessionId: string, reason: string) => void;
}): Promise<{ tokens: number | null; contextWindow: number; percent: number | null }> {
  const managed = await resolveManagedClient(options);
  if (!managed) return { tokens: null, contextWindow: 0, percent: null };
  return managed.client.getContextUsage().catch(async (err: unknown) => {
    const msg = errorMessage(err);
    log.warn("getContextUsage error, checking if CLI is alive", {
      sessionId: options.sessionId,
      err: msg,
    });
    if (isTimeoutLikeError(msg)) {
      // Timeout likely means CLI is dead or stuck — check before retrying
      if (!(await options.isClientAlive(options.sessionId, managed))) {
        options.cleanupDeadClient(options.sessionId, `getContextUsage timed out: ${msg}`);
      } else {
        log.warn("getContextUsage timed out; CLI still alive, keeping registered", {
          sessionId: options.sessionId,
        });
      }
      return { tokens: null, contextWindow: 0, percent: null };
    }
    if (!(await options.isClientAlive(options.sessionId, managed))) {
      options.cleanupDeadClient(options.sessionId, `getContextUsage failed: ${msg}`);
    }
    return { tokens: null, contextWindow: 0, percent: null };
  });
}
