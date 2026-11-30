/**
 * 渲染：把 applyEvent 的动作和摘要打到终端。两种模式：
 *   人读（默认）：stdout 只放模型回答正文；工具状态 / 笔记 / 问题 / 结果行走 stderr
 *                （这样 `-p "..." > out.md` 得到的就是纯回答）
 *   --json：stdout 每个动作一行 JSON（{type, ...action}），最后一行是结果对象；警告走 stderr
 * 输出目标可注入（stdout / stderr），便于测试。
 */

const PREFIX = {
  tool: "⚙ ",
  toolDone: "✓ ",
  toolError: "✗ ",
};

export function createRenderer({
  json = false,
  showThinking = false,
  /** 只输出最终回答（人读模式：正文 + 结果行；JSON 模式：只有结果行）。问题和警告不受影响。 */
  quiet = false,
  out = process.stdout,
  err = process.stderr,
} = {}) {
  let lineOpen = false;
  /** stdout 上最后写出的字符（结果行前只在正文没换行时补一个） */
  let lastWritten = "";
  const write = (text) => {
    out.write(text);
    if (text.length > 0) lastWritten = text[text.length - 1];
  };
  const writeRaw = (text) => out.write(text);
  const diag = (text) => err.write(text);
  const eol = () => {
    if (lineOpen) {
      write("\n");
      lineOpen = false;
    }
  };

  const renderAction = (action) => {
    if (json) {
      if (!quiet) write(`${JSON.stringify({ type: action.kind, ...stripKind(action) })}\n`);
      return;
    }
    switch (action.kind) {
      case "text_delta":
        if (quiet) break;
        write(action.delta);
        lineOpen = !action.delta.endsWith("\n");
        break;
      case "thinking_delta":
        if (!quiet && showThinking) {
          write(action.delta);
          lineOpen = true;
        }
        break;
      case "tool_start":
        if (quiet) break;
        eol();
        diag(`${PREFIX.tool}${action.name}${describeArgs(action.args)}\n`);
        break;
      case "tool_end":
        if (quiet) break;
        eol();
        diag(
          `${action.isError ? PREFIX.toolError : PREFIX.toolDone}${action.name}${action.durationMs !== undefined ? ` (${fmtMs(action.durationMs)})` : ""}${action.output ? ` — ${action.output}` : ""}\n`,
        );
        break;
      case "note":
        eol();
        diag(`· ${action.text}\n`);
        break;
      case "start":
      case "ui_request":
      case "ui_resolved":
      case "settled":
        if (action.kind !== "ui_request" && action.kind !== "ui_resolved") eol();
        break;
      default:
        break;
    }
  };

  return {
    json,
    /** 一个渲染动作。 */
    action(action) {
      renderAction(action);
    },
    /** 一行说明（不参与流式）。JSON 模式下也写 stderr：stdout 保持纯 JSON，stderr 给人看。 */
    info(text) {
      eol();
      diag(`${text}\n`);
    },
    /** 非致命问题。 */
    warn(text) {
      eol();
      diag(`! ${text}\n`);
    },
    /** 最终结果。 */
    result(summary) {
      eol();
      if (json) {
        writeRaw(`${JSON.stringify({ type: "result", ...summary })}\n`);
        return;
      }
      if (quiet) {
        if (summary.text) write(`${summary.text}${summary.text.endsWith("\n") ? "" : "\n"}`);
      } else {
        // 正文和结果行之间空一行（正文已空一行就不重复）
        if (lastWritten !== "\n" && lastWritten !== "") write("\n");
        write("\n");
      }
      const label =
        {
          done: "完成",
          aborted: "已中止",
          error: "出错",
          length: "因长度截断",
          unsettled: "未收尾",
        }[summary.outcome] ?? summary.outcome;
      diag(`— ${label}${summary.errorMessage ? `：${summary.errorMessage}` : ""}\n`);
      if (summary.tools.length > 0) {
        const failed = summary.tools.filter((t) => t.isError).length;
        diag(`  工具 ${summary.tools.length} 次${failed ? `（${failed} 次失败）` : ""}\n`);
      }
      for (const note of summary.notes) diag(`  · ${note}\n`);
    },
    /** 请求用户输入前先把问题打出来（stdin 由入口管）。 */
    request(request, formatted) {
      eol();
      if (json) {
        write(
          `${JSON.stringify({
            type: "ui_request",
            method: request.method,
            id: request.id,
            permission: request.permissionMeta?.type ?? null,
            lines: formatted.lines,
          })}\n`,
        );
        return;
      }
      for (const line of formatted.lines) diag(`${line}\n`);
      diag(formatted.prompt);
    },
    /** 问题提示行上的补充文本（回显答案 / 换行）。 */
    requestLine(text) {
      diag(text);
    },
    /** 答案看不懂：人读模式打一行错误（光标另起一行，入口会重新提问）；JSON 模式给一行事件。 */
    requestError(request, error) {
      if (json) {
        write(`${JSON.stringify({ type: "ui_error", id: request.id, error })}\n`);
        return;
      }
      diag(`\n! ${error}\n`);
    },
    eol,
  };
}

function stripKind(action) {
  const rest = { ...action };
  delete rest.kind;
  return rest;
}

function describeArgs(args) {
  if (args === undefined || args === null) return "";
  try {
    const s = typeof args === "string" ? args : JSON.stringify(args);
    return s.length > 100 ? ` ${s.slice(0, 100)}…` : ` ${s}`;
  } catch {
    return "";
  }
}

export function fmtMs(ms) {
  if (ms === undefined || ms === null) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}
