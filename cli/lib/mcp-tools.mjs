/**
 * MCP 工具面：让外部 Agent（Claude Code / Codex / Cursor…）把本 app 当工具用。
 *
 * 一个功能域一个工具，16 个，全部是 app server WS RPC 的薄封装（和网页 / CLI 同一套 RPC）：
 *   会话：sessions_list / session_create / messages / status
 *   对话：send（默认阻塞到收尾）/ steer / abort / compact / models / set_model / resume
 *   审批：respond_ui / review_pending / review_approve / review_reject / snapshot_rollback
 * 不把 253 个 RPC 一对一透传（外部 Agent 会被工具表淹没）；其余能力走 CLI。
 *
 * 纯逻辑、连接可注入：cli/mcp-server.mjs 只负责 stdio 和 JSON-RPC。
 * 返回值是普通对象（由入口变成 text + structuredContent）；要报错就抛 ToolError（入口变成 isError）。
 */

import {
  SessionError,
  findSessionByIdPrefix,
  listSessions,
  sendAndWait,
  stopRun,
} from "./session.mjs";
import { formatRequest, isInteractive } from "./ui-request.mjs";

export class ToolError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

const str = (description) => ({ type: "string", description });
const bool = (description) => ({ type: "boolean", description });
const num = (description) => ({ type: "integer", description, minimum: 1 });
const obj = (description) => ({ type: "object", description });

const sessionIdSchema = str("会话 id（sessions_list 给出；可只写前缀）");
const projectPathSchema = str("项目目录的绝对路径；缺省用 MCP server 进程的工作目录");

/** 给外部 Agent 看的参数 schema（JSON Schema；additionalProperties 关掉，免得拼错字段名被静默忽略） */
function schema(properties, required) {
  return { type: "object", properties, required, additionalProperties: false };
}

