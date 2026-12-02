/**
 * RuntimeClientAPI —— app 自己的运行时客户端接缝。
 *
 * 背景：app 曾直接 import fork 包（@dyyz1993 scope 的 pi-coding-agent 0.78）的 `RpcClientAPI`
 * 类型。本文件把这条接缝收口为 app 自有接口：
 *  - 基础面 = fork 0.78 RpcClient 类的公开方法面（fork `RpcClientAPI =
 *    Pick<RpcClient, keyof RpcClient>` 的同型转写；上游 1.6.1 没有导出
 *    RpcClientAPI，只有具体类 RpcClient，且缺 fork 独有的大多数命令）；
 *  - 额外面 = app 在接缝上实际调用、fork 类面上没有的方法
 *    （getChannelCapabilities / getMessageNavPage / getFullMessagesAround）。
 *
 * 实现方：
 *  - upstream 后端（默认）：UpstreamRpcClient implements RuntimeClientAPI（fork-only
 *    方法显式抛 not implemented）；
 *  - ion 后端：ion-rpc-client.ts 以本接口为目标类型（fork 时代的沙箱
 *    sandbox-rpc-client.ts 已移除）。
 *
 * 声明来源：fork 0.78 `dist/modes/rpc/rpc-client.d.ts`、`rpc-client-types.d.ts`、
 * `rpc-types.d.ts`。上游差异（行为级）不在本文件处理——由 UpstreamRpcClient
 * 的映射层（upstream-backend）负责归一化成 fork 形状。
 */
import type { Api, Model } from "./protocol";
import type { Channel, RpcContextUsage, RpcSessionState, SessionStats } from "./protocol";
import type { CompactionResult, ThinkingLevel } from "./protocol";
import type { AgentMessage, AppAgentEvent, ImageContent } from "./protocol";
import type { TreeEntry } from "../modules/agent";

// ── 请求/响应 ─────────────────────────────────────────────────────

/**
 * rawSend 的命令体。fork 的 RpcCommand 是按命令名收窄的 union；上游还有
 * fork 没有的命令（get_entries 等），接缝两侧都可能发，所以这里放宽为
 * `{type: string} & Record<string, unknown>`，由各后端自己校验命令名。
 */
export type RpcCommandBody = { id?: string; type: string } & Record<string, unknown>;

/** rawSend 的返回（fork 的 RpcResponse 是按命令收窄的 union，接缝上放宽）。 */
export interface RpcResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

// ── 历史读取辅助（fork rpc-client.d.ts）────────────────────────────

/** getFullMessages 返回的单条消息：AgentMessage + 树 entryId。 */
export type RpcAgentMessage = AgentMessage & { entryId?: string };

export interface RpcCustomEntry {
  id: string;
  customType: string;
  data: unknown;
  timestamp: number;
}

export interface RpcCompactionEntry {
  id: string;
  summary: string;
  tokensBefore: number | undefined;
  timestamp: number;
}

/**
 * type 别名（而非 interface）：upstream 适配层把 Record<string, unknown> 断言成
 * 本类型，type 别名才有隐式索引签名可比性（interface 没有）。
 */
export type FullMessagesResult = {
  messages: RpcAgentMessage[];
  hasMore: boolean;
  totalCount: number;
  nextCursor: string | null;
  tree: {
    entries: TreeEntry[];
    leafId: string | null;
  };
  customEntries: RpcCustomEntry[];
  compactionEntries: RpcCompactionEntry[];
};

export interface TreeWithLeaf {
  entries: TreeEntry[];
  leafId: string | null;
}

export interface RollbackPreviewResult {
  restored: string[];
  deleted: string[];
  skipped: string[];
  dirty: string[];
  forceRestored: string[];
}

export interface ModifiedFilesResult {
  files: Array<{
    path: string;
    status: "added" | "modified" | "deleted";
    turnIndex: number;
    entryId: string;
  }>;
  resolvedFromEntryId: string | null;
  targetTreeHash?: string | null;
}

export interface FileDiffResult {
  path: string;
  oldContent: string | null;
  newContent: string | null;
  unifiedDiff: string;
}

export interface BatchDiffResult {
  files: Array<{
    path: string;
    status: "added" | "modified" | "deleted";
    diff: FileDiffResult | null;
  }>;
  summary: {
    totalFiles: number;
    added: number;
    modified: number;
    deleted: number;
  };
}

export interface FileHistoryResult {
  history: Array<{
    entryId: string;
    turnIndex: number;
    timestamp: string;
    status: "added" | "modified" | "deleted";
    snapshotHash: string;
    previousHash: string | null;
  }>;
}

