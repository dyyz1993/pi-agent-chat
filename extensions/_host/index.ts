/**
 * `__host` 内部控制扩展（pi-agent-chat）—— fork 独有 RPC 命令在上游原装 pi
 * 上的宿主面。
 *
 * 背景：app（pi-agent-chat）的 RuntimeClientAPI 接缝是 fork 0.78 RpcClient 的
 * 方法面；上游原装 pi（@earendil-works/pi-coding-agent 1.6.1）的 RPC 命令表
 * 缺 fork 独有的大多数命令（设置、扩展/技能/工具/Agent 面板、树导航 + 文件
 * 回滚、快照 diff、系统事件等）。本扩展经保留控制通道 `__host`（fd 3 桥，
 * 不进能力表；app 侧 bridge-channels.ts 的 RESERVED_BRIDGE_CHANNELS 同步登记）
 * 按 `__call` 方法名分发这些命令，返回形状与 fork RPC 一致，app 侧
 * handler/store/面板零改动。
 *
 * 通道协议（与 `__app` 同一机制，见 extensions/_compat/README.md）：
 *  - app → ext：`{ t:"call", channel:"__host", data:{ __call, invokeId, ...params } }`；
 *  - ext → app：成功 `{ ok:true, data, invokeId }`；失败 `{ ok:false, error, invokeId }`
 *    （error 文案与 fork rpc-mode 的 error(id, command, message) 一致，app 侧
 *    callHost 把它转成 throw，与上游 RPC 失败路径同型）；未知方法不回包
 *    （宿主按超时结束，fork server-channel 行为，与 `__app` 一致）；
 *  - dispatch 是 async：navigate_tree（summarize 分支要等上游摘要）与 reload
 *    （等扩展工厂重跑完成）的 reply 在落定后发出（fd3 桥是进程级单例，
 *    reload 期间不关闭，pending invokeId 关联不受重注册影响）。
 *
 * 命令上下文（ctx.navigateTree / ctx.reload 只在 ExtensionCommandContext 上）：
 * 上游事件处理器拿到的 ctx 没有这些成员，唯一的官方入口是 registerCommand
 * 的处理器参数。本扩展注册内部命令 `__host_bootstrap`，处理器把命令 ctx 存入
 * 模块级槽；app 侧在 reload 后（扩展工厂重跑、槽随新模块重置）经上游 RPC
 * `prompt "/__host_bootstrap"` 重新引导（命令处理器不做任何事，上游 prompt
 * 对命中扩展命令的 "/" 输入直接落定 disposition "handled"，不触发模型回合）。
 * 需要命令上下文的 `__host` 方法在槽为空时回 `{ ok:false, ctxMissing:true }`，
 * app 侧见到该标记先引导再重试一次。
 *
 * 明确不提供（fork 有、上游做不到，app 侧保持显式 not implemented，不伪造
 * 假成功）：continue / set_cwd / delete_entries / summarize_entries /
 * switch_agent / mcp_toggle_server / mcp_restart_server / get_tier_models /
 * set_tier_models。原因见各 app 侧方法的注释与任务汇报。
 *
 * fork 语义事实来源：pi-momo-fork packages/coding-agent/src/modes/rpc/rpc-mode.ts
 * （标签 fork-final-0.78.14）。
 */

import {
  CURRENT_SESSION_VERSION,
  loadSkills,
  loadProjectContextFiles,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  appendEntryReturningId,
  armSkipNextFileRestore,
  createCompatApi,
  disarmSkipNextFileRestore,
  type CompatApi,
  type CompatExtensionContext,
} from "../_compat/index";
import { getAgentDir } from "../_compat/storage";
import { discoverAgents, type DiscoveredAgent } from "./agents";
import { AGENT_SELECTED_ENTRY_TYPE, createAgentSelector } from "./agent-select";
import { synthesizeExtensions } from "./extension-inventory";
import { readResourceFile } from "./resource-files";
import { readScopedSettings, writeScopedSettings, type SettingsRecord } from "./settings-io";

/**
 * 保留控制通道：app ↔ `__host` 扩展的 fork-only 控制 RPC（不进能力表；
 * app 侧 bridge-channels.ts 的 RESERVED_BRIDGE_CHANNELS 同步登记）。
 */
export const HOST_CONTROL_CHANNEL = "__host";

/** 内部引导命令：捕获 ExtensionCommandContext（不触发模型回合）。 */
export const HOST_BOOTSTRAP_COMMAND = "__host_bootstrap";

/** fork session-manager.SystemEventType（append_system_event 的合法值）。 */
const SYSTEM_EVENT_TYPES: ReadonlySet<string> = new Set([
  "model_changed",
  "agent_changed",
  "cwd_changed",
  "worktree_entered",
  "worktree_exited",
  "approval_mode_changed",
  "extension_toggled",
  "skill_toggled",
]);

/** fork 侧 set_flag 的值类型（fork RpcCommand：boolean | string，不校验名字）。 */
type FlagValue = boolean | string;