/** 文本 / 结果的截断：外部 Agent 的上下文很贵，大块内容只给头部 + 长度 */
function truncate(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}\n…（共 ${value.length} 字，已截断）` : value;
}

function textOfContent(content, max = 4000) {
  if (typeof content === "string") return truncate(content, max);
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") parts.push(String(block.text ?? ""));
    else if (block.type === "toolCall") {
      parts.push(
        `[调用工具 ${block.name}(${truncate(JSON.stringify(block.arguments ?? {}), 200)})]`,
      );
    }
  }
  return truncate(parts.join("\n"), max);
}

/** 把 UI 消息压成外部 Agent 好读的形状 */
function compactMessage(message) {
  const role = message?.role ?? "unknown";
  const base = { role };
  if (message?.id) base.entryId = message.id;
  if (message?.timestamp) base.timestamp = message.timestamp;
  if (role === "toolResult") {
    base.toolName = message.toolName ?? null;
    base.toolCallId = message.toolCallId ?? null;
    base.isError = message.isError === true;
  }
  if (role === "assistant" && message?.stopReason) base.stopReason = message.stopReason;
  if (role === "assistant" && message?.model)
    base.model = `${message.provider ?? ""}/${message.model}`.replace(/^\//, "");
  const text = textOfContent(message?.content);
  if (text) base.text = text;
  return base;
}

// ── 各工具的实现（connection 是 PiConnection 形状：call / onAgentEvent / onStatus）────────

async function sessionsList(connection, { projectPath }) {
  const sessions = await listSessions(connection, projectPath);
  sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  let statuses = null;
  if (sessions.length > 0) {
    statuses = await connection
      .call("agent.batchGetSessionsStatus", { sessionIds: sessions.map((s) => s.sessionId) })
      .catch(() => null);
  }
  const statusOf = new Map(
    Array.isArray(statuses) ? statuses.map((s) => [s.sessionId, s.status]) : [],
  );
  return {
    projectPath,
    sessions: sessions.slice(0, 100).map((s) => ({
      sessionId: s.sessionId,
      name: s.name || s.firstMessage?.slice(0, 60) || "",
      messageCount: s.messageCount ?? 0,
      createdAt: s.createdAt ?? null,
      updatedAt: s.updatedAt ?? null,
      agentStatus: statusOf.get(s.sessionId) ?? "stopped",
      sessionPath: s.sessionPath,
    })),
    total: sessions.length,
  };
}

async function sessionCreate(connection, { projectPath }) {
  const created = await connection.call("session.create", { projectPath });
  return { sessionId: created.sessionId, sessionPath: created.sessionPath, projectPath };
}

/** agent.getState 失败时：403（别人的会话，多用户部署的归属闸门）原样抛，其余当作"没在跑"（null） */
function stateOrNull(promise) {
  return promise.catch((error) => {
    if (error?.code === 403) throw error;
    return null;
  });
}

/** 会话对应的 agent 没在跑就启动（agent.start 要 projectPath + sessionPath；给不出 projectPath 时报错让人补） */
async function ensureAgent(connection, { sessionId, projectPath, sessionPath, known }) {
  const state = await stateOrNull(connection.call("agent.getState", { sessionId }));
  if (state) return;
  let path = sessionPath;
  let project = projectPath;
  if (!path) {
    const meta = project
      ? await findSessionByIdPrefix(connection, project, sessionId).catch(() => null)
      : known?.sessionPath
        ? { sessionId, sessionPath: known.sessionPath }
        : null;
    if (meta) {
      path = meta.sessionPath;
      project = project ?? known?.projectPath ?? null;
    }
  }
  if (!path || !project) {
    throw new ToolError(
      `会话 ${sessionId} 的 agent 没在运行，启动它需要 projectPath（先用 sessions_list 找到这个会话，或带上 projectPath）`,
      { code: "agent_not_running" },
    );
  }
  await connection.call("agent.start", { sessionId, projectPath: project, sessionPath: path });
}

/** 可以直接当 respond_ui 的 response 用的一份示例（外部 Agent 照着改） */
export function buildResponseExample(request) {
  switch (request.method) {
    case "askUserQuestion": {
      const question = request.questions?.[0];
      const option = question?.options?.[0];
      if (!question || !option) return { action: "responded", answers: {} };
      return { action: "responded", answers: { [question.id]: { selected: [option.label] } } };
    }
    case "confirm":
      return { confirmed: true };
    case "select":
      return { value: request.options?.[0] ?? "" };
    default:
      return { value: "…" };
  }
}

/** 未决请求给外部 Agent 看的形状：人读的渲染 + 结构化的问题 + 回答示例 */
export function describePendingRequest(request) {
  const described = {
    id: request.id,
    method: request.method,
    title: request.title ?? null,
    permission: request.permissionMeta?.type ?? null,
    question: formatRequest(request).lines,
    responseExample: buildResponseExample(request),
  };
  if (request.method === "askUserQuestion") {
    described.questions = (request.questions ?? []).map((question) => ({
      id: question.id,
      header: question.header ?? null,
      question: question.question,
      multiSelect: question.multiSelect === true,
      options: (question.options ?? []).map((option) => ({
        label: option.label,
        description: option.description ?? null,
      })),
    }));
  }
  return described;
}

async function statusOf(connection, sessionId) {
  const [status, state, queue] = await Promise.all([
    connection.call("agent.getStatus", { sessionId }),
    stateOrNull(connection.call("agent.getState", { sessionId })),
    connection.call("agent.getQueue", { sessionId }).catch(() => null),
  ]);
  const pending = (state?.pendingUIRequests ?? [])
    .filter(isInteractive)
    .map(describePendingRequest);
  return {
    sessionId,
    status: status?.status ?? "unknown",
    isStreaming: state?.isStreaming === true,
    model: state?.model ? `${state.model.provider}/${state.model.id}` : null,
    queue: { steering: queue?.steering ?? [], followUp: queue?.followUp ?? [] },
    pendingUIRequests: pending,
  };
}

function mapRun(summary, extra) {
  return {
    outcome: summary.outcome,
    answer: summary.text,
    stopReason: summary.stopReason ?? null,
    errorMessage: summary.errorMessage ?? null,
    toolCalls: summary.tools.map((t) => ({
      id: t.id,
      name: t.name,
      isError: t.isError,
      durationMs: t.durationMs ?? null,
    })),
    uiRequests: summary.uiRequests,
    notes: summary.notes,
    ...extra,
  };
}

export const TOOLS = [
  {
    name: "sessions_list",
    description:
      "列出某个项目在 pi-agent-chat 里的会话（id、名称、消息数、更新时间、agent 是否在跑）。",
    inputSchema: schema({ projectPath: projectPathSchema }, []),
    handler: async (connection, args) =>
      sessionsList(connection, { projectPath: args.projectPath ?? process.cwd() }),
  },
  {
    name: "session_create",
    description: "新建一个空会话。随后用 send 发任务。",
    inputSchema: schema({ projectPath: projectPathSchema }, []),
    handler: async (connection, args) =>
      sessionCreate(connection, { projectPath: args.projectPath ?? process.cwd() }),
  },
  {
    name: "send",
    description:
      "往会话发一条消息并（默认）阻塞到这一轮收尾，返回最终回答、工具调用和用量。waitForSettled=false 时排队后立即返回。超时不中止会话：返回 status=running，之后用 status / messages 轮询。",
    inputSchema: schema(
      {
        sessionId: sessionIdSchema,
        content: str("要发送的消息"),
        projectPath: str("会话的项目目录；agent 没在跑时需要它来启动"),
        waitForSettled: bool("是否等到收尾（默认 true）"),
        timeoutMs: num("等收尾的上限毫秒数（默认 300000）"),
      },
      ["sessionId", "content"],
    ),
    handler: async (connection, args, runtime) => runtime.send(args),
  },
  {
    name: "messages",
    description: "分页读会话历史（按 entryId 游标）。大段内容会被截断并标注长度。",
    inputSchema: schema(
      {
        sessionId: sessionIdSchema,
        limit: num("最多返回多少条（默认 50）"),
        afterEntryId: str("从这条 entryId 之后开始（游标；首次调用不要传）"),
      },
      ["sessionId"],
    ),
    handler: async (connection, args) => {
      const result = await connection.call("agent.getFullMessages", {
        sessionId: args.sessionId,
        ...(args.limit ? { limit: args.limit } : {}),
        ...(args.afterEntryId ? { afterEntryId: args.afterEntryId } : {}),
      });
      return {
        sessionId: args.sessionId,
        messages: (result?.messages ?? []).map(compactMessage),
        hasMore: result?.hasMore === true,
        nextCursor: result?.nextCursor ?? null,
        totalCount: result?.totalCount ?? 0,
      };
    },
  },
  {
    name: "status",
    description: "会话状态：是否在跑、模型、排队消息、未决的权限 / 提问请求（respond_ui 用）。",
    inputSchema: schema({ sessionId: sessionIdSchema }, ["sessionId"]),
    handler: async (connection, args) => statusOf(connection, args.sessionId),
  },
  {
    name: "respond_ui",
    description:
      '回答一个未决的权限 / 提问 / 确认请求（status 的 pendingUIRequests）。response 的形状：confirm → {confirmed:boolean}；select / input → {value:string}；askUserQuestion → {action:"responded", answers:{问题id:{selected:[选项文字]}}}；取消 → {cancelled:true}。',
    inputSchema: schema(
      {
        sessionId: sessionIdSchema,
        requestId: str("请求 id（status 给出）"),
        response: obj("应答对象，形状见描述"),
      },
      ["sessionId", "requestId", "response"],
    ),
    handler: async (connection, args) => {
      const result = await connection.call("agent.respondUI", {
        sessionId: args.sessionId,
        requestId: args.requestId,
        response: args.response,
      });
      return { ok: result?.ok !== false, sessionId: args.sessionId, requestId: args.requestId };
    },
  },
  {
    name: "abort",
    description: "中止当前这一轮运行（会话保留，可继续对话）。",
    inputSchema: schema({ sessionId: sessionIdSchema }, ["sessionId"]),
    handler: async (connection, args) => {
      const result = await stopRun(connection, args.sessionId, { waitMs: 15_000 }).catch(
        (error) => ({ error }),
      );
      if (result?.error)
        throw new ToolError(`中止信号已发，但没等到收尾：${describe(result.error)}`, {
          code: "timeout",
        });
      return {
        ok: true,
        sessionId: args.sessionId,
        aborted: true,
        alreadyIdle: result.alreadyIdle === true,
      };
    },
  },
  {
    name: "steer",
    description: "往正在跑的一轮里插话（steer：下一轮模型调用前插入，不打断当前工具）。",
    inputSchema: schema({ sessionId: sessionIdSchema, message: str("插话内容") }, [
      "sessionId",
      "message",
    ]),
    handler: async (connection, args) => {
      await connection.call("agent.steer", { sessionId: args.sessionId, content: args.message });
      return { ok: true, sessionId: args.sessionId };
    },
  },
  {
    name: "resume",
    description:
      "查看上一轮中断后能否续跑（默认），或 continue=true 在原上下文上续跑（不重发用户消息）。",
    inputSchema: schema({ sessionId: sessionIdSchema, continue: bool("true = 续跑") }, [
      "sessionId",
    ]),
    handler: async (connection, args) => {
      const status = await connection.call("agent.getResumeStatus", { sessionId: args.sessionId });
      if (args.continue !== true) return { sessionId: args.sessionId, ...status };
      if (!status?.supported)
        throw new ToolError("运行时不支持续跑（run-resume 扩展未加载）", { code: "unsupported" });
      if (!status.canContinue)
        throw new ToolError(`现在不能续跑：${status.reason ?? ""}`, {
          code: status.reason ?? "not_interrupted",
        });
      const result = await connection.call("agent.continue", { sessionId: args.sessionId });
      if (!result?.started)
        throw new ToolError(`续跑没启动：${result.reason ?? ""}`, {
          code: result?.reason ?? "not_started",
        });
      return { sessionId: args.sessionId, started: true };
    },
  },
  {
    name: "compact",
    description: "手动压缩会话上下文（可附压缩说明）。",
    inputSchema: schema(
      { sessionId: sessionIdSchema, instructions: str("压缩时额外要保留 / 注意什么") },
      ["sessionId"],
    ),
    handler: async (connection, args) => {
      const result = await connection.call("agent.compact", {
        sessionId: args.sessionId,
        ...(args.instructions ? { customInstructions: args.instructions } : {}),
      });
      return {
        sessionId: args.sessionId,
        tokensBefore: result?.tokensBefore ?? null,
        summary: truncate(result?.summary ?? "", 2000),
      };
    },
  },
  {
    name: "models",
    description: "列出可用模型（provider/id、名称、上下文窗口），标出当前模型。",
    inputSchema: schema({ sessionId: sessionIdSchema }, ["sessionId"]),
    handler: async (connection, args) => {
      const [models, state] = await Promise.all([
        connection.call("agent.getAvailableModels", { sessionId: args.sessionId }),
        stateOrNull(connection.call("agent.getState", { sessionId: args.sessionId })),
      ]);
      const current = state?.model ? `${state.model.provider}/${state.model.id}` : null;
      return {
        sessionId: args.sessionId,
        current,
        models: (Array.isArray(models) ? models : []).map((m) => ({
          model: `${m.provider}/${m.id}`,
          name: m.name ?? m.id,
          contextWindow: m.contextWindow ?? null,
          reasoning: m.reasoning === true,
        })),
      };
    },
  },
  {
    name: "set_model",
    description: "切换会话模型（models 给出的 provider/id）。",
    inputSchema: schema({ sessionId: sessionIdSchema, model: str("provider/modelId") }, [
      "sessionId",
      "model",
    ]),
    handler: async (connection, args) => {
      const result = await connection.call("agent.setModel", {
        sessionId: args.sessionId,
        model: args.model,
      });
      return { sessionId: args.sessionId, model: `${result.provider}/${result.id}` };
    },
  },
  {
    name: "review_pending",
    description: "列出本轮待审查的文件变更（含 unified diff）。",
    inputSchema: schema({ sessionId: sessionIdSchema }, ["sessionId"]),
    handler: async (connection, args) => {
      const result = await connection.call("change-review.pending", { sessionId: args.sessionId });
      const items = (result?.items ?? []).map((item) => ({
        path: item.path,
        status: item.status,
        addedLines: item.addedLines ?? 0,
        deletedLines: item.deletedLines ?? 0,
        unifiedDiff: item.unifiedDiff ?? null,
      }));
      return { sessionId: args.sessionId, totalCount: result?.totalCount ?? items.length, items };
    },
  },
  {
    name: "review_approve",
    description: "批准文件变更：path 指定一个文件，all=true 批准全部。",
    inputSchema: schema(
      { sessionId: sessionIdSchema, path: str("要批准的文件"), all: bool("批准全部") },
      ["sessionId"],
    ),
    handler: async (connection, args) => reviewAction(connection, args, "approve"),
  },
  {
    name: "review_reject",
    description: "驳回文件变更并回滚文件：path 指定一个文件，all=true 驳回全部。",
    inputSchema: schema(
      { sessionId: sessionIdSchema, path: str("要驳回的文件"), all: bool("驳回全部") },
      ["sessionId"],
    ),
    handler: async (connection, args) => reviewAction(connection, args, "reject"),
  },
  {
    name: "snapshot_rollback",
    description:
      "把文件回滚到某个快照（不给 snapshotId 用最新一个）；files 缺省回滚该快照涉及的全部文件。",
    inputSchema: schema(
      {
        sessionId: sessionIdSchema,
        snapshotId: str("快照 id（缺省 = 最新）"),
        files: { type: "array", items: { type: "string" }, description: "只回滚这些文件" },
      },
      ["sessionId"],
    ),
    handler: async (connection, args) => {
      let snapshotId = args.snapshotId;
      if (!snapshotId) {
        const list = await connection.call("snapshot.list", { sessionId: args.sessionId });
        const snapshots = Array.isArray(list) ? list : [];
        if (snapshots.length === 0)
          throw new ToolError("这个会话还没有快照", { code: "no_snapshot" });
        // 最新的 = 步数最大（SnapshotInfo.stepIndex）
        const latest = snapshots.reduce(
          (best, s) => ((s?.stepIndex ?? -1) > (best?.stepIndex ?? -1) ? s : best),
          snapshots[0],
        );
        snapshotId = latest?.id;
        if (!snapshotId) throw new ToolError("拿不到快照 id", { code: "no_snapshot" });
      }
      const result = await connection.call("snapshot.rollback", {
        sessionId: args.sessionId,
        snapshotId,
        ...(Array.isArray(args.files) && args.files.length > 0 ? { files: args.files } : {}),
      });
      if (!result?.ok)
        throw new ToolError(`回滚失败：${result?.error ?? "未知错误"}`, {
          code: "rollback_failed",
        });
      return { sessionId: args.sessionId, snapshotId, restoredFiles: result.restoredFiles ?? [] };
    },
  },
];

async function reviewAction(connection, args, action) {
  const verb = action === "approve" ? "批准" : "驳回";
  if (args.all === true && !args.path) {
    const result = await connection.call(`change-review.${action}All`, {
      sessionId: args.sessionId,
    });
    return { sessionId: args.sessionId, action, count: result?.count ?? 0 };
  }
  if (!args.path) throw new ToolError(`${verb}需要 path，或 all=true`, { code: "missing_path" });
  const result = await connection.call(`change-review.${action}`, {
    sessionId: args.sessionId,
    path: args.path,
  });
  if (!result?.ok)
    throw new ToolError(`${verb}失败：${result?.error ?? "未知错误"}`, { code: "review_failed" });
  return {
    sessionId: args.sessionId,
    action,
    path: args.path,
    rolledBack: result.rolledBack === true,
  };
}

/** 按 schema 查必填项和基本类型；返回错误文案或 null */
export function validateArgs(tool, args) {
  if (args === undefined || args === null)
    return tool.inputSchema.required?.length
      ? `缺少参数：${tool.inputSchema.required.join(", ")}`
      : null;
  if (typeof args !== "object" || Array.isArray(args)) return "arguments 必须是对象";
  const { properties = {}, required = [] } = tool.inputSchema;
  for (const key of Object.keys(args)) {
    if (!(key in properties))
      return `不认识的参数 "${key}"（可用：${Object.keys(properties).join(", ")}）`;
  }
  for (const key of required) {
    if (args[key] === undefined || args[key] === null || args[key] === "")
      return `缺少必填参数 "${key}"`;
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const prop = properties[key];
    if (prop.type === "string" && typeof value !== "string") return `"${key}" 应为字符串`;
    if (prop.type === "boolean" && typeof value !== "boolean") return `"${key}" 应为布尔值`;
    if (
      prop.type === "integer" &&
      !(Number.isInteger(value) && value >= (prop.minimum ?? -Infinity))
    )
      return `"${key}" 应为 ≥ ${prop.minimum ?? 0} 的整数`;
    if (prop.type === "object" && (typeof value !== "object" || Array.isArray(value)))
      return `"${key}" 应为对象`;
    if (prop.type === "array" && !Array.isArray(value)) return `"${key}" 应为数组`;
  }
  return null;
}

export const TOOL_NAMES = Object.freeze(TOOLS.map((t) => t.name));

/** tools/list 给出的形状（handler 不外传） */
export function publicToolList() {
  return TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/**
 * 工具运行时：按名字调用，必填校验，同一会话的 send 串行（多个工具调用并发到达时排队）。
 */
export function createToolRuntime(
  connection,
  { defaultSendTimeoutMs = 300_000, log = () => {} } = {},
) {
  /** sessionId → 该会话上最后一个排队中的 send 的"完成态"（永不 reject，后来的排在它后面） */
  const sendChains = new Map();
  /** 本进程建过的会话：sessionId → {sessionPath, projectPath}（agent 没在跑时重启要用）；有上限 */
  const knownSessions = new Map();

  async function send(args) {
    const sessionId = args.sessionId;
    const run = (sendChains.get(sessionId) ?? Promise.resolve()).then(() => sendNow(args));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    sendChains.set(sessionId, tail);
    try {
      return await run;
    } finally {
      // 自己是链尾且没人排在后面 → 清掉，Map 不随会话数无限长
      if (sendChains.get(sessionId) === tail) sendChains.delete(sessionId);
    }
  }

  async function sendNow(args) {
    const sessionId = args.sessionId;
    await ensureAgent(connection, {
      sessionId,
      projectPath: args.projectPath,
      known: knownSessions.get(sessionId),
    });
    if (args.waitForSettled === false) {
      await connection.call("agent.send", { sessionId, content: args.content });
      return { sessionId, status: "queued", note: "已排队；用 status / messages 查看进展" };
    }
    const timeoutMs = args.timeoutMs ?? defaultSendTimeoutMs;
    try {
      const summary = await sendAndWait(connection, {
        sessionId,
        content: args.content,
        timeoutMs,
        // MCP 没有"终端"：权限 / 提问请求不在这里自动应答也不自动取消——留给外部 Agent
        // 用 status 看到、用 respond_ui 回答；这一轮照常等它收尾（上限 timeoutMs）
        deferUi: true,
        log,
      });
      const usage = await connection.call("agent.getSessionStats", { sessionId }).catch(() => null);
      return mapRun(summary, { sessionId, usage: usage?.tokens ?? null });
    } catch (error) {
      if (error instanceof SessionError && error.code === "timeout") {
        // 超时不中止会话：告诉外部 Agent 还在跑
        return {
          sessionId,
          status: "running",
          note: `等了 ${timeoutMs}ms 还没收尾（会话仍在运行，没有中止）；用 status / messages 轮询`,
        };
      }
      if (error instanceof SessionError && error.code === "disconnected") {
        throw new ToolError(error.message, { code: "disconnected", cause: error });
      }
      throw error;
    }
  }

  async function call(name, args) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new ToolError(`没有工具 "${name}"`, { code: "unknown_tool" });
    const invalid = validateArgs(tool, args);
    if (invalid) throw new ToolError(invalid, { code: "invalid_args" });
    const result = await tool.handler(connection, args ?? {}, { send, knownSessions });
    // 本进程建过的会话记一笔，下次 agent 没在跑时能自己拉起来
    if (name === "session_create" && result?.sessionId) {
      knownSessions.set(result.sessionId, {
        sessionPath: result.sessionPath,
        projectPath: result.projectPath,
      });
      while (knownSessions.size > MAX_KNOWN_SESSIONS)
        knownSessions.delete(knownSessions.keys().next().value);
    }
    return result;
  }

  return { call, send };
}

const MAX_KNOWN_SESSIONS = 200;

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}
