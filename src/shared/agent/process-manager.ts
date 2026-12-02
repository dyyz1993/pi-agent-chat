import { existsSync, readFileSync } from "fs";
import type { RPCServer } from "@dyyz1993/rpc-core";
import type {
  AgentEvent,
  AgentMessageForUI,
  ExtensionUIRequestEvent,
  RemoteSshStatus,
} from "../modules/agent";
import type { AssistantMessage, AssistantMessageEvent, ImageContent } from "./protocol";
import type {
  AgentsFile,
  ChannelTypeRegistry,
  ResourceFile,
  RuntimeClientAPI,
} from "./runtime-client-api";
import { classifyContextFilePath, type ContextFileScope } from "./context-file-scope";
import { mergePendingUiRequests } from "./upstream-backend/upstream-ui";
import { getPiAgentDir } from "../lib/pi-agent-paths";

/** `agent.getContextFiles` 的一项：上下文文件 + 归属（全局 / 项目 / 上级目录） */
export interface ContextFile extends AgentsFile {
  scope: ContextFileScope;
}
import type { TreeEntry } from "../modules/agent";
import { performance } from "perf_hooks";
import { SessionMessageReader } from "./session-message-reader";
import { AgentEventHandler } from "./event-handler";
import type { AgentEventHandlerDeps } from "./event-handler";
import { CoordinatorHandler } from "./coordinator-handler";
import {
  discoverExtensionPaths,
  filterExtensionPathsByExcludedNames,
  isTierKey,
  parseTierModel,
  upstreamExtensionArgs,
  TIER_KEYS,
  type TierKey,
} from "./agent-runtime-config";
import { getProjectTrustArgs } from "./remote-resource-sync-policy";
import {
  getEffectiveTierModels,
  getGlobalTierModelDefaults,
  recordSessionTierSelection,
  saveSessionTierModels,
  setGlobalTierModelDefaults,
} from "./tier-model-store";
import { registerAgentChannels } from "./agent-channel-registration";
import { buildSshCommandRuntimeEnv } from "./runtime-resource-env";
import {
  getAvailableModelsOperation,
  setModelOperation,
  switchTierOperation,
  cycleModelOperation,
  setThinkingLevelOperation,
  cycleThinkingLevelOperation,
} from "./agent-client-model-operations";
import {
  getTierModelsOperation,
  setTierModelsOperation,
  getAgentsOperation,
  switchAgentOperation,
  getCurrentAgentOperation,
  getLatestAgentChangeOperation,
} from "./agent-client-command-operations";
import {
  getLastAssistantTextOperation,
  getForkMessagesOperation,
  forkOperation,
  previewRollbackOperation,
  getModifiedFilesOperation,
  getFileDiffOperation,
  getBatchDiffsOperation,
  restoreFilesFromSnapshotOperation,
  cloneOperation,
  newSessionOperation,
  exportHtmlOperation,
} from "./agent-client-history-operations";
import {
  getFullMessagesAroundOperation,
  getMessageNavPageOperation,
} from "./agent-client-message-operations";
import {
  compactOperation,
  setAutoCompactionOperation,
  setAutoRetryOperation,
  abortRetryOperation,
  setSteeringModeOperation,
  setFollowUpModeOperation,
  setPermissionModeOperation,
  getActiveToolsOperation,
  setActiveToolsOperation,
  getQueueOperation,
  clearQueueOperation,
  promoteQueuedFollowUpOperation,
  getExtensionsOperation,
  getSkillsOperation,
  getContextFilesOperation,
  readResourceFileOperation,
  reloadOperation,
  getToolsOperation,
  getMcpServersOperation,
  toggleMcpServerOperation,
  restartMcpServerOperation,
  getContextUsageOperation,
} from "./agent-client-session-operations";
import {
  abortOperation,
  sendPromptOperation,
  steerOperation,
  followUpOperation,
} from "./agent-client-lifecycle-operations";
import { getCommandsOperation } from "./agent-client-state-operations";
import {
  startAgentClientOperation,
  takeWarmProcess,
  type WarmPoolEntry,
} from "./agent-start-operations";
import { stopAgentClientOperation } from "./agent-stop-operations";
import { readClientPid, settleClientThenReap } from "./child-process-reaper";
import {
  type ActiveRuntimeSelection,
  buildRemoteChildSshArgs,
  resolveActiveRuntimeSelection,
} from "./remote-runtime-selection";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { shQuote } from "../../sandbox/ssh-args";
import { ionCapabilities } from "./ion-backend/capability";

type McpServerInfo = Awaited<ReturnType<RpcClientInstance["getMcpServers"]>>[number];

type ChannelMethodKeys<CN extends keyof ChannelTypeRegistry> = keyof NonNullable<
  ChannelTypeRegistry[CN]["methods"]
> &
  string;

type ChannelMethodParams<
  CN extends keyof ChannelTypeRegistry,
  MN extends ChannelMethodKeys<CN>,
> = NonNullable<ChannelTypeRegistry[CN]["methods"]>[MN] extends { params: infer P } ? P : unknown;

type ChannelMethodReturn<
  CN extends keyof ChannelTypeRegistry,
  MN extends ChannelMethodKeys<CN>,
> = NonNullable<ChannelTypeRegistry[CN]["methods"]>[MN] extends { return: infer R } ? R : unknown;
import type { CoordinatorMethodCall } from "../modules/coordinator";
import { createLogger } from "../lib/logger";
import { config } from "../../server-config";
import {
  applyExecutionSandboxEnv,
  readProjectExecutionSandbox,
} from "../lib/execution-sandbox-config";
import {
  makeProcessPoolKey,
  addToProcessPool,
  removeFromProcessPool,
  selectLruEvictionCandidate,
  countProcessPoolEntries,
} from "./agent-process-pool";
import { ensureManagedClientOperation } from "./agent-managed-client-operations";
import { findSessionById } from "../lib/session-scanner";

const log = createLogger("agent");
const perfLog = createLogger("session-perf");

function parseExplicitModelName(model: string): { provider: string; modelId: string } {
  const [provider, ...modelParts] = model.split("/");
  const modelId = modelParts.join("/");
  if (!provider || !modelId) {
    throw new Error(
      `Invalid model "${model}". Expected format: provider/modelId or tier alias (${TIER_KEYS.join(
        "/",
      )})`,
    );
  }
  return { provider, modelId };
}