/** `__host` 方法的返回载荷（放进 reply 的 data 字段；可为 null / 任意 JSON 值）。 */
type HostReplyPayload = unknown;

// ── 入站载荷形状 ─────────────────────────────────────────────────────

interface HostCallFrame {
  __call?: string;
  invokeId?: unknown;
  [key: string]: unknown;
}

// ── fork session-manager 的两个纯查询（上游 SessionManager 没有它们）────

/** fork findBranchPointAbove：从 entry 向上走，跳过 "custom" 祖先链。 */
function findBranchPointAbove(
  entries: Array<Record<string, unknown>>,
  entryId: string,
): string | null {
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (typeof entry.id === "string") byId.set(entry.id, entry);
  }
  const start = byId.get(entryId);
  if (!start) return null;
  let ancestorId = typeof start.parentId === "string" ? start.parentId : null;
  while (ancestorId) {
    const ancestor = byId.get(ancestorId);
    if (!ancestor) break;
    if (ancestor.type !== "custom") break;
    ancestorId = typeof ancestor.parentId === "string" ? ancestor.parentId : null;
  }
  return ancestorId ?? null;
}

/** fork countUserMessagesOnPath：leafId 到根路径上的 user message 数。 */
function countUserMessagesOnPath(
  entries: Array<Record<string, unknown>>,
  leafId: string | null,
): number {
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (typeof entry.id === "string") byId.set(entry.id, entry);
  }
  let count = 0;
  let current = leafId ? byId.get(leafId) : undefined;
  while (current) {
    const message = current.message as { role?: unknown } | undefined;
    if (current.type === "message" && message?.role === "user") count += 1;
    current = typeof current.parentId === "string" ? byId.get(current.parentId) : undefined;
  }
  return count;
}

/** fork _extractUserMessageText：string 直返；块数组取 text 块按 \n join。 */
function extractUserMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: "text"; text: string } =>
          block !== null &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text",
      )
      .map((block) => block.text)
      .join("");
  }
  return "";
}

function toEntryRows(entries: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object",
  );
}

// ── fork discoverAgents → RPC summary 的映射 ─────────────────────────

function agentToSummary(agent: DiscoveredAgent): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    name: agent.name,
    description: agent.description,
    source: agent.source,
    filePath: agent.filePath,
  };
  if (agent.tier !== undefined) summary.tier = agent.tier;
  if (agent.tools !== undefined) summary.tools = agent.tools;
  if (agent.disallowedTools !== undefined) summary.disallowedTools = agent.disallowedTools;
  if (agent.permissionMode !== undefined) summary.permissionMode = agent.permissionMode;
  if (agent.color !== undefined) summary.color = agent.color;
  if (agent.avatar !== undefined) summary.avatar = agent.avatar;
  return summary;
}

// ── MCP 服务器列表合成（上游没有连接状态 API）─────────────────────────

interface McpToolRow {
  originalName: string;
  fullName: string;
  description: string;
}

/**
 * fork `get_mcp_servers` 的近似实现：上游 1.6.1 的扩展 API 看不到 MCP 连接
 * （mcp.json 由内置 MCP 扩展连接，连接状态/错误不对外），只能从已注册工具
 * （`mcp__<server>__<tool>` 命名）+ 全局/项目设置的 mcp.servers 配置合成：
 *  - status：有工具 → "connected"；配置了但无工具 → "disconnected"
 *    （fork 的 "connecting"/"error" 状态无法观察）；
 *  - scope：fork 同规则 —— 项目 settings 的 mcp.servers 里出现 → "project"，
 *    否则 "global"；
 *  - disabled：配置条目 disabled===true 或 enabled===false（fork 的
 *    config.disabled 字段语义；上游 mcp.json 用 enabled 表达）。
 */
function synthesizeMcpServers(
  api: CompatApi,
  ctx: ExtensionContext,
): Array<Record<string, unknown>> {
  const globalServers = readMcpServersConfig(readScopedSettings(ctx.cwd, "global"));
  const projectServers = readMcpServersConfig(readScopedSettings(ctx.cwd, "project"));

  const toolsByServer = new Map<string, McpToolRow[]>();
  for (const tool of api.getAllTools()) {
    const fullName = tool.name;
    if (!fullName.startsWith("mcp__")) continue;
    const rest = fullName.slice("mcp__".length);
    const separator = rest.indexOf("__");
    if (separator <= 0) continue;
    const serverName = rest.slice(0, separator);
    const rows = toolsByServer.get(serverName) ?? [];
    rows.push({ originalName: rest.slice(separator + 2), fullName, description: tool.description });
    toolsByServer.set(serverName, rows);
  }

  const names = new Set<string>([
    ...toolsByServer.keys(),
    ...Object.keys(globalServers),
    ...Object.keys(projectServers),
  ]);
  const servers: Array<Record<string, unknown>> = [];
  for (const name of names) {
    const configured = projectServers[name] ?? globalServers[name];
    const configRecord =
      configured !== null && typeof configured === "object" && !Array.isArray(configured)
        ? (configured as Record<string, unknown>)
        : {};
    const toolRows = toolsByServer.get(name) ?? [];
    const server: Record<string, unknown> = {
      name,
      status: toolRows.length > 0 ? "connected" : "disconnected",
      tools: toolRows,
      scope: name in projectServers ? "project" : "global",
    };
    if (configRecord.disabled === true || configRecord.enabled === false) {
      server.disabled = true;
    }
    servers.push(server);
  }
  return servers;
}

