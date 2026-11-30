/**
 * UI 请求（权限审批 / 提问 / 确认 / 输入）在终端的形态：渲染 + 应答 payload 构造。纯函数。
 *
 * 事件：ExtensionUIRequestEvent（src/shared/agent/protocol/index.ts），id 字段叫 `id`。
 * 应答：RPC `agent.respondUI { sessionId, requestId: id, response }`。response 的形状以**上游解析器**
 * （pi-coding-agent dist/modes/rpc/rpc-mode.js createExtensionUIContext）和前端实际发送为准：
 *   confirm          → { confirmed: boolean }              （上游读 "confirmed" in r）
 *   select / input   → { value: string }                   （上游读 "value" in r）
 *   editor           → { value: string }
 *   askUserQuestion  → { action:"responded", answers: Record<questionId, { selected: string[], text? }> }
 *                      （askUserQuestion 是 _compat 的 fork 机制，要求 action + answers，见 _compat/ui.ts）
 * 取消：{ cancelled: true }（前端 dismissById 发的就是这个；上游读 "cancelled" in r && r.cancelled）。
 * 注意 select/confirm/input **不要**包 action:"responded"——上游不看它，多一层只是噪音。
 * permissionMeta 的判别字段是 `type`（path_boundary / dangerous_bash / hook_approval /
 * permission_runtime / goal_approval）；dangerous_bash 的命令在顶层 `command`、hook 在 `hookCommand`、
 * permission_runtime 的说明在 `subject`。
 */

/** 需要人回答的交互式方法；notify / setStatus / setWidget / setTitle / set_editor_text 是单向的。 */
export const INTERACTIVE_METHODS = new Set([
  "askUserQuestion",
  "select",
  "confirm",
  "input",
  "editor",
]);

export function isInteractive(request) {
  return INTERACTIVE_METHODS.has(request?.method);
}

/** 取消应答（与前端 dismissById 一致）。 */
export const CANCEL_RESPONSE = Object.freeze({ cancelled: true });

/** 权限类请求的短标签（permissionMeta.type），普通提问返回 null。 */
export function permissionLabel(request) {
  const type = request?.permissionMeta?.type;
  if (!type) return null;
  switch (type) {
    case "dangerous_bash":
      return "权限·危险命令";
    case "path_boundary":
      return "权限·路径越界";
    case "hook_approval":
      return "权限·钩子";
    case "permission_runtime":
      return "权限";
    case "goal_approval":
      return "Goal 审批";
    default:
      return "权限";
  }
}