function readPersistedSessionAgent(sessionPath: string): string | null {
  if (!sessionPath || !existsSync(sessionPath)) return null;
  try {
    const lines = readFileSync(sessionPath, "utf-8").split("\n").slice(0, 20);
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (
        (entry.type === "session" || entry.type === "delegate_info") &&
        typeof entry.agent === "string" &&
        entry.agent.trim()
      ) {
        return entry.agent;
      }
    }
  } catch (err: unknown) {
    log.debug("failed to read persisted session agent", {
      sessionPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

/**
 * Race a promise against a timeout. Rejects with a descriptive error if the
 * promise does not settle within `ms` milliseconds.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out (${ms}ms)`)), ms),
    ),
  ]);
}

// Lazy-init: discoverExtensionPaths() hits the filesystem and must NOT run at
// module load time. Earlier this was a top-level const, which meant importing
// AgentProcessManager in tests executed filesystem scans at import time —
// deferred to first use instead.
const extensionArgsCache = new Map<string, string[]>();

/**
 * app 自带扩展的参数已收口到 agent-runtime-config（唯一实现）：
 * discoverExtensionPaths 只扫 app 自带目录，upstreamExtensionArgs 渲染成上游 CLI 的
 * `-e <path>` 参数（不传 `-ne`：用户自己的扩展 / `pi install` 的包 / 项目级扩展由上游发现）。
 * 名单排除用共享的 EXCLUDED_EXTENSION_NAMES（fork 时代"子代理跳过 lsp"语义的集中表）；
 * excludeLsp（子代理进程）同时带 `--no-mcp`，见 upstreamExtensionArgs。
 * 这里缓存的只是 app 自带目录的清单（随 app 发版才变）；用户的扩展每次 spawn 由上游重新发现。
 */
function getExtensionArgs(excludeLsp = false): string[] {
  const cacheKey = excludeLsp ? "no-lsp" : "all";
  let args = extensionArgsCache.get(cacheKey);
  if (args === undefined) {
    const paths = discoverExtensionPaths();
    args = upstreamExtensionArgs(excludeLsp ? filterExtensionPathsByExcludedNames(paths) : paths, {
      skipMcp: excludeLsp,
    });
    extensionArgsCache.set(cacheKey, args);
  }
  return args;
}

// Tier constants and parseTierModel are imported from agent-runtime-config.ts

type SanitizedMessageUpdate = Extract<AgentEvent, { type: "message_update" }> & {
  assistantMessageEvent: Omit<AssistantMessageEvent, "partial">;
};

type SanitizedEvent = SanitizedMessageUpdate | Exclude<AgentEvent, { type: "message_update" }>;

type RpcClientInstance = RuntimeClientAPI;
type AgentStartResult = { agentId: string; status: "started" | "already_running" };
type WaitForIdleClient = { waitForIdle?: (timeout?: number) => Promise<void> };

const execFileAsync = promisify(execFile);

interface ManagedClient {
  client: RpcClientInstance;
  info: AgentProcessInfo;
  unsubscribe: () => void;
  _activeSessionId: string;
  lastActiveAt: number;
  activeBackgroundTools: Set<string>;
  /** Non-empty when this process hosts a delegated child session; LRU eviction skips such processes so background tasks are not killed mid-flight. */
  delegateParentSessionId?: string;
}

import type { AgentProcessInfo } from "../modules/agent";

async function createRpcClient(
  cliPath: string,
  cwd: string,
  sessionPath: string | undefined,
  excludeLsp = false,
  extraEnv?: Record<string, string>,
): Promise<{
  client: RpcClientInstance;
  timings: { dynamicImport: number; construct: number };
  pid?: number;
}> {
  const t0 = performance.now();

  // ion 后端：IonRpcClient 直连 ion host（Unix socket），不走 CLI spawn。
  // 见 docs/plans/2026-09-25-ion-backend-adoption-plan.md §2.1/§2.3。
  if (config.agentBackend === "ion") {
    const ionModule = await import("./ion-backend");
    const ionClient = new ionModule.IonRpcClient({
      cwd,
      sessionPath,
      autoSpawnHost: config.ionAutoSpawnHost,
    });
    await ionClient.start();
    const tIon = performance.now();
    perfLog.info("[createRpcClient] ion mode", { cwd, ionSessionId: ionClient.ionSessionId });
    return {
      client: ionModule.asRpcClientAPI(ionClient) as unknown as RpcClientInstance,
      timings: { dynamicImport: Math.round(tIon - t0), construct: 0 },
    };
  }

  const runtime = await resolveActiveRuntimeSelection(cwd);

  // remote-agent-child：上游 CLI 跑在远端主机（ssh 启动命令模板 + -R 桥转发 +
  // 远端 bootstrap + 会话镜像），装配集中在 upstream-remote-child.ts。
  // ssh-command：CLI 在本机，工具执行经 remote-ssh 扩展代理到远程（runtime env
  // 由 buildSshCommandRuntimeEnv 注入，见下方 childEnv）。
  if (runtime.kind === "remote-agent-child") {
    const remoteModule = await import("./upstream-remote-child");
    const remoteChild = await remoteModule.createUpstreamRemoteChildClient({
      cwd,
      sessionPath,
      excludeLsp,
      runtime,
    });
    const tRemote = performance.now();
    return {
      client: remoteChild.client,
      timings: {
        dynamicImport: Math.round(tRemote - t0),
        construct: Math.round(tRemote - t0),
      },
      pid: remoteChild.pid,
    };
  }

  // upstream 后端（默认）：上游原装 pi，spawn `node <cli> --mode rpc -ne -e <ext>...`，
  // 经 UpstreamRpcClient 适配为 RuntimeClientAPI（传输 + 声明式映射，见
  // src/shared/agent/upstream-backend/）。
  const upstreamModule = await import("./upstream-backend");
  const t1 = performance.now();

  // ssh-command 沿用 fork 语义：app 只显式挂载自带扩展；本机扫描到的用户 skill/memory/plugin
  // 路径不进 CLI 参数（用户自己的扩展由上游在本机 agent dir 下发现）。
  const extensionArgs = getExtensionArgs(excludeLsp);
  // 子代理进程（forceNewProcess → excludeLsp）带 --no-mcp（见 getExtensionArgs），
  // 避免多进程竞争同一个 stdio MCP server
  const childEnv: Record<string, string> = {
    ...applyExecutionSandboxEnv(process.env, readProjectExecutionSandbox(cwd).mode),
    NODE_OPTIONS: "--max-old-space-size=8192",
    ...(runtime.kind === "ssh-command" ? buildSshCommandRuntimeEnv(runtime.remoteProject) : {}),
    ...(extraEnv ?? {}),
  };

  const upstreamClient = new upstreamModule.UpstreamRpcClient({
    cliPath,
    cwd,
    sessionPath,
    // 项目信任：上游只读它自己的 <agentDir>/trust.json，看不到 app 的信任记录，所以按 app 的
    // 决定显式传 --approve / --no-approve（远程 child 同理，见 getRemoteProjectTrustArgs）
    extraArgs: [...extensionArgs, ...getProjectTrustArgs(cwd)],
    env: childEnv,
  });
  try {
    await upstreamClient.start();
  } catch (err: unknown) {
    perfLog.error("[createRpcClient] upstream client.start failed", {
      cwd,
      sessionPath,
      excludeLsp,
      cliPath,
      argsCount: extensionArgs.length,
      err: err instanceof Error ? err.message : String(err),
      elapsedMs: Math.round(performance.now() - t1),
    });
    try {
      await upstreamClient.stop();
    } catch (stopErr: unknown) {
      perfLog.warn("[createRpcClient] upstream client.stop after failed start failed", {
        sessionPath,
        err: stopErr instanceof Error ? stopErr.message : String(stopErr),
      });
    }
    throw err;
  }
  const t2 = performance.now();

  const timings = {
    dynamicImport: Math.round(t1 - t0),
    construct: Math.round(t2 - t1),
    start: Math.round(t2 - t1),
  };
  perfLog.info("[createRpcClient] upstream mode", {
    cwd,
    sessionPath,
    pid: upstreamClient.getProcessSnapshot().pid,
    cliPath,
    excludeLsp,
    ...timings,
  });

  return {
    client: upstreamModule.asRpcClientAPI(upstreamClient) as unknown as RpcClientInstance,
    timings,
    pid: upstreamClient.getProcessSnapshot().pid,
  };
}

export class AgentProcessManager {
  private clients = new Map<string, ManagedClient>();
  /** CWD-based process tracking: projectPath → set of ManagedClients for that project */
  private processByCwd = new Map<string, Set<ManagedClient>>();
  /**
   * Warm process pool: pre-spawned CLI processes awaiting a session bind.
   * One per poolKey; consumed by start() via fast same-cwd switchSession.
   * Refilled lazily after consumption so the next session start finds one.
   */
  private warmPool = new Map<string, WarmPoolEntry<ManagedClient>[]>();
  /** 流式中收到的 reload 请求 —— 挂起到回合边界（agent_end 或下一轮发送前）执行 */
  private pendingReloadSessions = new Set<string>();
  /** Prevents duplicate concurrent prefork spawns for the same poolKey. */
  private warmPending = new Set<string>();
  /** 进程退出收口中：阻止新的预热 spawn，并把正在路上的预热子进程立刻停掉。 */
  private shuttingDown = false;
  private servers = new Set<RPCServer>();
  /** Per-session start de-dupe: repeated UI/subscription starts share the same client startup. */
  private _startPromises = new Map<string, Promise<AgentStartResult>>();
  /** Queued delegate requests received during start() */
  private _pendingDelegateRequests: Array<{
    sessionId: string;
    msg: unknown;
    channelName: string;
    resolve: (result: unknown) => void;
  }> = [];
  private sessionPaths = new Map<string, string>();
  /** Persistent projectPath per session — NOT cleaned on stop(), only on service restart.
      Allows restarting an inactive session when receiving delegate messages. */
  private sessionProjectPaths = new Map<string, string>();
  private leafIds = new Map<string, string | null>();
  private lastLspState = new Map<
    string,
    { state: string; servers: unknown[]; mode?: string; activeLanguages?: string[] }
  >();
  /** @internal Test access to coordinator handler */
  readonly coordinatorHandler!: CoordinatorHandler;

  private static MAX_POOL_SIZE = 5;

  private addToPool(poolKey: string, managed: ManagedClient): void {
    addToProcessPool(this.processByCwd, poolKey, managed);
  }

  private removeFromPool(poolKey: string, managed: ManagedClient): void {
    removeFromProcessPool(this.processByCwd, poolKey, managed);
  }

  private evictLRU(currentPoolKey: string): void {
    const candidate = selectLruEvictionCandidate(
      this.processByCwd,
      currentPoolKey,
      AgentProcessManager.MAX_POOL_SIZE,
    );
    if (!candidate) {
      const total = countProcessPoolEntries(this.processByCwd);
      if (total >= AgentProcessManager.MAX_POOL_SIZE) {
        // Pool is full but nothing eligible — likely all non-current entries are
        // streaming, running background tools, or protected delegate children.
        log.info("[evictLRU] pool full but no eviction candidate", {
          totalProcesses: total,
          poolKey: currentPoolKey,
        });
      }
      return;
    }

    const { poolKey, managed: oldest, totalProcesses } = candidate;
    const sid = oldest._activeSessionId;
    log.info("[evictLRU] evicting idle process", {
      totalBefore: totalProcesses,
      poolKey,
      sessionId: sid,
      isCurrentProject: poolKey === currentPoolKey,
    });
    oldest.unsubscribe();
    oldest.client.stop().catch(() => {});
    void this.reapManagedChild(oldest);
    this.clients.delete(sid);
    this.lastLspState.delete(sid);
    removeFromProcessPool(this.processByCwd, poolKey, oldest);
  }

  /**
   * Stop-time safety net: client.stop() has been observed to resolve ok while
   * the spawned `pi` child keeps living (long-running servers), leaving
   * scheduler-lock-holding orphans. Wait for the client's own stop sequence
   * (bounded), then verify death by the pid recorded at spawn and escalate
   * SIGTERM -> SIGKILL when needed. No-op when already dead.
   */
  private async reapManagedChild(managed: { _childPid?: number; client: unknown }): Promise<void> {
    const pid = managed._childPid ?? readClientPid(managed.client);
    const reaped = await settleClientThenReap(managed.client, pid);
    if (reaped) {
      log.warn("reaped CLI child that survived client.stop()", { pid });
    }
  }

  private getPoolKey(projectPath: string): string {
    return makeProcessPoolKey(projectPath);
  }

  /**
   * Pre-spawn a CLI process for projectPath into the warm pool. Called
   * fire-and-forget when a session starts (to benefit the NEXT start) —
   * never blocks the current start. Safe to call repeatedly: deduped per
   * poolKey while a spawn is in flight or a warm entry already exists.
   */
  preforkForProject(projectPath: string): void {
    if (this.shuttingDown) return;
    if (!config.piCliPath) return;
    if (!config.warmProcessPoolEnabled) return;
    const poolKey = this.getPoolKey(projectPath);
    if (this.warmPending.has(poolKey)) return;
    const existing = this.warmPool.get(poolKey);
    if (existing && existing.some((e) => e.cwd === projectPath)) return;

    this.warmPending.add(poolKey);
    void (async () => {
      try {
        const { client, pid } = await createRpcClient(config.piCliPath, projectPath, "", false, {
          PI_WARM_STANDBY: "1",
        });
        if (this.shuttingDown) {
          client.stop().catch(() => {});
          void this.reapManagedChild({ _childPid: pid, client });
          return;
        }
        const managed = {
          client,
          info: {
            sessionId: "",
            projectPath,
            sessionPath: "",
            status: "idle",
          },
          unsubscribe: () => undefined,
          _activeSessionId: "",
          _childPid: pid,
          lastActiveAt: Date.now(),
          activeBackgroundTools: new Set<string>(),
        } as unknown as ManagedClient;
        try {
          managed.unsubscribe = client.onEvent(() => undefined);
        } catch {
          managed.unsubscribe = () => undefined;
        }
        const list = this.warmPool.get(poolKey) ?? [];
        list.push({ managed, cwd: projectPath, createdAt: Date.now() });
        this.warmPool.set(poolKey, list);
        // TEMP DEBUG: dump warm process spawn-time stderr tail
        const stderrTail = (client as unknown as { stderr?: string }).stderr ?? "";
        log.info("Warm process ready", {
          projectPath,
          poolKey,
          stderrTail: stderrTail.slice(-600),
        });
      } catch (err) {
        log.warn("Prefork failed (warm pool disabled for this round)", {
          projectPath,
          err: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.warmPending.delete(poolKey);
      }
    })();
  }

  private messageReader: SessionMessageReader;
  private eventHandler!: AgentEventHandler;

  getSessionCache(
    sessionId: string,
    sessionPath: string,
  ): {
    messages: Array<{ entryId: string; message: unknown }>;
    customEntries: Array<{
      id: string;
      customType: string;
      data: unknown;
      timestamp: number;
    }>;
    compactionEntries: Array<{
      entryId: string;
      summary: string;
      tokensBefore?: number;
      timestamp: number;
    }>;
    deletionEntries?: Array<{ entryId: string; targetIds: string[] }>;
    parentById: Map<string, string | null>;
    lineCount: number;
    lastJsonlLeafPointer: string | null;
    activeJsonlLeafId: string | null;
    byteOffset: number;
    needsIncremental: boolean;
  } | null {
    return this.messageReader.getSessionCache(sessionId, sessionPath);
  }

  setSessionCache(
    sessionId: string,
    sessionPath: string,
    data: {
      messages: Array<{ entryId: string; message: unknown }>;
      customEntries: Array<{
        id: string;
        customType: string;
        data: unknown;
        timestamp: number;
      }>;
      compactionEntries: Array<{
        entryId: string;
        summary: string;
        tokensBefore?: number;
        timestamp: number;
      }>;
      deletionEntries?: Array<{ entryId: string; targetIds: string[] }>;
      parentById: Map<string, string | null>;
      lineCount: number;
      lastJsonlLeafPointer: string | null;
      activeJsonlLeafId: string | null;
      byteOffset?: number;
    },
  ): void {
    return this.messageReader.setSessionCache(sessionId, sessionPath, data);
  }

  clearSessionCache(sessionId?: string): void {
    return this.messageReader.clearSessionCache(sessionId);
  }

  async readJsonlFromLine(
    sessionPath: string,
    startLine: number,
    messages: Array<{ entryId: string; message: unknown }>,
    customEntries: Array<{ id: string; customType: string; data: unknown; timestamp: number }>,
    parentById: Map<string, string | null>,
  ): Promise<{ newEntries: number; totalLines: number }> {
    return this.messageReader.readJsonlFromLine(
      sessionPath,
      startLine,
      messages,
      customEntries,
      parentById,
    );
  }

  async readJsonlFromByteOffset(
    sessionPath: string,
    byteOffset: number,
    messages: Array<{ entryId: string; message: unknown }>,
    customEntries: Array<{ id: string; customType: string; data: unknown; timestamp: number }>,
    parentById: Map<string, string | null>,
  ): Promise<{
    newEntries: number;
    totalLines: number;
    newByteOffset: number;
    newCompactionEntries: Array<{
      entryId: string;
      summary: string;
      tokensBefore?: number;
      timestamp: number;
    }>;
    newDeletionEntries: Array<{ entryId: string; targetIds: string[] }>;
    lastLeafPointer: string | null;
  }> {
    return this.messageReader.readJsonlFromByteOffset(
      sessionPath,
      byteOffset,
      messages,
      customEntries,
      parentById,
    );
  }

  private async _drainPendingDelegates(): Promise<void> {
    while (this._pendingDelegateRequests.length > 0) {
      const item = this._pendingDelegateRequests.shift();
      if (!item) break;
      const { sessionId, msg, resolve } = item;
      try {
        const call = msg as CoordinatorMethodCall;
        let delegateResult: unknown;
        if (call.__call === "session_delegate_sync") {
          delegateResult = await this.coordinatorHandler.handleCoordinatorDelegateSync(
            sessionId,
            call as Extract<CoordinatorMethodCall, { __call: "session_delegate_sync" }>,
          );
        } else {
          delegateResult = await this.coordinatorHandler.handleCoordinatorDelegate(
            sessionId,
            call as Extract<CoordinatorMethodCall, { __call: "session_delegate" }>,
          );
        }
        resolve(delegateResult);
      } catch (err: unknown) {
        resolve({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /**
   * `server` 可省略：App Server 启动时就先建好 manager 给预热池用，
   * 第一个 WebSocket 连接进来时再由 handlers 挂上 RPC server。
   */
  constructor(server?: RPCServer) {
    if (server) this.servers.add(server);
    this.coordinatorHandler = new CoordinatorHandler({
      start: (sessionId, projectPath, sessionPath, options) =>
        this.start(sessionId, projectPath, sessionPath, options as Record<string, unknown>),
      stop: (sessionId) => this.stop(sessionId),
      send: (sessionId, content) => this.send(sessionId, content),
      steer: (sessionId, content) => this.steer(sessionId, content),
      followUp: (sessionId, content) => this.followUp(sessionId, content),
      broadcastEvent: (method, params, meta) => this.broadcastEvent(method, params, meta),
      setSessionName: (sessionId, name) => this.setSessionName(sessionId, name),
      switchAgent: (sessionId, agentName) => this.switchAgent(sessionId, agentName),
      setActiveTools: (sessionId, toolNames) => this.setActiveTools(sessionId, toolNames),
      setModel: (sessionId, provider, modelId) => this.setModel(sessionId, provider, modelId),
      setModelFromName: (sessionId, model, options) =>
        this.setModelFromName(sessionId, model, options),
      setPermissionMode: (sessionId, mode) => this.setPermissionMode(sessionId, mode),
      getState: (sessionId) => this.getState(sessionId),
      getStatus: (sessionId) => this.getStatus(sessionId),
      getContextUsage: (sessionId) => this.getContextUsage(sessionId),
      getActiveManaged: (sessionId) => this.getActiveManaged(sessionId) ?? undefined,
      sessionPaths: this.sessionPaths,
      sessionProjectPaths: this.sessionProjectPaths,
      clients: this.clients,
      processByCwd: this.processByCwd,
      isStartInProgress: () => false,
      queueDelegateRequest: (args) =>
        new Promise<unknown>((resolve) => {
          this._pendingDelegateRequests.push({ ...args, resolve });
        }),
    });
    this.messageReader = new SessionMessageReader({
      getActiveManaged: (sessionId) => this.getActiveManaged(sessionId) ?? undefined,
      resolveSessionPath: (sessionId) => this.resolveSessionPath(sessionId),
      sessionPaths: this.sessionPaths,
      sessionProjectPaths: this.sessionProjectPaths,
      clients: this.clients,
      leafIds: this.leafIds,
    });
    this.eventHandler = new AgentEventHandler({
      onTurnEndIdle: (sid) => {
        // 回合边界：执行流式期间挂起的 reload（稍延迟，给紧跟的快速追问留窗口）
        if (!this.pendingReloadSessions.has(sid)) return;
        setTimeout(() => void this.flushDeferredReload(sid).catch(() => undefined), 2_000);
      },
      broadcastEvent: (method, params, meta) => this.broadcastEvent(method, params, meta),
      broadcastSessionStatus: (sessionId, status) => this.broadcastSessionStatus(sessionId, status),
      emitAgentEvent: (sessionId, event) => this.emitAgentEvent(sessionId, event as SanitizedEvent),
      getActiveManaged: (sessionId) => this.getActiveManaged(sessionId) ?? undefined,
      findParentSession: (sessionId) =>
        this.coordinatorHandler.findParentSession(sessionId) ?? undefined,
      clients: this.clients,
      lastLspState: this.lastLspState,
      leafIds: this.leafIds,
      syncDelegateResolvers: this.coordinatorHandler
        .syncDelegateResolvers as AgentEventHandlerDeps["syncDelegateResolvers"],
      syncDelegateLastText: this.coordinatorHandler.syncDelegateLastText,
      subagentSyncChildren: this.coordinatorHandler.subagentSyncChildren,
      parentChildMap: this.coordinatorHandler.parentChildMap,
      delegateReplyCount: this.coordinatorHandler.delegateReplyCount,
      delegateCreatedAt: this.coordinatorHandler.delegateCreatedAt,
      delegateReplyMode: this.coordinatorHandler.delegateReplyMode,
      delegateReplyMetadata: this.coordinatorHandler.delegateReplyMetadata,
      delegateRepliedSessions: this.coordinatorHandler.delegateRepliedSessions,
      sendDelegateFallbackReply: (sessionId) =>
        this.coordinatorHandler.sendDelegateFallbackReply(sessionId),
    });
  }

  updateServer(server: RPCServer): void {
    this.servers.add(server);
  }

  removeServer(server: RPCServer): void {
    this.servers.delete(server);
  }

  serverCount(): number {
    return this.servers.size;
  }

  /** 壳模式能力缓存（sessionId → 最后已知良好的能力表）——探测失败/启动窗口期兜底，
   * 跨 client 重建存活（页面重载会重建 IonRpcClient，其实例级缓存会丢）。 */
  private channelCapabilitiesCache = new Map<string, Record<string, unknown>>();

  private async broadcastEvent(
    eventType: string,
    payload: unknown,
    metadata?: unknown,
  ): Promise<void> {
    if (process.env.PI_DEBUG_BROADCAST === "1") {
      log.info("[broadcast debug]", { eventType, servers: this.servers.size });
    }
    for (const server of this.servers) {
      try {
        await server.emitEvent(eventType, payload, metadata);
      } catch (err: unknown) {
        log.warn("broadcastEvent failed, removing server", {
          eventType,
          err: err instanceof Error ? err.message : String(err),
        });
        this.servers.delete(server);
      }
    }
  }

  private broadcastSessionStatus(sessionId: string, status: string): void {
    const managed = this.getActiveManaged(sessionId);
    const projectPath = managed?.info.projectPath ?? "";
    this.broadcastEvent(
      "agent.session_status_changed",
      { sessionId, projectPath, status },
      {},
    ).catch((err: unknown) => {
      log.warn("broadcastEvent(session.status_changed) error", {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private toRemoteSshStatus(
    runtime: ActiveRuntimeSelection,
    projectPath: string,
    status: NonNullable<RemoteSshStatus["status"]>,
    error?: string,
  ): RemoteSshStatus | null {
    if (runtime.kind === "local") return null;
    if (runtime.kind === "ssh-command") {
      return {
        enabled: true,
        configured: true,
        status,
        host: runtime.remoteProject.host,
        remoteCwd: runtime.remoteProject.remotePath,
        localCwd: projectPath,
        sshArgs: runtime.remoteProject.sshArgs,
        shell: runtime.remoteProject.shell,
        error,
      };
    }
    return {
      enabled: true,
      configured: true,
      status,
      host: runtime.target,
      remoteCwd: runtime.remoteCwd,
      localCwd: projectPath,
      sshArgs: buildRemoteChildSshArgs(runtime),
      shell: runtime.shell,
      error,
    };
  }

  private async resolveRemoteSshStatus(
    projectPath: string,
    status: NonNullable<RemoteSshStatus["status"]>,
    error?: string,
  ): Promise<RemoteSshStatus | null> {
    const runtime = await resolveActiveRuntimeSelection(projectPath);
    return this.toRemoteSshStatus(runtime, projectPath, status, error);
  }

  private broadcastRemoteSshConnection(
    sessionId: string,
    projectPath: string,
    status: RemoteSshStatus | null,
  ): void {
    if (!status) return;
    this.broadcastEvent(
      "agent.ssh_connection_changed",
      { sessionId, projectPath, status },
      {},
    ).catch((err: unknown) => {
      log.warn("broadcastEvent(agent.ssh_connection_changed) error", {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async start(
    sessionId: string,
    projectPath: string,
    sessionPath: string,
    options?: { forceNewProcess?: boolean; delegateParentSessionId?: string },
  ): Promise<AgentStartResult> {
    const inFlightStart = this._startPromises.get(sessionId);
    if (inFlightStart) {
      log.info("[start] joining in-flight session start", { sessionId });
      return inFlightStart;
    }

    // The in-flight promise MUST be registered synchronously, before
    // _runStart's first await. Registering it after an await (the old code
    // registered only after `await resolveRemoteSshStatus`) let two same-tick
    // agent.start calls both pass the in-flight check and double-spawn CLI
    // children for one session; the overwritten child became an orphan and
    // its event stream no longer matched the page's subscription.
    const startPromise = this._runStart(sessionId, projectPath, sessionPath, options);
    this._startPromises.set(sessionId, startPromise);
    try {
      return await startPromise;
    } finally {
      if (this._startPromises.get(sessionId) === startPromise) {
        this._startPromises.delete(sessionId);
      }
    }
  }

  private async _runStart(
    sessionId: string,
    projectPath: string,
    sessionPath: string,
    options?: { forceNewProcess?: boolean; delegateParentSessionId?: string },
  ): Promise<AgentStartResult> {
    const existing = this.clients.get(sessionId);
    const connectingStatus =
      existing?._activeSessionId === sessionId
        ? null
        : await this.resolveRemoteSshStatus(projectPath, "connecting").catch((err: unknown) => {
            log.warn("resolve remote ssh status failed before start", {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
            return null;
          });
    this.broadcastRemoteSshConnection(sessionId, projectPath, connectingStatus);

    const result = await startAgentClientOperation({
      sessionId,
      projectPath,
      sessionPath,
      startOptions: options,
      clients: this.clients,
      processByCwd: this.processByCwd,
      sessionPaths: this.sessionPaths,
      sessionProjectPaths: this.sessionProjectPaths,
      getPoolKey: (p) => this.getPoolKey(p),
      evictLRU: (k) => this.evictLRU(k),
      addToPool: (k, m) => this.addToPool(k, m),
      takeWarmProcess: (k, p) => takeWarmProcess(this.warmPool, k, p),
      // NOTE: createRpcClient's 4th parameter is excludeLsp, NOT a
      // restart-process flag. forceNewProcess callers (fork dialog,
      // coordinator delegates, subagent focus) therefore spawn WITHOUT LSP —
      // long-standing behavior, kept intentionally. It does not kill an
      // existing process; same-session dedup is handled by _startPromises.
      createRpcClient: (cliPath, cwd, sp) =>
        createRpcClient(cliPath, cwd, sp, options?.forceNewProcess === true),
      registerAgentChannels: (args) => registerAgentChannels(args),
      handleEvent: (sid, event) => this.handleEvent(sid, event),
      handleCoordinatorCall: (sid, data, channelName) =>
        this.handleCoordinatorCall(sid, data, channelName),
      broadcastSessionStatus: (sid, status) => this.broadcastSessionStatus(sid, status),
      drainPendingDelegates: () => {
        this._drainPendingDelegates();
      },
    }).catch(async (err: unknown) => {
      const errorStatus = connectingStatus
        ? {
            ...connectingStatus,
            status: "error" as const,
            error: err instanceof Error ? err.message : String(err),
          }
        : null;
      this.broadcastRemoteSshConnection(sessionId, projectPath, errorStatus);
      throw err;
    });
    // A start consumed (or lacked) a warm process — refill the pool in the
    // background so the next session start finds one ready.
    if (result.status === "started" && !options?.forceNewProcess) {
      this.preforkForProject(projectPath);
    }
    const persistedAgent = options?.delegateParentSessionId
      ? null
      : readPersistedSessionAgent(sessionPath);
    if (result.status === "started" && persistedAgent) {
      await this.switchAgent(sessionId, persistedAgent).catch((err: unknown) => {
        log.warn("[start] failed to restore persisted session agent", {
          sessionId,
          agent: persistedAgent,
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }
    const connectedStatus = connectingStatus
      ? { ...connectingStatus, status: "connected" as const, error: undefined }
      : null;
    this.broadcastRemoteSshConnection(sessionId, projectPath, connectedStatus);
    return result;
  }

  async send(sessionId: string, content: string, images?: ImageContent[]): Promise<boolean> {
    // Auto-fallback to steer when agent is already streaming.
    // This handles the race condition where the UI checks isStreaming (from
    // sessionStatusMap) as false but the managed client status has since
    // transitioned to "streaming" before sendPromptOperation runs.
    // See commit 83e14260f (sendPromptOperation guard) and 863de889 (regression).
    try {
      return await sendPromptOperation({
        sessionId,
        content,
        images,
        getActiveManaged: (sid) => this.getActiveManaged(sid),
        ensureManagedClient: (sid) => this.ensureManagedClient(sid),
        isClientAlive: (sid, m) => this.isClientAlive(sid, m),
        cleanupDeadClient: (sid, reason) => this.cleanupDeadClient(sid, reason),
        emitAgentEnd: (sid, reason) =>
          this.emitAgentEvent(
            sid,
            (reason ? { type: "agent_end", reason } : { type: "agent_end" }) as SanitizedEvent,
          ),
      });
    } catch (err) {
      if (err instanceof Error && err.message.includes("follow-up or steer")) {
        if (await this.waitForIdleAndRetryPrompt(sessionId, content, images)) {
          return true;
        }
        log.info("send: agent is streaming, falling back to steer", { sessionId });
        this.steer(sessionId, content, images);
        return true;
      }
      throw err;
    }
  }

  private async waitForIdleAndRetryPrompt(
    sessionId: string,
    content: string,
    images?: ImageContent[],
  ): Promise<boolean> {
    const managed = this.getActiveManaged(sessionId);
    const waitForIdle = (managed?.client as WaitForIdleClient | undefined)?.waitForIdle;
    if (!managed || typeof waitForIdle !== "function") return false;

    try {
      log.info("send: agent is streaming, waiting briefly for idle before steer fallback", {
        sessionId,
        status: managed.info.status,
      });
      await waitForIdle.call(managed.client, 8_000);
    } catch (waitErr: unknown) {
      log.warn("send: waitForIdle failed before steer fallback", {
        sessionId,
        err: waitErr instanceof Error ? waitErr.message : String(waitErr),
      });
      return false;
    }

    if (managed.info.status && managed.info.status !== "idle") {
      return false;
    }

    return sendPromptOperation({
      sessionId,
      content,
      images,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
      isClientAlive: (sid, m) => this.isClientAlive(sid, m),
      cleanupDeadClient: (sid, reason) => this.cleanupDeadClient(sid, reason),
      emitAgentEnd: (sid, reason) =>
        this.emitAgentEvent(
          sid,
          (reason ? { type: "agent_end", reason } : { type: "agent_end" }) as SanitizedEvent,
        ),
    });
  }

  steer(
    sessionId: string,
    content?: string,
    images?: ImageContent[],
    options?: { promote?: number; immediate?: boolean },
  ): boolean {
    return steerOperation({
      sessionId,
      content,
      images,
      promote: options?.promote,
      immediate: options?.immediate,
      // Pass the managed client directly. RpcClientAPI already satisfies
      // SteeringClientLike (it has both steer(string, images?) and
      // steer({text,images,promote,immediate}) overloads). Wrapping it in
      // an adapter object loses the `this` binding on RpcClient.steer(),
      // which calls this.send() internally — see commit 05d9bec7 regression.
      // Cast through unknown because ManagedClient and the local
      // ManagedSteeringLike shape used by steerOperation are structurally
      // compatible but not nominally typed.
      getActiveManaged: (sid) =>
        this.getActiveManaged(sid) as unknown as Parameters<
          typeof steerOperation
        >[0]["getActiveManaged"] extends () => infer R
          ? R
          : never,
    });
  }

  followUp(sessionId: string, content: string, images?: ImageContent[]): boolean {
    return followUpOperation({
      sessionId,
      content,
      images,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async abort(sessionId: string): Promise<boolean> {
    return abortOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      broadcastIdle: (sid) => this.broadcastSessionStatus(sid, "idle"),
      emitAgentEvent: (sid, event) => this.emitAgentEvent(sid, event),
    });
  }

  async setCwd(sessionId: string, cwd: string): Promise<boolean> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return false;
    await managed.client.setCwd(cwd).catch((err: unknown) => {
      log.warn("setCwd error", {
        sessionId,
        cwd,
        err: err instanceof Error ? err.message : String(err),
      });
    });
    return true;
  }

  respondUI(sessionId: string, requestId: string, response: Record<string, unknown>): boolean {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return false;

    managed.client.respondUI(requestId, response);
    return true;
  }

  async stop(sessionId: string, crashReason?: string): Promise<boolean> {
    const managed = this.getActiveManaged(sessionId);
    const projectPath = managed?.info.projectPath ?? this.sessionProjectPaths.get(sessionId);
    const stopped = await stopAgentClientOperation({
      sessionId,
      crashReason,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      clients: this.clients,
      parentChildMap: this.coordinatorHandler.parentChildMap,
      delegateCreatedAt: this.coordinatorHandler.delegateCreatedAt,
      delegateReplyCount: this.coordinatorHandler.delegateReplyCount,
      delegateReplyMetadata: this.coordinatorHandler.delegateReplyMetadata,
      delegateRepliedSessions: this.coordinatorHandler.delegateRepliedSessions,
      syncDelegateResolvers: this.coordinatorHandler.syncDelegateResolvers,
      subagentSyncChildren: this.coordinatorHandler.subagentSyncChildren,
      syncDelegateLastText: this.coordinatorHandler.syncDelegateLastText,
      leafIds: this.leafIds,
      getPoolKey: (cwd) => this.getPoolKey(cwd),
      removeFromPool: (k, m) => this.removeFromPool(k, m),
      stopChild: (sid) => this.stop(sid),
      emitAgentEvent: (sid, event) => this.emitAgentEvent(sid, event),
      deleteLspState: (sid) => this.lastLspState.delete(sid),
      clearSessionCache: (sid) => this.clearSessionCache(sid),
      reapChild: (managed) => this.reapManagedChild(managed),
    });

    if (stopped && projectPath) {
      const remoteStatus = await this.resolveRemoteSshStatus(
        projectPath,
        crashReason ? "error" : "disconnected",
        crashReason,
      ).catch((err: unknown) => {
        log.warn("resolve remote ssh status failed after stop", {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        return null;
      });
      this.broadcastRemoteSshConnection(sessionId, projectPath, remoteStatus);
    }

    return stopped;
  }

  /**
   * 进程退出（SIGTERM / SIGINT）时的统一收口：停掉全部活跃会话与预热池里的 CLI 子进程并兜底 reap，
   * 避免父 server 退出后留下孤儿 `pi` 进程占 CPU / 内存。
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const unique = new Set<ManagedClient>();
    for (const managed of this.clients.values()) unique.add(managed);
    for (const set of this.processByCwd.values()) {
      for (const managed of set) unique.add(managed);
    }
    for (const entries of this.warmPool.values()) {
      for (const entry of entries) unique.add(entry.managed);
    }
    this.clients.clear();
    this.processByCwd.clear();
    this.warmPool.clear();
    this.lastLspState.clear();
    this.leafIds.clear();

    await Promise.allSettled(
      [...unique].map(async (managed) => {
        try {
          managed.unsubscribe();
        } catch {
          // best effort
        }
        try {
          await managed.client.stop();
        } catch {
          // fall through to pid reap
        }
        await this.reapManagedChild(managed);
      }),
    );
  }

  getStatus(sessionId: string): { status: "idle" | "streaming" | "stopped"; pid?: number } {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return { status: "stopped" };
    return { status: managed.info.status };
  }

  /** remote-agent-child 会话的运行时选择；不是（本机 / ssh-command / 未知会话）就 null。 */
  private async resolveRemoteAgentChild(
    sessionId: string,
  ): Promise<{ runtime: Extract<ActiveRuntimeSelection, { kind: "remote-agent-child" }>; projectPath: string } | null> {
    const projectPath = this.sessionProjectPaths.get(sessionId);
    if (!projectPath) return null;
    const runtime = await resolveActiveRuntimeSelection(projectPath).catch(() => null);
    if (!runtime || runtime.kind !== "remote-agent-child") return null;
    return { runtime, projectPath };
  }

  /**
   * remote-agent-child 会话的远程连接状态，由本进程回答。不能问远端的 remote-ssh 扩展：它只认 ssh-command 的配置，
   * Standard SSH 下会答 {enabled:false, configured:false}，前端把它翻成 "disconnected" → 每个远程会话都挂着
   * "Remote connection lost"、输入框被锁（2026-12-01 xyz-mac 真机验收抓到）。返回 null = 调用方照旧走扩展 channel。
   */
  async getRemoteAgentChildStatus(sessionId: string): Promise<RemoteSshStatus | null> {
    const resolved = await this.resolveRemoteAgentChild(sessionId);
    if (!resolved) return null;
    const managed = this.getActiveManaged(sessionId);
    const snapshot = managed?.client.getProcessSnapshot();
    const alive = Boolean(snapshot && snapshot.exitCode === null && snapshot.pid !== undefined);
    return this.toRemoteSshStatus(resolved.runtime, resolved.projectPath, alive ? "connected" : "disconnected");
  }

  /**
   * remote-agent-child 的连接测试从本机跑（走 channel 会让远端机器去 ssh 自己的 hostname，必失败）。
   * 返回 null = 调用方照旧走扩展 channel。
   */
  async testRemoteAgentChildConnection(
    sessionId: string,
    params: { remoteCwd?: string; command?: string },
  ): Promise<{
    ok: boolean;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    error?: string;
    status: RemoteSshStatus;
  } | null> {
    const resolved = await this.resolveRemoteAgentChild(sessionId);
    if (!resolved) return null;
    const { runtime, projectPath } = resolved;
    const connected = this.toRemoteSshStatus(runtime, projectPath, "connected");
    if (!connected) return null;
    const remoteCwd = params.remoteCwd ?? runtime.remoteCwd;
    const command =
      params.command ?? `cd ${shQuote(remoteCwd)} && printf 'pi-agent-chat-ssh-ok\\n' && pwd`;
    try {
      const { stdout, stderr } = await execFileAsync(
        "ssh",
        [...buildRemoteChildSshArgs(runtime), runtime.target, `${runtime.shell} ${shQuote(command)}`],
        { timeout: 15_000, maxBuffer: 1024 * 1024 },
      );
      return { ok: true, exitCode: 0, stdout, stderr, status: connected };
    } catch (err) {
      const failure = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      const stderrText = (failure.stderr ?? "").trim();
      const message = stderrText.length > 0 ? stderrText : failure.message;
      return {
        ok: false,
        exitCode: typeof failure.code === "number" ? failure.code : null,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? failure.message,
        error: message,
        status: { ...connected, status: "disconnected", error: message },
      };
    }
  }

  batchGetSessionsStatus(
    sessionIds: string[],
  ): Array<{ sessionId: string; status: "idle" | "streaming" | "stopped" }> {
    return sessionIds.map((sid) => {
      const managed = this.getActiveManaged(sid);
      return { sessionId: sid, status: managed?.info.status ?? "stopped" };
    });
  }

  /**
   * Get the managed client for a session.
   * Each session now has its own dedicated CLI process.
   */
  private getActiveManaged(sessionId: string): ManagedClient | null {
    const managed = this.clients.get(sessionId);
    if (!managed) return null;
    if (managed._activeSessionId === sessionId) return managed;
    this.clients.delete(sessionId);
    return null;
  }

  /**
   * Ensure a managed client exists for the session.
   * If the managed client was GC'd, this rebuilds it from persisted
   * session/project metadata or a disk session scan.
   */
  private async ensureManagedClient(sessionId: string): Promise<ManagedClient | null> {
    return ensureManagedClientOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      sessionProjectPaths: this.sessionProjectPaths,
      sessionPaths: this.sessionPaths,
      findSessionById,
      start: (sid, projectPath, sessionPath) =>
        this.start(sid, projectPath, sessionPath, { forceNewProcess: false }),
    });
  }

  /**
   * Check if a managed client's CLI process is still alive.
   * Uses a lightweight getState() probe — if it fails, the CLI likely OOM'd or crashed.
   */
  private async isClientAlive(sessionId: string, managed: ManagedClient): Promise<boolean> {
    try {
      // getState is cheap (scalar properties only, no serialization of messages)
      await withTimeout(managed.client.getState(), 10_000, "getState");
      return true;
    } catch (probeErr: unknown) {
      log.warn("CLI health check failed, process likely dead", {
        sessionId,
        probeErr: probeErr instanceof Error ? probeErr.message : String(probeErr),
      });
      return false;
    }
  }

  /**
   * Clean up a dead CLI client. Called when an RPC call fails and the CLI
   * process is confirmed dead (OOM, crash, killed).
   */
  private cleanupDeadClient(sessionId: string, reason: string): void {
    log.warn("[cleanupDeadClient] CLI process is dead, cleaning up", { sessionId, reason });
    const shortReason = reason.includes("heap limit")
      ? "Out of memory (OOM)"
      : reason.includes("prompt failed")
        ? "Agent process crashed"
        : "Agent process died";
    this.stop(sessionId, shortReason);
  }

  private resolveSessionPath(sessionId: string): string {
    const managed = this.clients.get(sessionId);
    if (managed) return managed.info.sessionPath;
    return this.sessionPaths.get(sessionId) ?? "";
  }

  async getState(sessionId: string): Promise<{
    model?: {
      id: string;
      name?: string;
      api?: string;
      provider?: string;
      reasoning?: boolean;
      contextWindow: number;
      maxTokens: number;
    };
    thinkingLevel?: string;
    isStreaming: boolean;
    isCompacting: boolean;
    steeringMode?: string;
    followUpMode?: string;
    permissionMode?: string;
    messageCount: number;
    streamingMessage?: AssistantMessage;
    activeToolExecutions: Array<{
      toolCallId: string;
      toolName: string;
      args?: unknown;
      startedAt?: number;
    }>;
    pendingUIRequests?: ExtensionUIRequestEvent[];
  } | null> {
    let managed = this.getActiveManaged(sessionId);
    managed ??= await this.ensureManagedClient(sessionId);
    if (!managed) return null;

    try {
      const state = await withTimeout(managed.client.getState(), 10_000, "getState");
      const stateWithStreaming = state as typeof state & {
        streamingMessage?: AssistantMessage;
        activeToolExecutions?: Array<{
          toolCallId: string;
          toolName: string;
          args?: unknown;
          startedAt?: number;
        }>;
        pendingUIRequests?: ExtensionUIRequestEvent[];
      };
      const model = state.model;
      const stateAny = state as unknown as Record<string, unknown>;
      return {
        model: model
          ? {
              id: String(model.id ?? ""),
              name: model.name ? String(model.name) : undefined,
              api: stateAny.api ? String(stateAny.api) : undefined,
              provider: model.provider ? String(model.provider) : undefined,
              reasoning: Boolean(model.reasoning),
              contextWindow: Number(model.contextWindow ?? 0),
              maxTokens: Number(model.maxTokens ?? 0),
            }
          : undefined,
        thinkingLevel: state.thinkingLevel ? String(state.thinkingLevel) : undefined,
        isStreaming: Boolean(state.isStreaming),
        isCompacting: Boolean(state.isCompacting),
        steeringMode: stateAny.steeringMode ? String(stateAny.steeringMode) : undefined,
        followUpMode: stateAny.followUpMode ? String(stateAny.followUpMode) : undefined,
        permissionMode: stateAny.permissionMode ? String(stateAny.permissionMode) : undefined,
        messageCount: Number(state.messageCount ?? 0),
        streamingMessage: stateWithStreaming.streamingMessage,
        activeToolExecutions: stateWithStreaming.activeToolExecutions ?? [],
        // 上游 state 只报它自己的原生对话框；桥来源的（askUserQuestion / 权限确认）合并进来
        pendingUIRequests: mergePendingUiRequests(
          stateWithStreaming.pendingUIRequests,
          managed.client,
        ),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn("getState RPC failed, checking if CLI is alive", { sessionId, error: msg });
      if (!(await this.isClientAlive(sessionId, managed))) {
        this.cleanupDeadClient(sessionId, `getState failed: ${msg}`);
      }
      return null;
    }
  }

  async getCommands(
    sessionId: string,
  ): Promise<
    Array<{ name: string; description: string; source: "extension" | "prompt" | "skill" }>
  > {
    return getCommandsOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getSessionStats(sessionId: string): Promise<{
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
    toolCalls: number;
    totalMessages: number;
    userMessages?: number;
    assistantMessages?: number;
    toolResults?: number;
    contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  } | null> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return null;

    try {
      const stats = await withTimeout(managed.client.getSessionStats(), 10_000, "getSessionStats");
      if (!stats) return null;
      const tokens = stats.tokens;
      const cu = stats.contextUsage;
      return {
        tokens: {
          input: Number(tokens?.input ?? 0),
          output: Number(tokens?.output ?? 0),
          cacheRead: Number(tokens?.cacheRead ?? 0),
          cacheWrite: Number(tokens?.cacheWrite ?? 0),
          total: Number(tokens?.total ?? 0),
        },
        cost: Number(stats.cost ?? 0),
        toolCalls: Number(stats.toolCalls ?? 0),
        totalMessages: Number(stats.totalMessages ?? 0),
        userMessages: Number(stats.userMessages ?? 0),
        assistantMessages: Number(stats.assistantMessages ?? 0),
        toolResults: Number(stats.toolResults ?? 0),
        contextUsage: cu
          ? {
              tokens: cu.tokens,
              contextWindow: Number(cu.contextWindow ?? 0),
              percent: cu.percent,
            }
          : undefined,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn("getSessionStats failed, checking if CLI is alive", {
        sessionId,
        err: msg,
      });
      if (!(await this.isClientAlive(sessionId, managed))) {
        this.cleanupDeadClient(sessionId, `getSessionStats failed: ${msg}`);
      }
      return null;
    }
  }

  async getMessages(
    sessionId: string,
    sessionPath?: string,
  ): Promise<{
    messages: AgentMessageForUI[];
    customEntries: Array<{ id: string; customType: string; data: unknown; timestamp: number }>;
  }> {
    return this.messageReader.getMessages(sessionId, sessionPath);
  }

  /**
   * ion 后端消息源：ion 是唯一内容真相（app 侧 JSONL 只有 session 头）。
   * client 无实例（agent 未启动/host 不可达）或读取失败时返回 null，
   * 调用方回落 JSONL 路径（ion 模式下通常为空 —— 会话内容只在 ion 侧）。
   */
  private async readIonMessages(
    sessionId: string,
    read: (client: RpcClientInstance) => Promise<unknown>,
  ): Promise<{
    messages: AgentMessageForUI[];
    customEntries: Array<{ id: string; customType: string; data: unknown; timestamp: number }>;
    hasMore: boolean;
    totalCount: number;
    nextCursor: string | null;
  } | null> {
    if (config.agentBackend !== "ion") return null;
    const managed = this.getActiveManaged(sessionId);
    if (!managed?.client) return null;
    try {
      const ionResult = (await read(managed.client)) as {
        messages?: AgentMessageForUI[];
        customEntries?: Array<{ id: string; customType: string; data: unknown; timestamp: number }>;
        hasMore?: boolean;
        totalCount?: number;
        nextCursor?: string | null;
      };
      if (!ionResult) return null;
      return {
        messages: ionResult.messages ?? [],
        customEntries: ionResult.customEntries ?? [],
        hasMore: ionResult.hasMore ?? false,
        totalCount: ionResult.totalCount ?? (ionResult.messages ?? []).length,
        nextCursor: ionResult.nextCursor ?? null,
      };
    } catch (err: unknown) {
      log.warn("[ion messages] client read failed, falling back to JSONL", {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async getFullMessages(
    sessionId: string,
    sessionPath?: string,
    options?: { limit?: number; afterEntryId?: string; fromStart?: boolean },
  ): Promise<{
    messages: AgentMessageForUI[];
    customEntries: Array<{ id: string; customType: string; data: unknown; timestamp: number }>;
    hasMore: boolean;
    totalCount: number;
    nextCursor: string | null;
  }> {
    const ionResult = await this.readIonMessages(sessionId, (client) => client.getFullMessages());
    if (ionResult) return ionResult;
    return this.messageReader.getFullMessages(sessionId, sessionPath, options);
  }

  async getMessageNavPage(
    sessionId: string,
    sessionPath?: string,
    options?: {
      limit?: number;
      afterEntryId?: string;
      beforeEntryId?: string;
      fromStart?: boolean;
    },
  ): Promise<{
    messages: AgentMessageForUI[];
    hasMore: boolean;
    totalCount: number;
    nextCursor: string | null;
  }> {
    // ion 直读：游标分页（from:"head" 首 N 条 / limit 尾 N 条 + hasMore/nextCursor）
    const ionResult = await this.readIonMessages(sessionId, (client) =>
      (
        client as unknown as {
          getMessageNavPage: (o?: { from?: string; limit?: number }) => Promise<unknown>;
        }
      ).getMessageNavPage({ limit: options?.limit, from: options?.fromStart ? "head" : undefined }),
    );
    if (ionResult) {
      return {
        messages: ionResult.messages,
        hasMore: ionResult.hasMore,
        totalCount: ionResult.totalCount,
        nextCursor: ionResult.nextCursor,
      };
    }
    return getMessageNavPageOperation({
      sessionId,
      sessionPath,
      pagination: options,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      resolveSessionPath: (sid) => this.resolveSessionPath(sid),
      leafIds: this.leafIds,
      getSessionCache: (sid, resolvedSessionPath) => this.getSessionCache(sid, resolvedSessionPath),
      setSessionCache: (sid, resolvedSessionPath, data) =>
        this.setSessionCache(sid, resolvedSessionPath, data),
    });
  }

  async getFullMessagesAround(
    sessionId: string,
    sessionPath: string | undefined,
    options: { targetEntryId: string; before?: number; after?: number },
  ): Promise<{
    messages: AgentMessageForUI[];
    customEntries: Array<{ id: string; customType: string; data: unknown; timestamp: number }>;
    hasMoreBefore: boolean;
    hasMoreAfter: boolean;
    beforeCursor: string | null;
    afterCursor: string | null;
    targetFound: boolean;
    totalCount: number;
  }> {
    // ion 直读：无 entryId 定位游标，返回全量尾部窗口（targetFound 恒 true 由 client 保证）
    const ionResult = await this.readIonMessages(sessionId, (client) =>
      (
        client as unknown as {
          getFullMessagesAround: (o?: { targetEntryId?: string }) => Promise<unknown>;
        }
      ).getFullMessagesAround({ targetEntryId: options.targetEntryId }),
    );
    if (ionResult) {
      return {
        messages: ionResult.messages,
        customEntries: ionResult.customEntries,
        hasMoreBefore: false,
        hasMoreAfter: ionResult.hasMore,
        beforeCursor: null,
        afterCursor: null,
        targetFound: true,
        totalCount: ionResult.totalCount,
      };
    }
    return getFullMessagesAroundOperation({
      sessionId,
      sessionPath,
      targetEntryId: options.targetEntryId,
      before: options.before,
      after: options.after,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      resolveSessionPath: (sid) => this.resolveSessionPath(sid),
      leafIds: this.leafIds,
      getSessionCache: (sid, resolvedSessionPath) => this.getSessionCache(sid, resolvedSessionPath),
      setSessionCache: (sid, resolvedSessionPath, data) =>
        this.setSessionCache(sid, resolvedSessionPath, data),
    });
  }

  async getAvailableModels(
    sessionId: string,
  ): Promise<Array<{ provider: string; id: string; contextWindow: number; reasoning: boolean }>> {
    return getAvailableModelsOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
      isClientAlive: (sid, m) => this.isClientAlive(sid, m),
      cleanupDeadClient: (sid, reason) => this.cleanupDeadClient(sid, reason),
    });
  }

  async setModel(
    sessionId: string,
    provider: string,
    modelId: string,
  ): Promise<{ provider: string; id: string }> {
    return setModelOperation({
      sessionId,
      provider,
      modelId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
    });
  }

  async setModelFromName(
    sessionId: string,
    model: string,
    options: {
      parentSessionId?: string;
      projectPath?: string;
    } = {},
  ): Promise<{ provider: string; id: string }> {
    const resolved = await this.resolveModelName(model, {
      parentSessionId: options.parentSessionId ?? sessionId,
      projectPath:
        options.projectPath ??
        this.sessionProjectPaths.get(sessionId) ??
        this.getActiveManaged(sessionId)?.info.projectPath,
    });
    return this.setModel(sessionId, resolved.provider, resolved.modelId);
  }

  async resolveModelName(
    model: string,
    options: {
      parentSessionId: string;
      projectPath?: string;
    },
  ): Promise<{ provider: string; modelId: string }> {
    const trimmed = model.trim();
    if (!trimmed) {
      throw new Error("Model is empty");
    }

    if (trimmed.includes("/")) {
      return parseExplicitModelName(trimmed);
    }

    const normalizedAlias = trimmed.toLowerCase();
    if (isTierKey(normalizedAlias)) {
      const resolved = await this.resolveTierModel({
        tier: normalizedAlias,
        parentSessionId: options.parentSessionId,
      });
      if (resolved) return resolved;
      throw new Error(`Tier "${normalizedAlias}" is not configured`);
    }

    throw new Error(
      `Invalid model "${model}". Expected format: provider/modelId or tier alias (${TIER_KEYS.join(
        "/",
      )})`,
    );
  }

  private async resolveTierModel(options: {
    tier: TierKey;
    parentSessionId: string;
  }): Promise<{ provider: string; modelId: string } | null> {
    const runtimeConfig = await this.getTierModels(options.parentSessionId).catch(() => null);
    const runtimeModel = runtimeConfig?.models?.[options.tier];
    if (runtimeModel) {
      return parseTierModel(options.tier, runtimeModel);
    }

    return null;
  }

  async switchTier(
    sessionId: string,
    tier: TierKey,
  ): Promise<{ provider: string; id: string; tier: TierKey }> {
    const result = await switchTierOperation({
      tier,
      getTierModels: () => this.getTierModels(sessionId),
      setModel: (provider, modelId) => this.setModel(sessionId, provider, modelId),
    });
    // upstream 后端：档位选中态由 app 层持有（ion 由运行时/前端既有路径维护）
    if (this.useAppTierStore()) {
      await recordSessionTierSelection(sessionId, result.tier);
    }
    return result;
  }

  async cycleModel(sessionId: string): Promise<{
    model: { provider: string; id: string };
    thinkingLevel: string;
    isScoped: boolean;
  } | null> {
    return cycleModelOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
    });
  }

  async setThinkingLevel(sessionId: string, level: string): Promise<void> {
    return setThinkingLevelOperation({
      sessionId,
      level,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async cycleThinkingLevel(sessionId: string): Promise<{ level: string } | null> {
    return cycleThinkingLevelOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async compact(
    sessionId: string,
    customInstructions?: string,
  ): Promise<{ summary: string; tokensBefore: number }> {
    return compactOperation({
      sessionId,
      customInstructions,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async setAutoCompaction(sessionId: string, enabled: boolean): Promise<void> {
    return setAutoCompactionOperation({
      sessionId,
      enabled,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async setAutoRetry(sessionId: string, enabled: boolean): Promise<void> {
    return setAutoRetryOperation({
      sessionId,
      enabled,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async abortRetry(sessionId: string): Promise<void> {
    return abortRetryOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async setSteeringMode(sessionId: string, mode: string): Promise<void> {
    return setSteeringModeOperation({
      sessionId,
      mode,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async setFollowUpMode(sessionId: string, mode: string): Promise<void> {
    return setFollowUpModeOperation({
      sessionId,
      mode,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async setPermissionMode(sessionId: string, mode: string): Promise<{ mode: string }> {
    const result = await setPermissionModeOperation({
      sessionId,
      mode,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
    });
    const managed = this.clients.get(sessionId);
    if (managed) {
      managed.info.permissionMode = result.mode;
    }
    return result;
  }

  async getActiveTools(sessionId: string): Promise<{ toolNames: string[] }> {
    return getActiveToolsOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async setActiveTools(sessionId: string, toolNames: string[]): Promise<void> {
    return setActiveToolsOperation({
      sessionId,
      toolNames,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getQueue(sessionId: string): Promise<{ steering: string[]; followUp: string[] }> {
    return getQueueOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async clearQueue(
    sessionId: string,
    item?: { type: "steering" | "followUp"; index: number; text: string },
  ): Promise<{ steering: string[]; followUp: string[] }> {
    return clearQueueOperation({
      sessionId,
      item,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async promoteQueuedFollowUp(
    sessionId: string,
    item: { type: "followUp"; index: number; text: string },
  ): Promise<{ steering: string[]; followUp: string[] }> {
    return promoteQueuedFollowUpOperation({
      sessionId,
      item,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getExtensions(sessionId: string): Promise<{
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
    return getExtensionsOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  /**
   * 壳模式能力发现（见 ion-backend/capability.ts）：
   * ion 后端 = channel-map × 实际加载扩展；
   * upstream 后端（默认）= upstreamCapabilities()（零插件，channel 全关）。
   */
  async getChannelCapabilities(sessionId: string): Promise<Record<string, unknown>> {
    // 等 managed client 就位（最长 3s）——避免启动窗口期的"全不可用"假阴性被 UI 缓存
    let client = this.getActiveManaged(sessionId)?.client as
      | { getChannelCapabilities?: () => Promise<unknown> }
      | undefined;
    for (let i = 0; !client?.getChannelCapabilities && i < 15; i++) {
      await new Promise((r) => setTimeout(r, 200));
      client = this.getActiveManaged(sessionId)?.client as
        | { getChannelCapabilities?: () => Promise<unknown> }
        | undefined;
    }
    if (client?.getChannelCapabilities) {
      try {
        const result = (await client.getChannelCapabilities()) as Record<string, unknown>;
        const channels = result.channels as Record<string, { available?: boolean }> | undefined;
        // 只有探测到"至少一个可用"才写缓存——避免把启动窗口期的全关假阴性固化为已知良好
        if (channels && Object.values(channels).some((c) => c?.available)) {
          this.channelCapabilitiesCache.set(sessionId, result);
        }
        return result;
      } catch (err: unknown) {
        log.warn("[getChannelCapabilities] ion probe failed, serving last-known-good if any", {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const cached = this.channelCapabilitiesCache.get(sessionId);
    if (cached) return cached;
    log.warn("[getChannelCapabilities] no client & no cache, returning all-off", { sessionId });
    return ionCapabilities([]) as unknown as Record<string, unknown>;
  }

  async getSkills(sessionId: string): Promise<{
    skills: Array<{
      name: string;
      description: string;
      filePath: string;
      baseDir: string;
      disableModelInvocation: boolean;
    }>;
  }> {
    return getSkillsOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  /** 上下文文件（AGENTS.md / CLAUDE.md）：全局 + 项目向上逐级目录，按生效顺序；运行时真相经 `__host` 读取 */
  async getContextFiles(
    sessionId: string,
  ): Promise<{ files: ContextFile[]; agentDir: string; projectPath: string }> {
    const { files } = await getContextFilesOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
    const agentDir = getPiAgentDir();
    const projectPath = this.getProjectPathForSession(sessionId) ?? "";
    return {
      agentDir,
      projectPath,
      files: files.map((file) => ({
        ...file,
        scope: projectPath
          ? classifyContextFilePath(file.path, { agentDir, projectPath })
          : ("global" as const),
      })),
    };
  }

  /** 读一份运行时已加载的资源文件（上下文文件 / Agent 定义 / 技能 / 设置文件）；范围由 `__host` 把关 */
  async readResourceFile(sessionId: string, path: string): Promise<ResourceFile> {
    return readResourceFileOperation({
      sessionId,
      path,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async reload(sessionId: string): Promise<{ deferred: boolean }> {
    const managed = this.getActiveManaged(sessionId);
    // 运行时状态可能包含 broadcast 层的扩展值（compacting/retrying 等），用 string 视图比较
    const status = managed?.info?.status as string | undefined;
    // 流式中：不打断正在生成的回答，把 reload 挂起到回合边界
    // （本轮 agent_end 或下一轮发送前）自动执行——下一轮 LLM 调用即用新运行时。
    if (
      managed &&
      status &&
      (status === "streaming" || status === "compacting" || status === "retrying")
    ) {
      this.pendingReloadSessions.add(sessionId);
      log.info("reload: deferred until turn boundary", { sessionId, status });
      return { deferred: true };
    }

    await reloadOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
    return { deferred: false };
  }

  /** 在回合边界（agent_end 后短暂延迟，或下一轮发送前）执行挂起的 reload */
  async flushDeferredReload(sessionId: string): Promise<void> {
    if (!this.pendingReloadSessions.delete(sessionId)) return;
    log.info("executing deferred agent reload at turn boundary", { sessionId });
    try {
      await reloadOperation({
        sessionId,
        getActiveManaged: (sid) => this.getActiveManaged(sid),
      });
    } catch (err: unknown) {
      log.warn("deferred agent reload failed", {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async getTools(
    sessionId: string,
  ): Promise<{ tools: Array<{ name: string; label: string; description: string }> }> {
    return getToolsOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getMcpServers(sessionId: string): Promise<{ servers: McpServerInfo[] }> {
    return getMcpServersOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async toggleMcpServer(
    sessionId: string,
    name: string,
    enabled: boolean,
  ): Promise<{ success: boolean; error?: string }> {
    return toggleMcpServerOperation({
      sessionId,
      name,
      enabled,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async restartMcpServer(
    sessionId: string,
    name: string,
  ): Promise<{ success: boolean; error?: string }> {
    return restartMcpServerOperation({
      sessionId,
      name,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getContextUsage(
    sessionId: string,
  ): Promise<{ tokens: number | null; contextWindow: number; percent: number | null }> {
    return getContextUsageOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
      isClientAlive: async (sid, managed) => this.isClientAlive(sid, managed),
      cleanupDeadClient: (sid, reason) => this.cleanupDeadClient(sid, reason),
    });
  }

  /**
   * 档位后端分流（唯一谓词，getTierModels / setTierModels / setGlobalTierModels /
   * switchTier 都经这里分叉）：ion → 档位映射仍归 ion 运行时（运行时自己持有映射、
   * 读写缓存失效见 ion-rpc-client）；upstream（默认）→ app 层 tier-model-store
   * （<PI_APP_CONFIG_DIR>/config.json）。
   */
  private useAppTierStore(): boolean {
    return config.agentBackend !== "ion";
  }

  private appTierSessionPath(sessionId: string): string | undefined {
    return this.getSessionPath(sessionId) || undefined;
  }

  async getTierModels(sessionId: string): Promise<{ models: Record<string, string> }> {
    if (!this.useAppTierStore()) {
      return getTierModelsOperation({
        sessionId,
        getActiveManaged: (sid) => this.getActiveManaged(sid),
        ensureManagedClient: (sid) => this.ensureManagedClient(sid),
      });
    }
    const models = await getEffectiveTierModels(sessionId, this.appTierSessionPath(sessionId));
    return { models: { ...models } };
  }

  async setTierModels(sessionId: string, models: Record<string, string>): Promise<{ ok: boolean }> {
    if (!this.useAppTierStore()) {
      return setTierModelsOperation({
        sessionId,
        models,
        getActiveManaged: (sid) => this.getActiveManaged(sid),
      });
    }
    await saveSessionTierModels(sessionId, models, {
      sessionPath: this.appTierSessionPath(sessionId),
    });
    return { ok: true };
  }

  /**
   * 全局默认档位读取（全局设置面板 / 前端 globalDefaults 水化）。
   * upstream 后端返回纯全局默认（不含会话覆盖，避免把覆盖值误记成全局）；
   * ion 后端保持原运行时读取路径。
   */
  async getGlobalTierModels(sessionId?: string): Promise<{ models: Record<string, string> }> {
    if (!this.useAppTierStore()) {
      if (!sessionId) return { models: {} };
      return getTierModelsOperation({
        sessionId,
        getActiveManaged: (sid) => this.getActiveManaged(sid),
        ensureManagedClient: (sid) => this.ensureManagedClient(sid),
      });
    }
    const models = await getGlobalTierModelDefaults();
    return { models: { ...models } };
  }

  /**
   * 全局设置面板的档位保存。upstream 后端直接写 app 层全局默认；
   * ion 后端保持原运行时路径（档位映射归 ion 运行时）。
   */
  async setGlobalTierModels(
    sessionId: string | undefined,
    models: Record<string, string>,
  ): Promise<{ ok: boolean }> {
    if (!this.useAppTierStore()) {
      if (!sessionId) return { ok: false };
      return setTierModelsOperation({
        sessionId,
        models,
        getActiveManaged: (sid) => this.getActiveManaged(sid),
      });
    }
    await setGlobalTierModelDefaults(models);
    return { ok: true };
  }

  async getAgents(sessionId: string): Promise<{
    agents: Array<{
      name: string;
      description?: string;
      tier?: string;
      tools?: string[];
      permissionMode?: string;
      source: string;
      filePath: string;
      color?: string;
      avatar?: { type: "emoji"; value: string } | { type: "image"; src: string };
    }>;
  }> {
    return getAgentsOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
    });
  }

  async switchAgent(
    sessionId: string,
    agentName: string,
  ): Promise<{
    agentName: string;
    tools: string[];
    tier?: string;
    thinkingLevel?: string;
  }> {
    return switchAgentOperation({
      sessionId,
      agentName,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
    });
  }

  async getCurrentAgent(sessionId: string): Promise<{ agentName: string | null }> {
    return getCurrentAgentOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
    });
  }

  async getAgentDetail(sessionId: string, agentName: string) {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) throw new Error("Client not found");
    return managed.client.getAgentDetail(agentName);
  }

  async getAllTools(sessionId: string) {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) throw new Error("Client not found");
    return managed.client.getAllTools();
  }

  async getSystemPrompt(sessionId: string) {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) throw new Error(`No client for session ${sessionId}`);
    return managed.client.getSystemPrompt();
  }

  async getLatestAgentChange(sessionId: string) {
    return getLatestAgentChangeOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
      ensureManagedClient: (sid) => this.ensureManagedClient(sid),
    });
  }

  async getSettings(sessionId: string, scope?: string): Promise<Record<string, unknown>> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return {};
    return managed.client
      .getSettings(scope as "global" | "project" | undefined)
      .then((s) => s as unknown as Record<string, unknown>)
      .catch((err: unknown) => {
        log.warn("getSettings error", {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        return {};
      });
  }

  async setSettings(
    sessionId: string,
    settings: Record<string, unknown>,
    scope?: string,
  ): Promise<void> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return;
    await managed.client
      .setSettings(settings, scope as "global" | "project" | undefined)
      .catch((err: unknown) => {
        log.warn("setSettings error", {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      });
  }

  async setSessionName(sessionId: string, name: string): Promise<void> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return;
    const projectPath = managed.info.projectPath;
    await managed.client.setSessionName(name).catch((err: unknown) => {
      log.warn("setSessionName error", {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
    this.broadcastEvent(
      "agent.session_renamed",
      { sessionId, projectPath, newName: name },
      {},
    ).catch((err: unknown) => {
      log.warn("broadcastEvent(session_renamed) error", {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async getLastAssistantText(sessionId: string): Promise<{ text: string | null }> {
    return getLastAssistantTextOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getForkMessages(
    sessionId: string,
  ): Promise<{ messages: Array<{ entryId: string; text: string }> }> {
    return getForkMessagesOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async deleteEntries(sessionId: string, targetIds: string[]): Promise<{ entryId: string }> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) {
      throw new Error("Client not found");
    }
    return managed.client.deleteEntries(targetIds);
  }

  async summarizeEntries(
    sessionId: string,
    targetIds: string[],
    options?: { summary?: string; model?: string },
  ): Promise<{ entryId: string }> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) {
      throw new Error("Client not found");
    }
    return managed.client.summarizeEntries(targetIds, options);
  }

  async fork(
    sessionId: string,
    entryId: string,
    options?: { position?: "before" | "at" },
  ): Promise<{
    text: string;
    cancelled: boolean;
    newSessionFile?: string;
    newSessionId?: string;
  }> {
    return forkOperation({
      sessionId,
      entryId,
      forkOptions: options,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async navigateTree(
    sessionId: string,
    targetId: string,
    options?: { summarize?: boolean; skipFiles?: boolean },
  ): Promise<{ cancelled: boolean; reason?: string }> {
    return this.messageReader.navigateTree(sessionId, targetId, options);
  }

  async previewRollback(
    sessionId: string,
    targetId: string,
  ): Promise<{ restored: string[]; deleted: string[] }> {
    return previewRollbackOperation({
      sessionId,
      targetId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getModifiedFiles(
    sessionId: string,
    fromEntryId?: string,
    toEntryId?: string,
    toUserMsgEntryId?: string,
  ): Promise<{
    files: Array<{
      path: string;
      status: "added" | "modified" | "deleted";
      turnIndex: number;
      entryId: string;
    }>;
    resolvedFromEntryId: string | null;
    targetTreeHash?: string | null;
  }> {
    return getModifiedFilesOperation({
      sessionId,
      fromEntryId,
      toEntryId,
      toUserMsgEntryId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getFileDiff(
    sessionId: string,
    filePath: string,
    fromHash?: string,
    toHash?: string,
  ): Promise<{
    path: string;
    oldContent: string | null;
    newContent: string | null;
    unifiedDiff: string;
  } | null> {
    return getFileDiffOperation({
      sessionId,
      filePath,
      fromHash,
      toHash,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getBatchDiffs(
    sessionId: string,
    fromEntryId?: string,
    toEntryId?: string,
  ): Promise<{
    files: Array<{
      path: string;
      status: "added" | "modified" | "deleted";
      diff: {
        path: string;
        oldContent: string | null;
        newContent: string | null;
        unifiedDiff: string;
      } | null;
    }>;
    summary: { totalFiles: number; added: number; modified: number; deleted: number };
  }> {
    return getBatchDiffsOperation({
      sessionId,
      fromEntryId,
      toEntryId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async getTree(sessionId: string): Promise<{ entries: TreeEntry[]; leafId?: string | null }> {
    return this.messageReader.getTree(sessionId);
  }

  async restoreFilesFromSnapshot(
    sessionId: string,
    snapshotTreeHash: string,
    files?: string[],
  ): Promise<string[]> {
    return restoreFilesFromSnapshotOperation({
      sessionId,
      snapshotTreeHash,
      files,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async clone(sessionId: string): Promise<{ cancelled: boolean }> {
    return cloneOperation({
      sessionId,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async newSession(sessionId: string, parentSession?: string): Promise<{ cancelled: boolean }> {
    return newSessionOperation({
      sessionId,
      parentSession,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  async exportHtml(sessionId: string, outputPath?: string): Promise<{ path: string }> {
    return exportHtmlOperation({
      sessionId,
      outputPath,
      getActiveManaged: (sid) => this.getActiveManaged(sid),
    });
  }

  sendChannelData(sessionId: string, channelName: string, data: unknown): void {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return;
    const ch = managed.client.channel(channelName);
    ch.send(data);
  }

  callChannel<CN extends keyof ChannelTypeRegistry, MN extends ChannelMethodKeys<CN>>(
    sessionId: string,
    channelName: CN,
    method: MN,
    params: ChannelMethodParams<CN, MN>,
  ): Promise<ChannelMethodReturn<CN, MN>>;

  callChannel(
    sessionId: string,
    channelName: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown>;

  async callChannel(
    sessionId: string,
    channelName: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    let managed = this.getActiveManaged(sessionId);
    if (!managed) {
      // Wait up to 1.6s for agent process to finish starting (spawn takes ~1.5s)
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 200));
        managed = this.getActiveManaged(sessionId);
        if (managed) break;
      }
    }
    managed ??= await this.ensureManagedClient(sessionId);
    if (!managed) throw new Error("Client not found");
    const ch = managed.client.channel(channelName);
    return ch.call(method, params);
  }

  private handleEvent(sessionId: string, event: AgentEvent): void {
    this.eventHandler.handleEvent(sessionId, event);
  }

  private async handleCoordinatorCall(
    sessionId: string,
    data: unknown,
    channelName: string,
  ): Promise<void> {
    return this.coordinatorHandler.handleCoordinatorCall(sessionId, data, channelName);
  }

  private async emitAgentEvent(sessionId: string, event: SanitizedEvent): Promise<void> {
    await this.broadcastEvent("agent.event", { sessionId, event }, { sessionId });
  }

  async sendChannelMessage(
    sessionId: string,
    channelName: string,
    data: unknown,
  ): Promise<unknown> {
    const managed = this.getActiveManaged(sessionId);
    if (!managed) return null;
    try {
      const ch = managed.client.channel(channelName);
      return await ch.invoke(data);
    } catch (err: unknown) {
      log.warn("sendChannelMessage failed", {
        sessionId,
        channelName,
        err: (err as Error).message,
      });
      return null;
    }
  }

  hasSession(sessionId: string): boolean {
    const managed = this.getActiveManaged(sessionId);
    return managed !== null;
  }

  getProjectPath(sessionId: string): string | undefined {
    const managed = this.getActiveManaged(sessionId);
    return managed?.info?.projectPath;
  }

  getProjectPathForSession(sessionId: string): string | undefined {
    const managed = this.getActiveManaged(sessionId);
    return managed?.info?.projectPath ?? this.sessionProjectPaths.get(sessionId);
  }

  getSessionPath(sessionId: string): string {
    const managed = this.getActiveManaged(sessionId);
    if (managed) return managed.info.sessionPath;
    return this.sessionPaths.get(sessionId) ?? "";
  }

  getCachedLspState(
    sessionId: string,
  ): { state: string; servers: unknown[]; mode?: string } | undefined {
    return this.lastLspState.get(sessionId);
  }
}
