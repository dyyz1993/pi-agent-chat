/**
 * REPL 的 `/` 命令：每条 = 若干 RPC + 结果格式化，不碰终端（可单测）。
 *
 * 返回 { lines: string[], data?, ...指令 }；入口负责打印，以及执行会话级副作用：
 *   switchTo: { sessionId, sessionPath }  切换会话（入口先 stop 当前 agent，再 openSession）
 *   newSession: true                      新建会话
 *   waitRun: true                         已有一轮开始了（/resume continue），入口按"只等收尾"渲染
 *   quit: true                            退出
 * RPC 抛错不在这里吞：交给入口打印。
 */

import { findSessionByIdPrefix, isInteractive, listSessions, stopRun } from "./session.mjs";

/** [名字, 用法, 说明]；/help 按这个顺序打印。 */
export const COMMANDS = [
  ["help", "/help", "列出命令"],
  ["sessions", "/sessions", "列出当前项目的会话（* = 当前）"],
  ["switch", "/switch <id 或前缀>", "切换到某个会话"],
  ["new", "/new", "新建会话"],
  ["model", "/model [关键词 | provider/id]", "列出 / 筛选 / 切换模型"],
  ["compact", "/compact [说明]", "压缩上下文"],
  ["stop", "/stop", "停止当前运行"],
  ["status", "/status", "运行状态 / 模型 / 队列 / 上下文占用 / 未决请求"],
  ["review", "/review", "列出待审变更"],
  ["approve", "/approve <路径 | all>", "批准变更"],
  ["reject", "/reject <路径 | all>", "驳回变更（回滚文件）"],
  ["resume", "/resume [continue]", "查看中断状态；continue = 在原上下文上续跑"],
  ["todo", "/todo", "待办清单"],
  ["quit", "/quit", "退出（Ctrl-D 同样退出）"],
];

const QUIT_ALIASES = new Set(["quit", "exit", "q"]);

export async function runCommand(connection, { text, projectPath, sessionId, sessionPath }) {
  const [name = "", ...rest] = text.replace(/^\/+/, "").split(/\s+/);
  const ctx = { connection, projectPath, sessionId, sessionPath, arg: rest.join(" ").trim() };
  switch (name) {
    case "help":
    case "?":
      return {
        lines: COMMANDS.map(([, usage, desc]) => `  ${usage.padEnd(32)}${desc}`),
        data: COMMANDS,
      };
    case "sessions":
      return sessionsCmd(ctx);
    case "switch":
      return switchCmd(ctx);
    case "new":
      return { lines: ["已切到新会话"], newSession: true };
    case "model":
      return modelCmd(ctx);
    case "compact":
      return compactCmd(ctx);
    case "stop":
      return stopCmd(ctx);
    case "status":
      return statusCmd(ctx);
    case "review":
      return reviewCmd(ctx);
    case "approve":
    case "reject":
      return reviewActionCmd(ctx, name);
    case "resume":
      return resumeCmd(ctx);
    case "todo":
      return todoCmd(ctx);
    case "":
      return { lines: ["/help 看命令列表"] };
    default:
      if (QUIT_ALIASES.has(name)) return { lines: [], quit: true };
      return { lines: [`未知命令 /${name}，/help 看列表`] };
  }
}

async function sessionsCmd({ connection, projectPath, sessionId }) {
  const sessions = (await listSessions(connection, projectPath))
    .slice()
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const lines = sessions.slice(0, 30).map((s) => {
    const title = truncate(String(s.name || s.firstMessage || ""), 60);
    return `${s.sessionId === sessionId ? "*" : " "} ${s.sessionId.slice(0, 8)}  ${String(s.status ?? "").padEnd(7)} ${String(s.messageCount ?? 0).padStart(4)} 条  ${fmtTime(s.updatedAt)}  ${title}`.trimEnd();
  });
  return { lines: sessions.length ? lines : ["（这个项目还没有会话）"], data: sessions };
}