/** 一行说明这个请求要干什么（给 confirm 用；不打印整段）。 */
function describeSubject(request, max) {
  const meta = request.permissionMeta ?? {};
  const text =
    meta.type === "dangerous_bash"
      ? meta.command
      : meta.type === "hook_approval"
        ? meta.hookCommand
        : meta.type === "path_boundary"
          ? `${meta.toolName ?? ""} ${meta.path ?? ""}`.trim()
          : meta.type === "permission_runtime" || meta.type === "goal_approval"
            ? (meta.subject ?? meta.objective ?? meta.reason ?? "")
            : (request.message ?? "");
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 权限审批：permissions 扩展经 askUserQuestion 发出的那种——单题、permissionMeta.type === "permission_runtime"
 * （见 extensions/_compat/permissions/ask-permission.ts）。选项标签自带编号（"1. Allow once" /
 * "2. Always allow: Exact command" / "4. Deny once"…），扩展按 selected 里的完整标签匹配。
 * 终端里按权限的样子渲染：先亮出要放行的东西（命令 / 路径），y / n 一下就能答。
 */
export function isPermissionAsk(request) {
  return (
    request?.method === "askUserQuestion" &&
    request.permissionMeta?.type === "permission_runtime" &&
    (request.questions?.length ?? 0) === 1
  );
}

/** 权限请求要放行的对象：命令 / 路径 / 钩子命令（permissionMeta 是 PermissionRequest，细节在 metadata 里） */
function permissionSubject(request, max) {
  const meta = request.permissionMeta ?? {};
  const detail = meta.metadata && typeof meta.metadata === "object" ? meta.metadata : {};
  const text =
    detail.command ??
    detail.path ??
    meta.command ??
    meta.path ??
    meta.hookCommand ??
    meta.subject ??
    "";
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 权限审批的快捷应答：y = 允许一次，n = 拒绝一次，编号 = 第几个选项；认不出返回 null（交给通用解析） */
function parsePermissionAnswer(request, raw) {
  const question = request.questions[0];
  const options = question.options ?? [];
  const find = (pattern) => options.find((option) => pattern.test(String(option.label ?? "")));
  let chosen;
  if (/^(y|yes|是|允许|ok|好)$/i.test(raw)) {
    // 运行时的标签是 "1. Allow once"；别的提供方没这个字样时，第一个选项就是"放行"
    chosen = find(/^\d+\.\s*allow once\b/i) ?? find(/allow/i) ?? options[0];
  } else if (/^(n|no|否|拒绝)$/i.test(raw)) {
    chosen = find(/^\d+\.\s*deny once\b/i);
    if (!chosen) return { error: "这个请求没有「拒绝一次」的选项，请输入编号" };
  } else if (/^\d+$/.test(raw)) {
    chosen = options[Number(raw) - 1];
    if (!chosen) return { error: `请输入 1~${options.length} 的编号` };
  }
  if (!chosen) return null;
  return {
    response: { action: "responded", answers: { [question.id]: { selected: [chosen.label] } } },
  };
}

/**
 * 把一个交互请求渲染成终端多行文本（不带 ANSI 颜色；颜色由 render.mjs 决定）。
 * 返回 { lines: string[], prompt: string }：lines 是问题正文，prompt 是最后给用户的提示行。
 */
export function formatRequest(request) {
  const lines = [];
  const label = permissionLabel(request);
  switch (request.method) {
    case "confirm": {
      if (label) lines.push(`[${label}]`);
      if (request.title) lines.push(request.title);
      if (request.message) lines.push(...String(request.message).split("\n"));
      const subject = describeSubject(request, 400);
      if (subject) lines.push(subject);
      lines.push(`y = ${request.confirmText ?? "允许"}，n = ${request.cancelText ?? "拒绝"}`);
      return { lines, prompt: "允许？[y/N] " };
    }
    case "select": {
      if (label) lines.push(`[${label}]`);
      if (request.title) lines.push(request.title);
      if (request.message) lines.push(...String(request.message).split("\n"));
      const options = request.options ?? [];
      options.forEach((option, index) => lines.push(`  ${index + 1}. ${option}`));
      if (request.multiple) lines.push("（可多选，输入逗号分隔的编号）");
      return { lines, prompt: `选择编号${request.multiple ? "（逗号分隔）" : ""}: ` };
    }
    case "input":
    case "editor": {
      if (label) lines.push(`[${label}]`);
      if (request.title) lines.push(request.title);
      if (request.message) lines.push(...String(request.message).split("\n"));
      if (request.prefill) lines.push(`（预填：${request.prefill}）`);
      return { lines, prompt: `${request.placeholder ?? "输入"}: ` };
    }
    case "askUserQuestion": {
      const questions = request.questions ?? [];
      if (isPermissionAsk(request)) {
        const [question] = questions;
        lines.push(`[${label ?? "权限"}] ${request.title ?? "审批"}`);
        const subject = permissionSubject(request, 400);
        if (subject) lines.push(`  ${subject}`);
        const why = request.message ?? question.question;
        if (why && why !== request.title) lines.push(why);
        for (const option of question.options ?? []) {
          lines.push(`  ${option.label}${option.description ? ` — ${option.description}` : ""}`);
        }
        return { lines, prompt: "y = 允许一次，n = 拒绝一次，或输入编号: " };
      }
      questions.forEach((question, index) => {
        lines.push(`${index + 1}. ${question.question}`);
        question.options.forEach((option, optionIndex) => {
          lines.push(
            `   ${letter(optionIndex)}. ${option.label}${option.description ? ` — ${option.description}` : ""}`,
          );
        });
        if (question.multiSelect) lines.push("   （可多选）");
      });
      return { lines, prompt: "回答（如 1a 或 1a,2b；直接回车 = 跳过）: " };
    }
    default:
      return { lines: [request.title ?? request.message ?? "(未知请求)"], prompt: "> " };
  }
}

function letter(index) {
  return String.fromCharCode(97 + index);
}

/**
 * 把用户的终端输入解析成 respondUI 的 response。解析失败返回 { error }（不抛）。
 *   confirm: y/yes/是/允许 → confirmed；其余（含空）→ 拒绝；"c"/"cancel" → 取消
 *   select: 编号（1 基）；多选用逗号分隔；空 → 报错
 *   input/editor: 整行作为 value；"c" 单独一行 → 取消
 *   askUserQuestion: 每题一项，形如 "1a" 或 "1a,2b"（题号+选项字母）；整行空 → 取消
 *   权限审批（askUserQuestion + permission_runtime）: y = 允许一次，n = 拒绝一次，编号 = 第几个选项
 */
export function parseAnswer(request, input) {
  const raw = String(input ?? "").trim();
  // editor 里 "c" 是合法正文，不当作取消；其余交互方法 c/cancel/取消 = 取消
  if (request.method !== "editor" && /^(c|cancel|取消)$/i.test(raw)) {
    return { response: { ...CANCEL_RESPONSE } };
  }
  if (raw === "" && request.method === "askUserQuestion")
    return { response: { ...CANCEL_RESPONSE } };
  if (isPermissionAsk(request)) {
    const permission = parsePermissionAnswer(request, raw);
    // 认不出（比如写成了 1a）就交给通用的 askUserQuestion 解析
    if (permission) return permission;
  }
  switch (request.method) {
    case "confirm": {
      const confirmed = /^(y|yes|是|允许|ok|好)$/i.test(raw);
      return { response: { confirmed } };
    }
    case "select": {
      const options = request.options ?? [];
      if (raw === "") return { error: "请输入编号" };
      const picks = raw
        .split(/[,\s]+/)
        .filter(Boolean)
        .map((token) => Number(token));
      if (picks.some((n) => !Number.isInteger(n) || n < 1 || n > options.length)) {
        return { error: `请输入 1~${options.length} 的编号` };
      }
      if (!request.multiple && picks.length > 1) return { error: "只能选一个" };
      return { response: { value: picks.map((n) => options[n - 1]).join(", ") } };
    }
    case "input":
    case "editor": {
      // input/editor：整行就是 value（editor 保留换行）；input 空行 = 取消
      const line = String(input ?? "").replace(/\r?\n$/, "");
      if (request.method === "input" && line.trim() === "")
        return { response: { ...CANCEL_RESPONSE } };
      return { response: { value: request.method === "input" ? line.trim() : line } };
    }
    case "askUserQuestion": {
      const questions = request.questions ?? [];
      if (raw === "") return { response: { ...CANCEL_RESPONSE } };
      const answers = {};
      for (const part of raw.split(/[,\s]+/).filter(Boolean)) {
        // 题号 + 一个或多个选项字母（多选可写 2ac）+ 可选 =自由文本
        const match = /^(\d+)([a-z]+)(?:=(.*))?$/i.exec(part);
        if (!match) return { error: `看不懂 "${part}"：应为 题号+选项字母，如 1a（多选 2ac）` };
        const question = questions[Number(match[1]) - 1];
        if (!question) return { error: `没有第 ${match[1]} 题` };
        const answer = (answers[question.id] ??= {
          selected: [],
          ...(match[3] !== undefined ? { text: match[3] } : {}),
        });
        for (const letterChar of match[2].toLowerCase()) {
          const optionIndex = letterChar.charCodeAt(0) - 97;
          const option = question.options[optionIndex];
          if (!option) return { error: `第 ${match[1]} 题没有选项 ${letterChar}` };
          if (!answer.selected.includes(option.label)) answer.selected.push(option.label);
        }
        if (match[3] !== undefined) answer.text = match[3];
      }
      // 单选题只能选一个
      for (const question of questions) {
        const answer = answers[question.id];
        if (answer && !question.multiSelect && answer.selected.length > 1) {
          return { error: `第 ${questions.indexOf(question) + 1} 题只能选一个` };
        }
      }
      return { response: { action: "responded", answers } };
    }
    default:
      return { response: { value: raw } };
  }
}