// ── 会话操作辅助（fork rpc-client-types.d.ts）──────────────────────

export interface ForkResult {
  text: string;
  cancelled: boolean;
}

export interface ForkMessage {
  entryId: string;
  text: string;
}

export interface SessionOperationResult {
  cancelled: boolean;
}

/** cycleModel 的返回（fork agent-session.ModelCycleResult；fork 类面返回窄的 model 头）。 */
export interface ModelCycleResult {
  model:
    | Model<Api>
    | {
        provider: string;
        id: string;
      };
  thinkingLevel: ThinkingLevel;
  isScoped: boolean;
}

export interface SystemPromptResult {
  systemPrompt: string;
  appendSystemPrompt: string[];
}

export interface QueueState {
  steering: string[];
  followUp: string[];
}

export interface QueueItemRef {
  type: "steering" | "followUp";
  index: number;
  text: string;
}

export interface FollowUpQueueItemRef {
  type: "followUp";
  index: number;
  text: string;
}

export interface AgentsFile {
  path: string;
  content: string;
}

/** `__host read_resource_file` 的返回：运行时已加载的一份资源文件（AGENTS.md / Agent 定义 / 技能 / 设置） */
export interface ResourceFile {
  /** realpath 之后的路径 */
  path: string;
  content: string;
  size: number;
}

/** appendSystemEvent 的事件类型（fork session-manager.SystemEventType）。 */
export type SystemEventType =
  | "model_changed"
  | "agent_changed"
  | "cwd_changed"
  | "worktree_entered"
  | "worktree_exited"
  | "approval_mode_changed"
  | "extension_toggled"
  | "skill_toggled";

// ── extension 面板类型（fork rpc-types.d.ts）──────────────────────

/** fork 的资源来源元信息（skills/extensions/tools/commands 共用）。 */
export interface SourceInfo {
  // fork 的 SourceInfo 形状随资源类型变化，接缝消费方一律当作透传数据；
  // 如需精确字段，按 fork dist/core/source-info.d.ts 补全。
  [key: string]: unknown;
}

export interface RpcSlashCommand {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo: SourceInfo;
}

export interface RpcSkill {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  sourceInfo: SourceInfo;
  disableModelInvocation: boolean;
}

export interface RpcExtension {
  path: string;
  resolvedPath: string;
  sourceInfo: SourceInfo;
  toolNames: string[];
  commandNames: string[];
  channelNames: string[];
  eventNames: string[];
  permissionProviderNames: string[];
}

export interface RpcTool {
  name: string;
  label: string;
  description: string;
  sourceInfo: SourceInfo;
}

export interface RpcAllTool {
  name: string;
  description: string;
  sourceInfo: SourceInfo;
}

export interface RpcExtensionFlag {
  name: string;
  description?: string;
  type: "boolean" | "string";
  default?: boolean | string;
  extensionPath: string;
}

export interface RpcAgentSummary {
  name: string;
  description: string;
  tier?: string;
  tools?: string[];
  disallowedTools?: string[];
  permissionMode?: string;
  source: string;
  filePath: string;
  color?: string;
  avatar?: { type: "emoji"; value: string } | { type: "image"; src: string };
}

export interface RpcMcpServerTool {
  originalName: string;
  fullName: string;
  description: string;
}

export interface RpcMcpServer {
  name: string;
  status: "connecting" | "connected" | "error" | "disconnected";
  error?: string;
  tools: RpcMcpServerTool[];
  scope: "global" | "project";
  disabled?: boolean;
}

/** getAgentDetail 的返回（fork agent-types.AgentConfig；hooks/permissions 放宽）。 */
export interface AgentConfig {
  name: string;
  description: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  systemPrompt: string;
  source: "builtin" | "plugin" | "user" | "project" | "flag" | "policy";
  filePath: string;
  permissionMode?: string;
  permissionProfile?: string;
  maxTurns?: number;
  effort?: string;
  color?: "red" | "blue" | "green" | "yellow" | "purple" | "orange";
  background?: boolean;
  memory?: "user" | "project" | "local";
  isolation?: "worktree" | "remote";
  initialPrompt?: string;
  skills?: string[];
  hooks?: Record<string, unknown>;
  variables?: Record<string, string>;
  tier?: "fast" | "pro" | "max";
  thinkingLevel?: string;
  mode?: "primary" | "subagent" | "all";
  hidden?: boolean;
  paths?: { write?: string[]; read?: string[] };
  avatar?: { type: "emoji"; value: string } | { type: "image"; src: string };
}

