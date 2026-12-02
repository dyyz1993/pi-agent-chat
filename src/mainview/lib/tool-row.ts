/**
 * 工具一行式（用户 2026-12-02 的方向：「每一个工具一行，这样才是最快的方案。需要的话再展开看详细的信息」）：
 * 把一次工具调用压成「动词 + 图标 + 目标 + 状态」一行；点开才看原来的整张卡。
 * 纯函数，给 ContentBlockRenderer（compact 模式）和 turn-grouping（过程开关上的计数）用。
 */
import type { ContentBlock } from "../types";

/** 工具的类别 = 行首要显示的动词 */
export type ToolKind = "read" | "exec" | "edit" | "write" | "search" | "web" | "ask" | "other";

/** 行尾的状态（和 ToolExecutionStatus 对齐；unknown = 还没结果，按运行中画） */
export type ToolRowStatus = "running" | "done" | "error" | "background" | "terminated" | "unknown";

export type ToolRowIcon = "file" | "image" | "terminal" | "edit" | "search" | "globe" | "bot" | "tool";

export interface ToolRowSummary {
  kind: ToolKind;
  /** 文件名 / 命令说明 / 搜索词 / 网址……一行里显示的目标 */
  target: string;
  icon: ToolRowIcon;
  status: ToolRowStatus;
  /** 跑了多久（毫秒），有起止时间才算 */
  durationMs?: number;
  /** exec 类：完整的命令（点开后先画一行 `$ 命令`，再画输出） */
  command?: string;
  /** 文件类（read / edit / write）：工具参数里的原始路径——点这一行 = 在右侧「文件」面板里打开 */
  path?: string;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|ico)$/i;

const READ_TOOLS = new Set(["read", "read_file", "view", "readfile", "cat", "open_file"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "multi_edit", "apply_patch", "applypatch", "patch", "str_replace_editor", "str_replace"]);
const WRITE_TOOLS = new Set(["write", "write_file", "create", "create_file", "writefile"]);
const EXEC_TOOLS = new Set([
  "bash",
  "bash-ext",
  "bash_ext",
  "shell",
  "run_terminal_cmd",
  "exec",
  "execute",
  "run_command",
  "bash_output",
  "bash_kill",
  "bash_background",
  "python",
  "node",
]);
const SEARCH_TOOLS = new Set(["grep", "glob", "find", "find_file", "search", "search_files", "ls", "list_dir", "list_directory", "list", "file_search", "ripgrep"]);
const WEB_TOOLS = new Set(["web-fetch", "webfetch", "web_fetch", "fetch", "web-search", "websearch", "web_search", "browser", "browser_check"]);
const ASK_TOOLS = new Set(["ask-user-question", "ask_user_question", "askuserquestion", "ask", "question"]);

/** 工具名 → 类别（大小写、mcp 前缀都不敏感；不认识的归 other） */
export function classifyTool(toolName: string): ToolKind {
  const name = toolName.trim().toLowerCase().replace(/^mcp__/, "");
  if (READ_TOOLS.has(name)) return "read";
  if (EDIT_TOOLS.has(name)) return "edit";
  if (WRITE_TOOLS.has(name)) return "write";
  if (EXEC_TOOLS.has(name)) return "exec";
  if (SEARCH_TOOLS.has(name)) return "search";
  if (WEB_TOOLS.has(name)) return "web";
  if (ASK_TOOLS.has(name)) return "ask";
  return "other";
}

export function isToolLikeBlock(block: ContentBlock): block is Extract<ContentBlock, { type: "toolCall" | "toolResult" | "toolExecution" }> {
  return block.type === "toolCall" || block.type === "toolResult" || block.type === "toolExecution";
}