async function switchCmd({ connection, projectPath, arg }) {
  if (!arg) return { lines: ["用法：/switch <id 或前缀>（/sessions 看列表）"] };
  const meta = await findSessionByIdPrefix(connection, projectPath, arg);
  if (!meta)
    return { lines: [`找不到会话 "${arg}"（按当前项目找；别的项目的会话要先 --project）`] };
  return {
    lines: [`切换到 ${meta.sessionId}`],
    switchTo: { sessionId: meta.sessionId, sessionPath: meta.sessionPath },
  };
}

async function modelCmd({ connection, sessionId, arg }) {
  const models = await connection.call("agent.getAvailableModels", { sessionId });
  const state = await connection.call("agent.getState", { sessionId });
  const current = state?.model ? `${state.model.provider}/${state.model.id}` : null;
  const keyOf = (m) => `${m.provider}/${m.id}`;
  const row = (m) =>
    `${keyOf(m) === current ? "*" : " "} ${keyOf(m).padEnd(44)} ${m.name ?? ""}${m.reasoning ? "  reasoning" : ""}  ctx ${fmtCount(m.contextWindow)}`.trimEnd();
  if (!arg) return { lines: models.map(row), data: models };

  const q = arg.toLowerCase();
  const matches = models.filter(
    (m) =>
      keyOf(m).toLowerCase().includes(q) ||
      m.id.toLowerCase() === q ||
      (m.name ?? "").toLowerCase().includes(q),
  );
  if (matches.length > 1)
    return { lines: ["多个匹配，写全 provider/id：", ...matches.map(row)], data: matches };
  // 一个匹配 → 用它；没匹配 → 原样交给 server（可能是列表里没有的 provider/id），报错由 server 给
  const target = matches.length === 1 ? keyOf(matches[0]) : arg;
  const result = await connection.call("agent.setModel", { sessionId, model: target });
  return { lines: [`模型 → ${result.provider}/${result.id}`], data: result };
}

async function compactCmd({ connection, sessionId, arg }) {
  const result = await connection.call("agent.compact", {
    sessionId,
    ...(arg ? { customInstructions: arg } : {}),
  });
  const summary = String(result?.summary ?? "");
  const head = summary
    .split("\n")
    .filter((line) => line.trim())
    .slice(0, 5);
  return {
    lines: [
      `已压缩：${fmtCount(result?.tokensBefore)} tokens → 摘要 ${summary.length} 字`,
      ...head.map((line) => `  ${truncate(line, 120)}`),
    ],
    data: result,
  };
}

async function stopCmd({ connection, sessionId }) {
  const line = await stopRun(connection, sessionId, { waitMs: 5_000 }).then(
    () => "已停止",
    (error) =>
      error?.code === "timeout"
        ? "停止信号已发，5s 内未收尾（/status 查看）"
        : Promise.reject(error),
  );
  return { lines: [line] };
}

async function statusCmd({ connection, sessionId }) {
  const [status, state, queue, usage] = await Promise.all([
    connection.call("agent.getStatus", { sessionId }),
    connection.call("agent.getState", { sessionId }).catch(() => null),
    connection.call("agent.getQueue", { sessionId }).catch(() => null),
    connection.call("agent.getContextUsage", { sessionId }).catch(() => null),
  ]);
  const lines = [
    `会话 ${sessionId}`,
    `运行状态：${status?.status ?? "未知"}${state?.isStreaming ? "（streaming）" : ""}`,
  ];
  if (state?.model) {
    lines.push(
      `模型：${state.model.provider}/${state.model.id}${state.thinkingLevel ? `  thinking=${state.thinkingLevel}` : ""}`,
    );
  }
  if (queue)
    lines.push(
      `队列：steer ${queue.steering?.length ?? 0} 条，followUp ${queue.followUp?.length ?? 0} 条`,
    );
  if (usage?.tokens != null) {
    const percent =
      typeof usage.percent === "number"
        ? `${usage.percent < 1 ? usage.percent.toFixed(2) : Math.round(usage.percent)}%`
        : "?";
    lines.push(
      `上下文：${fmtCount(usage.tokens)} / ${fmtCount(usage.contextWindow)} tokens（${percent}）`,
    );
  }
  const pending = (state?.pendingUIRequests ?? []).filter(isInteractive);
  if (pending.length > 0) {
    lines.push(
      `未决请求 ${pending.length} 个：`,
      ...pending.map((r) => `  ${r.id}  ${r.method}  ${r.title ?? ""}`.trimEnd()),
    );
  }
  return { lines, data: { status, state, queue, usage } };
}