/** bash() 的返回（fork bash-executor.BashResult；上游多一个可选 fullOutputError）。 */
export interface BashResult {
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  fullOutputError?: string;
}

// ── Settings（fork settings-manager.Settings）─────────────────────
// 上游 1.6.1 没有导出 Settings 类型。app 的 RPC 契约把它当
// Record<string, unknown>，这里保留 fork 形状给接缝方法用。

export interface SettingsCompaction {
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
  thresholdPercent?: number;
}

export interface SettingsBranchSummary {
  reserveTokens?: number;
  skipPrompt?: boolean;
}

export interface SettingsProviderRetry {
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
}

export interface SettingsRetry {
  enabled?: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  provider?: SettingsProviderRetry;
}

export interface SettingsTerminal {
  showImages?: boolean;
  imageWidthCells?: number;
  clearOnShrink?: boolean;
  showTerminalProgress?: boolean;
}

export interface SettingsImages {
  autoResize?: boolean;
  blockImages?: boolean;
}

export interface SettingsThinkingBudgets {
  minimal?: number;
  low?: number;
  medium?: number;
  high?: number;
}

export interface SettingsMarkdown {
  codeBlockIndent?: string;
}

export interface SettingsWarnings {
  anthropicExtraUsage?: boolean;
}

export type SettingsPackageSource =
  | string
  | {
      source: string;
      extensions?: string[];
      skills?: string[];
      prompts?: string[];
      themes?: string[];
    };

export interface Settings {
  lastChangelogVersion?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  transport?: string;
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  theme?: string;
  compaction?: SettingsCompaction;
  branchSummary?: SettingsBranchSummary;
  retry?: SettingsRetry;
  hideThinkingBlock?: boolean;
  shellPath?: string;
  quietStartup?: boolean;
  defaultProjectTrust?: "ask" | "always" | "never";
  shellCommandPrefix?: string;
  npmCommand?: string[];
  collapseChangelog?: boolean;
  enableInstallTelemetry?: boolean;
  enableAnalytics?: boolean;
  trackingId?: string;
  packages?: SettingsPackageSource[];
  extensions?: string[];
  skills?: string[];
  prompts?: string[];
  themes?: string[];
  enableSkillCommands?: boolean;
  terminal?: SettingsTerminal;
  images?: SettingsImages;
  enabledModels?: string[];
  doubleEscapeAction?: "fork" | "tree" | "none";
  treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all";
  thinkingBudgets?: SettingsThinkingBudgets;
  editorPaddingX?: number;
  autocompleteMaxVisible?: number;
  showHardwareCursor?: boolean;
  markdown?: SettingsMarkdown;
  warnings?: SettingsWarnings;
  sessionDir?: string;
  httpIdleTimeoutMs?: number;
  websocketConnectTimeoutMs?: number;
  tierModels?: Record<string, string>;
  mcp?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
}

// ── Channel 契约注册表（fork channel-registry.d.ts）───────────────
// fork 的 ChannelTypeRegistry 把 channel 名映射到 fork extension 的精确契约；
// 上游没有 channel 系统。app 的 callChannel 泛型只用于重载分派，所有调用点
// 都显式标注/cast 返回值，因此这里保留 9 个 fork channel 键名，契约值放宽
// 为 ChannelContract 基础形状（bash/lsp/learning/remote-ssh 的精确契约在
// fork dist/extensions/*/contract.d.ts，需要时再补全）。

export interface ChannelContract {
  methods?: Record<string, { params: unknown; return: unknown }>;
  events?: Record<string, unknown>;
}

export interface ChannelTypeRegistry {
  bash: ChannelContract;
  todo: ChannelContract;
  lsp: ChannelContract;
  learning: ChannelContract;
  subagent: ChannelContract;
  coordinator: ChannelContract;
  "rules-engine": ChannelContract;
  goal: ChannelContract;
  "remote-ssh": ChannelContract;
  /** run-resume 扩展：status / continue / autoResume（见 run-resume-types.ts）。 */
  resume: ChannelContract;
}

// ── RuntimeClientAPI ──────────────────────────────────────────────

/**
 * app 运行时客户端接缝。方法签名与 fork 0.78 RpcClient 类面一致
 * （app 的消费代码按这套签名编写；UpstreamRpcClient 负责把上游协议
 * 归一化到这套签名）。
 */
