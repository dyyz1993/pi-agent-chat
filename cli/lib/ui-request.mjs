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
 */
export function parseAnswer(request, input) {
  const raw = String(input ?? "").trim();
  // editor 里 "c" 是合法正文，不当作取消；其余交互方法 c/cancel/取消 = 取消
  if (request.method !== "editor" && /^(c|cancel|取消)$/i.test(raw)) {
    return { response: { ...CANCEL_RESPONSE } };
  }
  if (raw === "" && request.method === "askUserQuestion")
    return { response: { ...CANCEL_RESPONSE } };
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