function readMcpServersConfig(settings: SettingsRecord): Record<string, unknown> {
  const mcp = settings.mcp;
  if (mcp === null || typeof mcp !== "object" || Array.isArray(mcp)) return {};
  const servers = (mcp as Record<string, unknown>).servers;
  if (servers === null || typeof servers !== "object" || Array.isArray(servers)) return {};
  return servers as Record<string, unknown>;
}

// ── copy_fork（fork SessionManager.copyBranchedSession 的文件级还原）────

/**
 * fork copyBranchedSession：从当前会话复制一条分支到新会话文件（不切换当前
 * 会话）。上游 SessionManager 没有 copyBranchedSession，但分支读取
 * （getBranch/getEntries）与文件格式（JSONL header + entries）两边一致，可以
 * 在扩展侧还原：
 *  - 分支 = getBranch(entryId)，剔除 "label" 条目；
 *  - compact=true 时从最近一个 "compaction" 条目截断（fork 同语义）；
 *  - 新文件 = `<sessionDir>/<ISO 时间戳>_<新 session id>.jsonl`，header 带
 *    parentSession 指回当前会话文件；
 *  - 路径内 label 条目按 fork 形状追加到新文件末尾（targetId/label/timestamp）。
 * 非持久会话（--no-session，无会话文件）按 fork 的非持久分支返回 {}。
 */
function copyBranchedSession(
  ctx: ExtensionContext,
  entryId: string,
  options: { compact?: boolean },
): HostReplyPayload {
  const sessionManager = ctx.sessionManager;
  const previousSessionFile = sessionManager.getSessionFile();
  if (!previousSessionFile) {
    // fork：persist=false 时 copyBranchedSession 返回 undefined → RPC 回 {}
    return {};
  }

  const branch = toEntryRows(sessionManager.getBranch(entryId));
  if (branch.length === 0) {
    throw new Error(`Entry ${entryId} not found`);
  }

  let pathRows = branch.filter((entry) => entry.type !== "label");
  if (options.compact === true) {
    for (let index = pathRows.length - 1; index >= 0; index--) {
      if (pathRows[index]?.type === "compaction") {
        pathRows = pathRows.slice(index);
        break;
      }
    }
  }

  const newSessionId = randomUUID();
  const timestamp = new Date().toISOString();
  const fileTimestamp = timestamp.replace(/[:.]/g, "-");
  const sessionDir = sessionManager.getSessionDir();
  const newSessionFile = join(sessionDir, `${fileTimestamp}_${newSessionId}.jsonl`);

  // fork：收集分支路径内的 label，重挂到新文件末尾（链在最后一个条目之后）
  const pathEntryIds = new Set(
    pathRows.map((entry) => entry.id).filter((id): id is string => typeof id === "string"),
  );
  const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
  for (const entry of toEntryRows(sessionManager.getEntries())) {
    if (entry.type !== "label") continue;
    const targetId = typeof entry.targetId === "string" ? entry.targetId : null;
    const label = typeof entry.label === "string" ? entry.label : null;
    const labelTimestamp = typeof entry.timestamp === "string" ? entry.timestamp : null;
    if (targetId && label && labelTimestamp && pathEntryIds.has(targetId)) {
      labelsToWrite.push({ targetId, label, timestamp: labelTimestamp });
    }
  }

  const lastEntryId = pathRows.length > 0 ? pathRows[pathRows.length - 1]?.id : undefined;
  let parentId = typeof lastEntryId === "string" ? lastEntryId : null;
  const labelRows: Array<Record<string, unknown>> = [];
  for (const labelChange of labelsToWrite) {
    const labelEntryId = randomUUID();
    labelRows.push({
      type: "label",
      id: labelEntryId,
      parentId,
      timestamp: labelChange.timestamp,
      targetId: labelChange.targetId,
      label: labelChange.label,
    });
    parentId = labelEntryId;
  }

  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: newSessionId,
    timestamp,
    cwd: sessionManager.getCwd(),
    parentSession: previousSessionFile,
  };

  mkdirSync(sessionDir, { recursive: true });
  const fd = openSync(newSessionFile, "w");
  try {
    const lines = [header, ...pathRows, ...labelRows].map((entry) => JSON.stringify(entry));
    writeFileSync(fd, `${lines.join("\n")}\n`, "utf8");
  } finally {
    closeSync(fd);
  }

  return { newSessionFile, newSessionId };
}