export interface RuntimeClientAPI {
  // ── 生命周期 ──
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: AppAgentEvent) => void): () => void;
  getStderr(): string;
  getStdout(): string;
  getProcessSnapshot(): {
    pid?: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  };
  /**
   * 等 `__host` 控制通道注册上来（进程冷起时 `_host` 扩展还在加载；bridge 已关 / 超时 → false）。
   * 没有 bridge 的实现可以不提供——调用方按可选方法处理。
   */
  waitForHostChannel?(timeoutMs: number): Promise<boolean>;

  // ── 消息/中断 ──
  prompt(message: string, images?: ImageContent[]): Promise<void>;
  steer(message: string, images?: ImageContent[]): Promise<void>;
  steer(options: {
    text?: string;
    images?: ImageContent[];
    promote?: number;
    immediate?: boolean;
  }): Promise<void>;
  followUp(message: string, images?: ImageContent[]): Promise<void>;
  abort(): Promise<void>;
  /**
   * 从停止处继续运行。上游后端经 run-resume 扩展的 `resume` channel 实现
   * （在现有上下文上拉起一轮，并写一条可见的续跑标记）；扩展未加载时抛错。
   */
  continue(): Promise<void>;

  // ── 会话生命周期 ──
  newSession(parentSession?: string): Promise<SessionOperationResult>;
  switchSession(sessionPath: string): Promise<SessionOperationResult>;
  clone(): Promise<SessionOperationResult>;
  fork(
    entryId: string,
    options?: {
      position?: "before" | "at";
    },
  ): Promise<ForkResult>;
  copyFork(
    entryId: string,
    options?: {
      compact?: boolean;
    },
  ): Promise<{
    newSessionFile?: string;
    newSessionId?: string;
  }>;
  navigateTree(
    targetId: string,
    options?: {
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
      skipFiles?: boolean;
    },
  ): Promise<
    SessionOperationResult & {
      editorText?: string;
      newLeafId: string | null;
      reason?: string;
    }
  >;
  previewRollback(targetId: string): Promise<RollbackPreviewResult>;
  deleteEntries(targetIds: string[]): Promise<{
    entryId: string;
  }>;
  summarizeEntries(
    targetIds: string[],
    options?: {
      summary?: string;
      model?: string;
    },
  ): Promise<{
    entryId: string;
  }>;
  setCwd(cwd: string): Promise<SessionOperationResult>;
  setSessionName(name: string): Promise<void>;

  // ── 状态/模型/thinking ──
  getState(): Promise<RpcSessionState>;
  setModel(
    provider: string,
    modelId: string,
  ): Promise<{
    provider: string;
    id: string;
  }>;
  cycleModel(): Promise<ModelCycleResult | null>;
  getAvailableModels(): Promise<
    Array<{
      provider: string;
      id: string;
      name?: string;
      contextWindow: number;
      reasoning: boolean;
      input?: ("text" | "image")[];
    }>
  >;
  getTierModels(): Promise<Record<string, string>>;
  setTierModels(models: { fast?: string; pro?: string; max?: string }): Promise<void>;
  setThinkingLevel(level: ThinkingLevel): Promise<void>;
  cycleThinkingLevel(): Promise<{
    level: ThinkingLevel;
  } | null>;
  setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void>;
  setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void>;
  setAutoCompaction(enabled: boolean): Promise<void>;
  setAutoRetry(enabled: boolean): Promise<void>;
  abortRetry(): Promise<void>;
  setPermissionMode(mode: string): Promise<{
    mode: string;
  }>;

  // ── 上下文/统计 ──
  compact(customInstructions?: string, timeoutMs?: number): Promise<CompactionResult>;
  bash(command: string): Promise<BashResult>;
  abortBash(): Promise<void>;
  getSessionStats(): Promise<SessionStats>;
  getContextUsage(): Promise<RpcContextUsage>;
  getSystemPrompt(): Promise<SystemPromptResult>;
  exportHtml(outputPath?: string): Promise<{
    path: string;
  }>;

  // ── 历史读取 ──
  getMessages(): Promise<AgentMessage[]>;
  getFullMessages(options?: {
    afterEntryId?: string;
    beforeEntryId?: string;
    limit?: number;
  }): Promise<FullMessagesResult>;
  /** fork 类面没有；ion/upstream 后端提供（process-manager 经可选调用）。 */
  getMessageNavPage(options?: {
    limit?: number;
    afterEntryId?: string;
    beforeEntryId?: string;
    fromStart?: boolean;
  }): Promise<Record<string, unknown>>;
  /** fork 类面没有；ion/upstream 后端提供（process-manager 经可选调用）。 */
  getFullMessagesAround(options: {
    targetEntryId: string;
    before?: number;
    after?: number;
  }): Promise<Record<string, unknown>>;
  getTree(): Promise<{
    entries: TreeEntry[];
  }>;
  getTreeWithLeaf(): Promise<TreeWithLeaf>;
  getForkMessages(): Promise<ForkMessage[]>;
  getLastAssistantText(): Promise<string | null>;
  appendSystemEvent(options: {
    eventType: SystemEventType;
    eventLabel: string;
    data?: Record<string, unknown>;
    display?: boolean;
  }): Promise<{
    entryId: string;
  }>;

  // ── 文件快照 diff（fork file-store）──
  getModifiedFiles(options?: {
    fromEntryId?: string;
    toEntryId?: string;
    toTurnIndex?: number;
    fromTurnIndex?: number;
    toUserMsgEntryId?: string;
  }): Promise<ModifiedFilesResult>;
  getFileDiff(options: {
    filePath: string;
    fromHash?: string;
    toHash?: string;
  }): Promise<FileDiffResult | null>;
  getBatchDiffs(options?: { fromEntryId?: string; toEntryId?: string }): Promise<BatchDiffResult>;
  getFileHistory(options: { filePath: string }): Promise<FileHistoryResult>;

  // ── extension 面板（skills/extensions/tools/agents/flags）──
  getCommands(): Promise<RpcSlashCommand[]>;
  getSkills(): Promise<RpcSkill[]>;
  getExtensions(): Promise<RpcExtension[]>;
  getTools(): Promise<RpcTool[]>;
  getAllTools(): Promise<RpcAllTool[]>;
  getFlags(): Promise<RpcExtensionFlag[]>;
  getFlagValues(): Promise<Record<string, boolean | string>>;
  setFlag(name: string, value: boolean | string): Promise<void>;
  getAgentsFiles(): Promise<AgentsFile[]>;
  /** 只读；放行范围由运行时把关（上下文文件 / Agent 定义 / 技能 / 设置文件），其余路径抛错 */
  readResourceFile(path: string): Promise<ResourceFile>;
  getAgents(): Promise<RpcAgentSummary[]>;
  /** 会话级选智能体（"build" = 回默认）；上游后端经 `__host set_session_agent` 实现。 */
  switchAgent(agentName: string): Promise<{
    agentName: string;
    tools: string[];
    tier?: string;
    thinkingLevel?: string;
  }>;
  getCurrentAgent(): Promise<{
    agentName: string;
  }>;
  getLatestAgentChange(): Promise<{
    agentName: string;
    agentConfig?: unknown;
    timestamp: string;
  } | null>;
  getAgentDetail(agentName: string): Promise<AgentConfig>;
  getActiveTools(): Promise<string[]>;
  setActiveTools(toolNames: string[]): Promise<void>;

  // ── Settings ──
  getSettings(scope?: "global" | "project"): Promise<Settings>;
  setSettings(settings: Partial<Settings>, scope?: "global" | "project"): Promise<void>;

  // ── 队列 ──
  getQueue(): Promise<QueueState>;
  clearQueue(item?: QueueItemRef): Promise<QueueState>;
  promoteQueuedFollowUp(item: FollowUpQueueItemRef): Promise<QueueState>;

  // ── 运行时管理 ──
  reload(): Promise<void>;

  // ── MCP（fork extensions/mcp）──
  getMcpServers(): Promise<RpcMcpServer[]>;
  toggleMcpServer(name: string, enabled: boolean): Promise<void>;
  restartMcpServer(name: string): Promise<void>;

  // ── 远程工具回调（fork remote tool 协议）──
  onRemoteToolCall(
    handler: (call: {
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
    }) => void,
  ): () => void;
  sendRemoteToolResult(
    toolCallId: string,
    result: {
      content: Array<{
        type: string;
        text: string;
      }>;
      isError: boolean;
    },
  ): void;

  // ── 测试/诊断辅助 ──
  waitForIdle(timeout?: number): Promise<void>;
  collectEvents(timeout?: number): Promise<AppAgentEvent[]>;
  promptAndWait(
    message: string,
    images?: ImageContent[],
    timeout?: number,
  ): Promise<AppAgentEvent[]>;

  // ── channel（fork channel 系统；上游/ion 有自己的能力表）──
  channel(name: string): Pick<Channel, "name" | "send" | "onReceive" | "invoke" | "call">;
  respondUI(requestId: string, response: Record<string, unknown>): void;
  /** 后端能力表（ion/upstream 提供；fork 经可选调用探测）。 */
  getChannelCapabilities(): Promise<Record<string, unknown>>;

  // ── 原始协议出口 ──
  rawSend(command: RpcCommandBody): Promise<RpcResponse>;
}