async function reviewCmd({ connection, sessionId }) {
  const result = await connection.call("change-review.pending", { sessionId });
  if (!result?.items?.length) return { lines: ["没有待审变更"], data: result };
  const rows = result.items.map(
    (item) => `[${item.status}] ${item.path}  +${item.addedLines ?? 0} -${item.deletedLines ?? 0}`,
  );
  return { lines: [`待审 ${result.totalCount ?? result.items.length} 项`, ...rows], data: result };
}

async function reviewActionCmd({ connection, sessionId, arg }, action) {
  if (!arg) return { lines: [`用法：/${action} <路径 | all>（/review 看列表）`] };
  const verb = action === "approve" ? "批准" : "驳回";
  if (arg.toLowerCase() === "all") {
    const result = await connection.call(`change-review.${action}All`, { sessionId });
    return { lines: [`已${verb} ${result.count} 项`], data: result };
  }
  const result = await connection.call(`change-review.${action}`, { sessionId, path: arg });
  if (!result?.ok) return { lines: [`${verb}失败：${result?.error ?? "未知错误"}`], data: result };
  return { lines: [`已${verb} ${arg}${result.rolledBack ? "（文件已回滚）" : ""}`], data: result };
}

async function resumeCmd({ connection, sessionId, arg }) {
  const status = await connection.call("agent.getResumeStatus", { sessionId });
  if (["continue", "c", "go"].includes(arg.toLowerCase())) {
    if (!status?.supported)
      return { lines: ["运行时不支持续跑（run-resume 扩展未加载）"], data: status };
    if (!status.canContinue)
      return { lines: [`现在不能续跑：${status.reason ?? ""}`], data: status };
    const result = await connection.call("agent.continue", { sessionId });
    if (!result?.started) return { lines: [`续跑没启动：${result.reason ?? ""}`], data: result };
    return { lines: ["已续跑（接着上次的上下文）"], waitRun: true, data: result };
  }
  if (!status?.supported)
    return { lines: ["运行时不支持续跑（run-resume 扩展未加载）"], data: status };
  if (status.canContinue) {
    const it = status.interrupted ?? {};
    const when = it.at ? `，${fmtTime(it.at)}` : "";
    return {
      lines: [
        `上一轮中断（${it.kind ?? "?"}${it.errorDetail ? `：${it.errorDetail}` : ""}${when}）`,
        "可续跑：/resume continue",
      ],
      data: status,
    };
  }
  return { lines: [`没有可续跑的中断（${status.reason ?? "not_interrupted"}）`], data: status };
}

async function todoCmd({ connection, sessionPath }) {
  const result = await connection.call("todo.list", { sessionPath });
  const todos = (result?.todos ?? []).filter((t) => !t.deleted);
  if (todos.length === 0) return { lines: ["（没有待办）"], data: result };
  return {
    lines: todos.map(
      (t) => `${t.done ? "[x]" : "[ ]"} #${t.id} ${t.text}${t.priority ? `  (${t.priority})` : ""}`,
    ),
    data: result,
  };
}

function truncate(text, max) {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function fmtTime(ms) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${sameYear ? "" : `${d.getFullYear()}-`}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtCount(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return String(n ?? "?");
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}