// ── 独立落盘辅助 ─────────────────────────────────────────────────────

/**
 * fork appendSystemEvent 的落盘还原：上游 SessionManager 没有 system_event
 * 条目类型，用 pi.appendEntry("system_event", data) 写 custom 条目
 * （customType "system_event"）。app 的 JSONL 读取器把 customType
 * "system_event" 的 custom 条目按 createSystemEventData 的形状投影
 * （eventType/eventLabel/data/display 四字段与 fork 产物一致）；差异是 JSONL
 * 条目 type 是 "custom" 而非 "system_event"，display=true 的还原期消息投影
 * 不触发（当前 app 无 appendSystemEvent 调用方，见任务汇报）。
 */
function appendSystemEventEntry(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: {
    eventType: string;
    eventLabel: string;
    data?: Record<string, unknown>;
    display: boolean;
  },
): string | undefined {
  return appendEntryReturningId(pi, ctx, "system_event", {
    eventType: event.eventType,
    eventLabel: event.eventLabel,
    data: event.data,
    display: event.display,
  });
}

/**
 * fork get_latest_agent_change：从后向前找 agent_change 条目（fork 会话才有）。
 * 上游会话里对应的是本扩展写的 `agent_selected`（见 agent-select.ts）：两种都认，哪个新用哪个。
 */
function latestAgentChange(ctx: ExtensionContext): Record<string, unknown> | null {
  const entries = toEntryRows(ctx.sessionManager.getEntries());
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === "agent_change") {
      return {
        agentName: typeof entry.agentName === "string" ? entry.agentName : "",
        ...(entry.agentConfig !== undefined ? { agentConfig: entry.agentConfig } : {}),
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
      };
    }
    if (entry.type === "custom" && entry.customType === AGENT_SELECTED_ENTRY_TYPE) {
      const data =
        entry.data && typeof entry.data === "object" ? (entry.data as Record<string, unknown>) : {};
      if (typeof data.name !== "string") continue;
      return {
        agentName: data.name,
        ...(Array.isArray(data.tools) && data.tools.length > 0
          ? { agentConfig: { tools: data.tools } }
          : {}),
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
      };
    }
  }
  return null;
}

/** fork get_skills：loadSkills 含默认目录（<agentDir>/skills + <cwd>/.pi/skills）。 */
function loadSkillsFor(ctx: ExtensionContext): Array<Record<string, unknown>> {
  const result = loadSkills({
    cwd: ctx.cwd,
    agentDir: getAgentDir(),
    skillPaths: [],
    includeDefaults: true,
  });
  return result.skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    filePath: skill.filePath,
    baseDir: skill.baseDir,
    sourceInfo: skill.sourceInfo,
    disableModelInvocation: skill.disableModelInvocation,
  }));
}

/** fork get_tools：扩展注册的工具（剔除 builtin 与 MCP），label 回退 name。 */
function extensionTools(api: CompatApi): Array<Record<string, unknown>> {
  return api
    .getAllTools()
    .filter(
      (tool) =>
        !tool.name.startsWith("mcp__") &&
        !String(tool.sourceInfo?.path ?? "").startsWith("builtin:"),
    )
    .map((tool) => ({
      // 上游 ToolInfo 不含 fork 的 label（ToolDefinition 有但没被 Pick 进
      // ToolInfo），用 name 兜底
      name: tool.name,
      label: tool.name,
      description: tool.description,
      sourceInfo: tool.sourceInfo,
    }));
}

// ── 参数读取辅助 ─────────────────────────────────────────────────────

function readScope(value: unknown): "global" | "project" | undefined {
  return value === "project" ? "project" : value === "global" ? "global" : undefined;
}

function readSettingsRecord(value: unknown): SettingsRecord {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as SettingsRecord;
  }
  throw new Error("settings must be an object");
}

function readOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function stringParam(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

/** read_resource_file 的范围 = 这个会话实际加载到的资源文件（上下文文件 / Agent / 技能 / 设置） */
function readResourceFileFor(ctx: ExtensionContext, requestedPath: string) {
  const agentDir = getAgentDir();
  const contextFiles = loadProjectContextFiles({ cwd: ctx.cwd, agentDir });
  return readResourceFile(requestedPath, {
    cwd: ctx.cwd,
    agentDir,
    contextFilePaths: contextFiles.map((file) => file.path),
    agentFilePaths: discoverAgents(ctx.cwd)
      .agents.map((agent) => agent.filePath)
      .filter((filePath) => filePath.length > 0),
    skillBaseDirs: loadSkillsFor(ctx)
      .map((skill) => skill.baseDir)
      .filter((baseDir): baseDir is string => typeof baseDir === "string" && baseDir.length > 0),
  });
}

function numberParam(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// ── 工厂 ─────────────────────────────────────────────────────────────

export default function hostExtension(pi: ExtensionAPI): void {
  const api = createCompatApi(pi, undefined, "_host");

  // 最后一次事件分发看到的 ctx（channel 处理器没有 ctx 参数，与 file-snapshot
  // 扩展同一模式；session_start 在加载/new/resume/fork/switch 时都会触发）。
  let currentCtx: ExtensionContext | null = null;
  // 命令上下文（navigateTree / reload 只在 ExtensionCommandContext 上），只能
  // 从 registerCommand 处理器参数拿到；reload 后工厂重跑、本槽随新模块重置，
  // app 侧经 prompt "/__host_bootstrap" 重新引导。
  let commandCtx: ExtensionCommandContext | null = null;
  // fork getCurrentAgent：进程内存态，默认 "build"。上游没有 switch_agent，但每轮开始前的
  // before_agent_start 可以改系统提示——会话选的智能体记在会话文件里（agent_selected 条目），
  // 这里按它换提示、收窄工具（agent-select.ts）。没选过 = 默认，和 fork 不切换时同值。
  const agentSelector = createAgentSelector({
    discoverAgents: () => discoverAgents(currentCtx?.cwd ?? process.cwd()).agents,
    getActiveTools: () => api.getActiveTools(),
    setActiveTools: (names) => api.setActiveTools(names),
  });
  // fork set_flag 的运行时值表（fork runner.setFlagValue：内存 Map，不校验名字；
  // reload 后重置——fork 是进程级，差异见任务汇报）。
  const flagValues = new Map<string, FlagValue>();
  // fork get_flags 的 flag 定义表（本扩展没有注册 CLI flag，恒为空；其它扩展
  // 的 pi.registerFlag 定义上游 API 无法跨扩展枚举，见任务汇报）。
  const flagDefinitions = new Map<string, Record<string, unknown>>();

  api.on("session_start", (_event: unknown, ctx: CompatExtensionContext) => {
    currentCtx = ctx;
    // 这个会话用的是哪个智能体：从会话文件恢复（切换 / 重开 / fork 都走这里）
    try {
      agentSelector.restoreFromEntries(toEntryRows(ctx.sessionManager.getEntries()));
    } catch {
      agentSelector.reset();
    }
  });
  // 每轮开始前把系统提示换成所选智能体的（默认智能体不干预）
  pi.on("before_agent_start", (event: { systemPromptOptions: { customPrompt?: string } }) => {
    agentSelector.applyToPromptOptions(event.systemPromptOptions);
  });
  // turn 边界也刷新一次（--no-session 的探针进程也会发 turn 事件）。
  api.on("turn_start", (_event: unknown, ctx: CompatExtensionContext) => {
    currentCtx = ctx;
  });
  api.on("turn_end", (_event: unknown, ctx: CompatExtensionContext) => {
    currentCtx = ctx;
  });

  // 命令上下文引导（app 侧经上游 RPC prompt "/__host_bootstrap" 触发）。
  pi.registerCommand(HOST_BOOTSTRAP_COMMAND, {
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      commandCtx = ctx;
    },
  });

  const channel = api.registerChannel(HOST_CONTROL_CHANNEL);

  channel.onReceive((data) => {
    const call = data as HostCallFrame;
    const invokeId = typeof call.invokeId === "string" ? call.invokeId : null;
    const known = isKnownHostMethod(call.__call);
    if (!known) {
      // 未知方法：不回包（宿主按超时结束，fork server-channel 行为，与 __app 一致）
      if (invokeId) {
        // 已知集合之外也回一个结构化拒绝：fork RPC 对未知命令回
        // "Unknown command" 错误；这里保留同语义（宿主不必等超时）。
        channel.send({
          ok: false,
          error: `Unknown __host method: ${String(call.__call)}`,
          invokeId,
        });
      }
      return;
    }
    void dispatch(call).then(
      (data) => {
        // fork 的无数据成功（success(id, command)）不含 data 字段；这里同形：
        // void 命令回 `{ok:true, invokeId}`，带数据命令回 `{ok:true, data, invokeId}`。
        if (invokeId) {
          channel.send(data === undefined ? { ok: true, invokeId } : { ok: true, data, invokeId });
        }
      },
      (err: unknown) => {
        if (!invokeId) return;
        const ctxMissing = (err as { ctxMissing?: boolean } | null)?.ctxMissing === true;
        channel.send({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(ctxMissing ? { ctxMissing: true } : {}),
          invokeId,
        });
      },
    );
  });

  const KNOWN_HOST_METHODS: ReadonlySet<string> = new Set([
    "get_settings",
    "set_settings",
    "reload",
    "get_skills",
    "get_extensions",
    "get_flags",
    "get_flag_values",
    "set_flag",
    "get_tools",
    "get_all_tools",
    "get_active_tools",
    "set_active_tools",
    "get_mcp_servers",
    "navigate_tree",
    "rollback_preview",
    "get_modified_files",
    "get_file_diff",
    "get_batch_diffs",
    "get_file_history",
    "append_system_event",
    "get_system_prompt",
    "get_agents",
    "get_agent_detail",
    "get_current_agent",
    "set_session_agent",
    "get_latest_agent_change",
    "get_agents_files",
    "read_resource_file",
    "copy_fork",
  ]);

  function isKnownHostMethod(method: unknown): boolean {
    return typeof method === "string" && KNOWN_HOST_METHODS.has(method);
  }

  function requireContext(): ExtensionContext {
    if (!currentCtx) {
      throw new Error("__host: no extension context seen yet (waiting for session_start)");
    }
    return currentCtx;
  }

  function requireCommandContext(): ExtensionCommandContext {
    if (!commandCtx) {
      const error = new Error("__host: command context not bootstrapped");
      (error as Error & { ctxMissing?: boolean }).ctxMissing = true;
      throw error;
    }
    return commandCtx;
  }

  /** 按 `__call` 方法名分发；返回值放进 reply 的 data 字段。 */
  async function dispatch(call: HostCallFrame): Promise<HostReplyPayload> {
    switch (call.__call) {
      // ── P0：设置 / 面板资源 / reload ──
      case "get_settings":
        return readScopedSettings(requireContext().cwd, readScope(call.scope));
      case "set_settings": {
        const ctx = requireContext();
        writeScopedSettings({
          cwd: ctx.cwd,
          scope: readScope(call.scope),
          overrides: readSettingsRecord(call.settings),
          isProjectTrusted: () =>
            typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
        });
        // fork：无数据成功
        return undefined;
      }
      case "reload": {
        // reload 重新执行扩展工厂：`__host`/`__app`/`__ui` 通道重新 hello（同名
        // 替换），fd3 桥本身不受影响；reply 在 reload 完成后发出。
        await requireCommandContext().reload();
        // fork：无数据成功
        return undefined;
      }
      case "get_skills":
        return { skills: loadSkillsFor(requireContext()) };
      case "get_extensions":
        return {
          extensions: synthesizeExtensions({
            tools: api.getAllTools(),
            commands: api.getCommands(),
            selfEntryPath: selfEntryPath(),
            hostChannel: HOST_CONTROL_CHANNEL,
            bootstrapCommand: HOST_BOOTSTRAP_COMMAND,
          }),
        };
      case "get_flags":
        return { flags: [...flagDefinitions.values()] };
      case "get_flag_values":
        return { values: Object.fromEntries(flagValues) };
      case "set_flag": {
        const name = typeof call.name === "string" ? call.name : "";
        if (!name) {
          throw new Error("Flag name is required");
        }
        if (typeof call.value !== "boolean" && typeof call.value !== "string") {
          throw new Error("Flag value must be a boolean or a string");
        }
        // fork set_flag：写运行时值 + 追加 extension_toggled 系统事件
        flagValues.set(name, call.value);
        appendSystemEventEntry(pi, requireContext(), {
          eventType: "extension_toggled",
          eventLabel: `Extension flag ${name} changed to ${String(call.value)}`,
          data: { name, value: call.value },
          display: false,
        });
        // fork：无数据成功
        return undefined;
      }
      case "get_tools":
        return { tools: extensionTools(api) };
      case "get_all_tools":
        return {
          tools: api.getAllTools().map((tool) => ({
            name: tool.name,
            description: tool.description,
            sourceInfo: tool.sourceInfo,
          })),
        };
      case "get_active_tools":
        return { toolNames: api.getActiveTools() };
      case "set_active_tools": {
        if (!Array.isArray(call.toolNames)) {
          throw new Error("toolNames must be an array");
        }
        api.setActiveTools(
          call.toolNames.filter((name): name is string => typeof name === "string"),
        );
        // fork：无数据成功
        return undefined;
      }
      case "get_mcp_servers":
        return { servers: synthesizeMcpServers(api, requireContext()) };

      // ── P1：树导航 / 文件回滚 / 快照 diff / 系统事件 ──
      case "navigate_tree":
        return navigateTree(call);
      case "rollback_preview":
        return rollbackPreview(call);
      case "get_modified_files":
        return getModifiedFiles(call);
      case "get_file_diff": {
        const filePath = stringParam(call.filePath, "filePath");
        const diff = api.fileSnapshotManager.getFileDiff({
          filePath,
          fromHash: typeof call.fromHash === "string" ? call.fromHash : undefined,
          toHash: typeof call.toHash === "string" ? call.toHash : undefined,
        });
        // fork 的 RPC data 就是 diff 或 null（不包 wrapper）
        return diff ?? null;
      }
      case "get_batch_diffs": {
        const ctx = requireContext();
        // fork 的 RPC data 就是 batch 结果本体（不包 wrapper）
        return api.fileSnapshotManager.getBatchDiffs({
          fromEntryId: typeof call.fromEntryId === "string" ? call.fromEntryId : undefined,
          toEntryId: typeof call.toEntryId === "string" ? call.toEntryId : undefined,
          cwd: ctx.cwd,
        });
      }
      case "get_file_history": {
        const filePath = stringParam(call.filePath, "filePath");
        return { history: api.fileSnapshotManager.getFileHistory({ filePath }) };
      }
      case "append_system_event":
        return appendSystemEvent(call);
      case "get_system_prompt": {
        // fork 还返回 resourceLoader.getAppendSystemPrompt()（fork 资源加载器的
        // 追加段）；上游没有等价物，恒为空数组（上游的追加段已并入
        // ctx.getSystemPrompt() 的构建结果）。
        return { systemPrompt: requireContext().getSystemPrompt(), appendSystemPrompt: [] };
      }

      // ── P2：Agent 面板 / copy_fork ──
      case "get_agents":
        return { agents: discoverAgents(requireContext().cwd).agents.map(agentToSummary) };
      case "get_agent_detail": {
        const agentName = stringParam(call.agentName, "agentName");
        const agent = discoverAgents(requireContext().cwd).agents.find(
          (candidate) => candidate.name === agentName,
        );
        if (!agent) {
          throw new Error(`Agent "${agentName}" not found`);
        }
        return { agent };
      }
      case "get_current_agent":
        return { agentName: agentSelector.currentName() };
      case "set_session_agent": {
        // 会话级选智能体（agent.switchAgent 与建会话时的 agent 参数都落到这里）。
        // 名字缺省 / "build" = 回默认；每选一次写一条 agent_selected，重开时 session_start 恢复。
        const name = typeof call.name === "string" ? call.name : "build";
        const agent = agentSelector.select(name);
        pi.appendEntry(AGENT_SELECTED_ENTRY_TYPE, agentSelector.toEntry());
        return { agentName: agent.name, tools: agent.tools ?? [] };
      }
      case "get_latest_agent_change":
        // fork 的 RPC data 就是 change 或 null（不包 wrapper）
        return latestAgentChange(requireContext());
      case "get_agents_files":
        // fork：resourceLoader.getAgentsFiles() = 全局 + cwd 祖先链上的
        // AGENTS.md/CLAUDE.md 上下文文件；上游根入口同名函数同实现。
        return {
          agentsFiles: loadProjectContextFiles({
            cwd: requireContext().cwd,
            agentDir: getAgentDir(),
          }),
        };
      case "read_resource_file":
        // 界面「资源」面板看文件内容用；放行范围 = 运行时已加载的资源（见 resource-files.ts）
        return readResourceFileFor(requireContext(), stringParam(call.path, "path"));
      case "copy_fork":
        return copyBranchedSession(requireContext(), stringParam(call.entryId, "entryId"), {
          compact: call.compact === true,
        });
      default:
        // 走不到这里（onReceive 已按 KNOWN_HOST_METHODS 过滤）
        return {};
    }
  }

  // ── 需要命令上下文/多步的实现段 ─────────────────────────────────────

  async function navigateTree(call: HostCallFrame): Promise<HostReplyPayload> {
    const command = requireCommandContext();
    const ctx = requireContext();
    const targetId = stringParam(call.targetId, "targetId");
    const skipFiles = call.skipFiles === true;

    const entries = toEntryRows(ctx.sessionManager.getEntries());
    const targetEntry = entries.find((entry) => entry.id === targetId);
    if (!targetEntry) {
      throw new Error(`Entry ${targetId} not found`);
    }

    const oldLeafId = ctx.sessionManager.getLeafId();
    if (targetId === oldLeafId) {
      // fork：no-op 直接返回（新叶子 = 当前叶子）
      return { cancelled: false, newLeafId: oldLeafId };
    }

    // fork 的新叶子计算：user / custom_message 目标跳过 custom 祖先链
    const targetMessage = targetEntry.message as { role?: unknown; content?: unknown } | undefined;
    const isUserMessage = targetEntry.type === "message" && targetMessage?.role === "user";
    const isCustomMessage = targetEntry.type === "custom_message";
    const forkNewLeafId =
      isUserMessage || isCustomMessage ? findBranchPointAbove(entries, targetId) : targetId;

    // fork 的保护：不带 skipFiles 回滚到没有 user message 的位置时拒绝
    if (!skipFiles && countUserMessagesOnPath(entries, forkNewLeafId) === 0) {
      return {
        cancelled: true,
        newLeafId: oldLeafId,
        reason:
          `Navigation to "${targetId}" would remove all user messages and restore files to ` +
          `their pre-session state. Use message-only rollback (skipFiles: true) to undo without file changes.`,
      };
    }

    const editorText =
      isUserMessage || isCustomMessage
        ? extractUserMessageText(isUserMessage ? targetMessage?.content : targetEntry.content)
        : undefined;

    if (skipFiles) {
      // fork skipFiles：session_tree 不做文件恢复（file-snapshot 经
      // _compat/host-navigation 的全进程标志消费；上游 SessionTreeEvent 没有
      // 该字段）。导航取消时由 finally 收尾，不影响下一次导航。
      armSkipNextFileRestore();
    }
    try {
      const result = await command.navigateTree(targetId, {
        ...(call.summarize !== undefined ? { summarize: call.summarize === true } : {}),
        ...(typeof call.customInstructions === "string"
          ? { customInstructions: call.customInstructions }
          : {}),
        ...(call.replaceInstructions !== undefined
          ? { replaceInstructions: call.replaceInstructions === true }
          : {}),
        ...(typeof call.label === "string" ? { label: call.label } : {}),
      });
      return {
        cancelled: result.cancelled === true,
        ...(editorText !== undefined && editorText !== "" ? { editorText } : {}),
        newLeafId: ctx.sessionManager.getLeafId(),
      };
    } finally {
      disarmSkipNextFileRestore();
    }
  }

  async function rollbackPreview(call: HostCallFrame): Promise<HostReplyPayload> {
    const ctx = requireContext();
    if (!ctx.isIdle()) {
      throw new Error("Cannot rollback while agent is streaming");
    }
    const targetId = stringParam(call.targetId, "targetId");
    const entries = toEntryRows(ctx.sessionManager.getEntries());
    const targetEntry = entries.find((entry) => entry.id === targetId);
    if (!targetEntry) {
      throw new Error(`Entry ${targetId} not found`);
    }
    const targetMessage = targetEntry.message as { role?: unknown } | undefined;
    const isUserMessage = targetEntry.type === "message" && targetMessage?.role === "user";
    const newLeafId =
      isUserMessage || targetEntry.type === "custom_message"
        ? findBranchPointAbove(entries, targetId)
        : targetId;

    const preview = await api.fileSnapshotManager.restoreFiles(ctx.cwd, {
      targetEntryId: newLeafId ?? undefined,
      currentLeafId: ctx.sessionManager.getLeafId(),
      entries: ctx.sessionManager.getEntries(),
      preview: true,
    });
    return {
      restored: [...preview.restored],
      deleted: [...preview.deleted],
      skipped: [...preview.skipped],
      dirty: [...preview.dirty],
      forceRestored: [...preview.forceRestored],
    };
  }

  function getModifiedFiles(call: HostCallFrame): HostReplyPayload {
    const ctx = requireContext();
    const manager = api.fileSnapshotManager;
    const fromEntryId = typeof call.fromEntryId === "string" ? call.fromEntryId : undefined;
    const toEntryId = typeof call.toEntryId === "string" ? call.toEntryId : undefined;
    const toTurnIndex = numberParam(call.toTurnIndex);
    const fromTurnIndex = numberParam(call.fromTurnIndex);
    const toUserMsgEntryId =
      typeof call.toUserMsgEntryId === "string" ? call.toUserMsgEntryId : undefined;

    if (fromEntryId || toEntryId || toTurnIndex !== undefined || fromTurnIndex !== undefined) {
      const files = manager.getModifiedFiles({
        fromEntryId,
        toEntryId,
        toTurnIndex,
        fromTurnIndex,
      });
      return { files, resolvedFromEntryId: fromEntryId ?? null };
    }

    if (toUserMsgEntryId) {
      // fork：回滚预览 = target→current 的累积文件差异 + 目标树 hash
      const entries = ctx.sessionManager.getEntries();
      const files = manager.getRollbackPreviewFiles({ targetEntryId: toUserMsgEntryId, entries });
      const targetTreeHash = manager.resolveTargetTreeHash(toUserMsgEntryId, entries);
      return { files, resolvedFromEntryId: null, targetTreeHash };
    }

    return { files: manager.getModifiedFiles(), resolvedFromEntryId: null };
  }

  function appendSystemEvent(call: HostCallFrame): HostReplyPayload {
    const ctx = requireContext();
    const eventType = typeof call.eventType === "string" ? call.eventType : "";
    if (!SYSTEM_EVENT_TYPES.has(eventType)) {
      throw new Error(`Invalid system event type: "${eventType}"`);
    }
    const eventLabel = typeof call.eventLabel === "string" ? call.eventLabel.trim() : "";
    if (!eventLabel) {
      throw new Error("System event label cannot be empty");
    }
    const entryId = appendSystemEventEntry(pi, ctx, {
      eventType,
      eventLabel,
      data: readOptionalRecord(call.data),
      display: call.display === true,
    });
    return { entryId };
  }

  /**
   * `__host` 扩展自身的入口路径（get_extensions 分组用）：引导命令的
   * sourceInfo.path 由上游按扩展入口文件填，是 jiti 环境里唯一可靠的自识别
   * 来源（import.meta.url 经 jiti 转换不可依赖）。
   */
  function selfEntryPath(): string | undefined {
    for (const command of api.getCommands()) {
      if (command.name === HOST_BOOTSTRAP_COMMAND) {
        const path = String(command.sourceInfo?.path ?? "");
        return path || undefined;
      }
    }
    return undefined;
  }
}