function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function firstLine(s: string, max = 90): string {
  const line = s.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** execBlock.args 是 JSON 字符串；解析不出来就当空对象 */
function parseArgs(args: string | undefined): Record<string, unknown> {
  if (!args) return {};
  try {
    const parsed: unknown = JSON.parse(args);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function stringArg(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function pickTarget(kind: ToolKind, toolName: string, args: Record<string, unknown>): string {
  switch (kind) {
    case "read":
    case "edit":
    case "write": {
      const path = stringArg(args, ["path", "file_path", "filePath", "filename", "file", "uri"]);
      return path ? basename(path) : toolName;
    }
    case "exec": {
      // 模型给的说明（description）优先，和 ZCode 的「已执行 Write captions…」一样；没有就取命令第一行
      const description = stringArg(args, ["description", "desc", "summary", "intent"]);
      if (description) return firstLine(description, 110);
      const command = stringArg(args, ["command", "cmd", "script", "code"]);
      return command ? firstLine(command) : toolName;
    }
    case "search":
      return stringArg(args, ["pattern", "query", "q", "search", "glob", "path", "dir", "directory"]) || toolName;
    case "web":
      return stringArg(args, ["url", "query", "q", "prompt", "search"]) || toolName;
    case "ask":
      return stringArg(args, ["question", "prompt", "message", "text"]) || toolName;
    default:
      return toolName.replace(/^mcp__/i, "");
  }
}

function pickIcon(kind: ToolKind, args: Record<string, unknown>): ToolRowIcon {
  if (kind === "exec") return "terminal";
  if (kind === "search") return "search";
  if (kind === "web") return "globe";
  if (kind === "ask") return "bot";
  if (kind === "edit") return "edit";
  if (kind === "read" || kind === "write") {
    const path = stringArg(args, ["path", "file_path", "filePath", "filename", "file", "uri"]);
    return IMAGE_EXT.test(path) ? "image" : "file";
  }
  return "tool";
}

/**
 * 一次工具调用的行摘要。三种块都能喂：toolCall（还在跑）/ toolResult（有结果）/ toolExecution（合并后的）。
 * 不是工具块返回 null。
 */
export function summarizeToolBlock(block: ContentBlock): ToolRowSummary | null {
  if (!isToolLikeBlock(block)) return null;
  let toolName: string;
  let args: string | undefined;
  let status: ToolRowStatus;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  if (block.type === "toolCall") {
    toolName = block.name;
    args = block.input;
    status = "running";
  } else if (block.type === "toolResult") {
    toolName = block.toolName;
    args = block.args;
    status = block.isError ? "error" : "done";
  } else {
    toolName = block.toolName;
    args = block.args;
    status = block.status;
    startedAt = block.startedAt;
    endedAt = block.endedAt;
  }
  const kind = classifyTool(toolName);
  const parsedArgs = parseArgs(args);
  const durationMs =
    typeof startedAt === "number" && typeof endedAt === "number" && endedAt >= startedAt
      ? endedAt - startedAt
      : undefined;
  const command = kind === "exec" ? stringArg(parsedArgs, ["command", "cmd", "script", "code"]) : "";
  const path =
    kind === "read" || kind === "edit" || kind === "write"
      ? stringArg(parsedArgs, ["path", "file_path", "filePath", "filename", "file", "uri"])
      : "";
  return {
    kind,
    target: pickTarget(kind, toolName, parsedArgs),
    icon: pickIcon(kind, parsedArgs),
    status,
    durationMs,
    ...(command ? { command } : {}),
    ...(path ? { path } : {}),
  };
}

/** 一轮里各类工具的次数（过程开关上显示「已读 3 · 已执行 18 · 已改 1」）；other 不显示 */
export interface ToolKindCounts {
  read: number;
  exec: number;
  edit: number;
  write: number;
  search: number;
  web: number;
  ask: number;
}

export function emptyToolKindCounts(): ToolKindCounts {
  return { read: 0, exec: 0, edit: 0, write: 0, search: 0, web: 0, ask: 0 };
}

export function addToolBlockToCounts(counts: ToolKindCounts, block: ContentBlock): ToolKindCounts {
  const summary = summarizeToolBlock(block);
  if (!summary || summary.kind === "other") return counts;
  // 同一次调用在消息里可能同时有 toolCall 和 toolResult（没合并时）：按 toolCallId 去重交给调用方，这里只加
  counts[summary.kind] += 1;
  return counts;
}
