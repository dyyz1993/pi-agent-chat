/**
 * remote-ssh 的工具覆盖（ssh-command）：上游内置 read / write / edit / ls / find
 * / grep 的同名覆盖。
 *
 * 机制（上游 1.6.1 实测，agent-session._refreshToolRegistry）：扩展注册的工具按
 * 名字放进 registry 时覆盖内置定义（`toolRegistry.set` 的写入顺序扩展在后），
 * 同名注册在 reload/重注册时按"替换"处理并 refreshTools。因此覆盖工具的参数
 * schema 与返回形状直接复用上游官方工厂（createReadToolDefinition(cwd,
 * { operations })），app 的工具卡片无差别；grep 上游走本机 ripgrep、operations
 * 接口只为搜索工具留了 isDirectory（注释明说 "Override the tool's execute() for
 * remote search"），所以 grep 用自定义 execute（schema 逐字段照抄上游
 * grepSchema，输出复用上游的 truncateLine/truncateHead 形状）。
 *
 * enabled → 远端 operations 注入的工厂；disabled → 无 options 的官方工厂（行为
 * 与内置一致，同名工具回到本机实现）。bash 不在这里：bash-ext 已按
 * pi.getToolOperationsProvider()?.bash 路由（compat 槽由 index.ts set/clear）。
 */

import {
  DEFAULT_MAX_BYTES,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  formatSize,
  truncateHead,
  truncateLine,
  type GrepToolDetails,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  createSshRunner,
  mapLocalPathToRemote,
  shellQuote,
  type RemoteSshConfig,
  type RemoteSshOperations,
  type SshRunner,
} from "./operations.ts";

/** 上游 grep 单行截断长度（dist truncate.js GREP_MAX_LINE_LENGTH，根入口未导出）。 */
const GREP_MAX_LINE_LENGTH = 500;
/** 上游 grep 缺省 limit（dist grep.js DEFAULT_LIMIT）。 */
const GREP_DEFAULT_LIMIT = 100;

type ReadToolDefinition = ReturnType<typeof createReadToolDefinition>;
type WriteToolDefinition = ReturnType<typeof createWriteToolDefinition>;
type EditToolDefinition = ReturnType<typeof createEditToolDefinition>;
type LsToolDefinition = ReturnType<typeof createLsToolDefinition>;
type FindToolDefinition = ReturnType<typeof createFindToolDefinition>;
type GrepToolDefinition = ReturnType<typeof createGrepToolDefinition>;

export interface RemoteBackedToolDefinitions {
  read: ReadToolDefinition;
  write: WriteToolDefinition;
  edit: EditToolDefinition;
  ls: LsToolDefinition;
  find: FindToolDefinition;
  grep: GrepToolDefinition;
}

/**
 * disabled 状态的同名本地定义：与内置工厂完全一致（cwd 相同、无自定义
 * operations），注册它们等于把覆盖退回本机行为。
 */
export function createLocalDefaultToolDefinitions(cwd: string): RemoteBackedToolDefinitions {
  return {
    read: createReadToolDefinition(cwd),
    write: createWriteToolDefinition(cwd),
    edit: createEditToolDefinition(cwd),
    ls: createLsToolDefinition(cwd),
    find: createFindToolDefinition(cwd),
    grep: createGrepToolDefinition(cwd),
  };
}

/**
 * enabled 状态的远端覆盖定义：文件类工具经官方工厂注入 remote operations；
 * grep 用自定义 execute 走远端 grep。
 */
export function createRemoteBackedToolDefinitions(
  cwd: string,
  getOperations: () => RemoteSshOperations | undefined,
  getConfig: () => RemoteSshConfig | undefined,
): RemoteBackedToolDefinitions {
  const requireOperations = (): RemoteSshOperations => {
    const operations = getOperations();
    if (!operations) {
      throw new Error("Remote SSH is not configured; tool operations are unavailable");
    }
    return operations;
  };
  return {
    read: createReadToolDefinition(cwd, { operations: requireOperations().read }),
    write: createWriteToolDefinition(cwd, { operations: requireOperations().write }),
    edit: createEditToolDefinition(cwd, { operations: requireOperations().edit }),
    ls: createLsToolDefinition(cwd, { operations: requireOperations().ls }),
    find: createFindToolDefinition(cwd, { operations: requireOperations().find }),
    grep: createRemoteGrepToolDefinition(cwd, getConfig),
  };
}

// ── grep：schema 逐字段照抄上游 dist grep.js grepSchema ─────────────────────

const grepSchema = Type.Object({
  pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
  path: Type.Optional(
    Type.String({ description: "Directory or file to search (default: current directory)" }),
  ),
  glob: Type.Optional(
    Type.String({
      description:
        "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
    }),
  ),
  ignoreCase: Type.Optional(
    Type.Boolean({ description: "Case-insensitive search (default: false)" }),
  ),
  literal: Type.Optional(
    Type.Boolean({
      description: "Treat pattern as literal string instead of regex (default: false)",
    }),
  ),
  context: Type.Optional(
    Type.Number({
      description: "Number of lines to show before and after each match (default: 0)",
    }),
  ),
  limit: Type.Optional(
    Type.Number({ description: "Maximum number of matches to return (default: 100)" }),
  ),
});

interface RemoteGrepLine {
  /** 远端绝对路径（渲染时相对化/basename）。 */
  absolutePath: string;
  lineNumber: number;
  text: string;
  isMatch: boolean;
}

/**
 * 自定义同名 grep：远端 `grep -RE/-F` 缓冲执行 → 上游输出形状
 * （`relPath:line: text` / `relPath-line- text` + 截断/limit notices + details）。
 * 与上游本机 ripgrep 的已知偏差（如实）：无 .gitignore 语义（远端 grep 不读）；
 * glob 以 grep --include 尽力匹配（只支持无 "/" 的 basename 模式）；limit 在
 * 全量输出后裁剪（不在流中提前终止）。其余（行格式、单行/整体截断、notices、
 * details、"No matches found"）与上游一致。
 */
export function createRemoteGrepToolDefinition(
  cwd: string,
  getConfig: () => RemoteSshConfig | undefined,
  runnerOverride?: SshRunner,
): GrepToolDefinition {
  const description = [
    "Search file contents for patterns on the remote host over SSH (grep -R).",
    "Returns matching lines as 'path:line: text'. Output is truncated to the match limit or 50KB (whichever is hit first).",
  ].join(" ");
  return {
    name: "grep",
    label: "grep",
    description,
    promptSnippet: "Search file contents for patterns",
    parameters: grepSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }
      const config = getConfig();
      if (!config) {
        throw new Error(
          "Remote SSH is not configured; the grep tool requires a configured remote host",
        );
      }
      const runner = runnerOverride ?? createSshRunner(config);
      const localCwd = config.localCwd ?? ctx?.cwd ?? cwd;
      const searchDir = params.path || ".";
      const searchPath = resolveSearchPath(searchDir, ctx?.cwd || cwd);
      const remoteSearchPath = mapLocalPathToRemote(searchPath, localCwd, config.remoteCwd);
      const isDirectory = await runner
        .run(`test -d ${shellQuote(remoteSearchPath)}`)
        .then((result) => result.exitCode === 0);
      const contextValue = params.context && params.context > 0 ? Math.floor(params.context) : 0;
      const effectiveLimit = Math.max(1, Math.floor(params.limit ?? GREP_DEFAULT_LIMIT));

      const flags = [
        `-${params.literal ? "F" : "E"}${params.ignoreCase ? "i" : ""}`,
        "-R",
        "-n",
        "-H",
        "--color=never",
      ];
      const command = [
        "grep",
        ...flags,
        ...buildGrepIncludeArgs(params.glob),
        ...(contextValue > 0 ? ["-C", String(contextValue)] : []),
        "--",
        shellQuote(params.pattern),
        shellQuote(remoteSearchPath),
      ].join(" ");
      const result = await runner.run(command, { signal });
      signal?.throwIfAborted();
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        const stderr = result.stderr.toString("utf-8").trim();
        throw new Error(stderr || `grep exited with code ${String(result.exitCode)}`);
      }
      const stdout = result.stdout.toString("utf-8");
      const parsedLines = parseRemoteGrepLines(stdout);
      const matchCount = parsedLines.filter((line) => line.isMatch).length;
      if (matchCount === 0) {
        return { content: [{ type: "text", text: "No matches found" }], details: undefined };
      }

      const rendered = renderGrepOutput(parsedLines, {
        searchRootIsDirectory: isDirectory,
        remoteSearchRoot: remoteSearchPath,
        effectiveLimit,
      });
      let output = rendered.output;
      const details: GrepToolDetails = {};
      const notices: string[] = [];
      if (rendered.matchLimitReached) {
        notices.push(
          `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
        );
        details.matchLimitReached = effectiveLimit;
      }
      if (rendered.truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = rendered.truncation;
      }
      if (rendered.linesTruncated) {
        notices.push(
          `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
        );
        details.linesTruncated = true;
      }
      if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
      return {
        content: [{ type: "text", text: output }],
        details: Object.keys(details).length > 0 ? details : undefined,
      };
    },
  };
}

function buildGrepIncludeArgs(glob: string | undefined): string[] {
  if (!glob || glob.includes("/")) return [];
  // grep --include 只按 basename 匹配；带 "/" 的模式无法表达，忽略（fork 同样
  // 不支持 glob；上游 rg 的 --glob 语义无法在远端 grep 上复刻）。
  return ["--include", shellQuote(glob)];
}

function resolveSearchPath(searchDir: string, cwd: string): string {
  if (searchDir.startsWith("/")) return searchDir;
  return `${cwd.replace(/\/+$/, "")}/${searchDir}`;
}

interface RemoteGrepRenderOptions {
  searchRootIsDirectory: boolean;
  remoteSearchRoot: string;
  effectiveLimit: number;
}

function renderGrepOutput(
  parsedLines: RemoteGrepLine[],
  options: RemoteGrepRenderOptions,
): {
  output: string;
  truncation: TruncationResult;
  matchLimitReached: boolean;
  linesTruncated: boolean;
} {
  const matchCount = parsedLines.filter((line) => line.isMatch).length;
  const matchLimitReached = matchCount > options.effectiveLimit;
  let shownMatches = 0;
  const outputLines: string[] = [];
  let outputBytes = 0;
  let linesTruncated = false;
  for (const line of parsedLines) {
    if (line.isMatch) {
      if (shownMatches >= options.effectiveLimit) break;
      shownMatches += 1;
    }
    const { text: truncatedText, wasTruncated } = truncateLine(line.text, GREP_MAX_LINE_LENGTH);
    if (wasTruncated) linesTruncated = true;
    const relativePath = formatGrepPath(line.absolutePath, options);
    const formatted = line.isMatch
      ? `${relativePath}:${line.lineNumber}: ${truncatedText}`
      : `${relativePath}-${line.lineNumber}- ${truncatedText}`;
    if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(formatted);
    outputBytes += Buffer.byteLength(formatted, "utf-8") + 1;
  }
  const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  truncation.totalLines = parsedLines.length;
  truncation.totalBytes = outputBytes - 1;
  return { output: truncation.content, truncation, matchLimitReached, linesTruncated };
}

/** 与上游 formatPath 同语义：目录搜索内相对化，其余取 basename。 */
function formatGrepPath(absolutePath: string, options: RemoteGrepRenderOptions): string {
  if (options.searchRootIsDirectory) {
    const normalizedRoot = options.remoteSearchRoot.replace(/\/+$/, "");
    if (absolutePath.startsWith(`${normalizedRoot}/`)) {
      return absolutePath.slice(normalizedRoot.length + 1);
    }
  }
  const segments = absolutePath.split("/");
  return segments[segments.length - 1] ?? absolutePath;
}

/** 匹配 `path<sep><line><sep>rest`：sep 是 ":"（match）或 "-"（context），
 *  行号两侧同一分隔符。非贪婪前缀让路径里先出现的 "-"数字-" 假分隔被回溯跳过
 *  （路径段恰为 `-数字-` 的极端形状不可辨，接受偏差，fork 的按冒号切分同样）。
 *  `--` 分隔行（grep -C）在进入本函数前已跳过。 */
const REMOTE_GREP_LINE_RE = /^(.*?)([:-])(\d+)\2(.*)$/;

function parseRemoteGrepLines(stdout: string): RemoteGrepLine[] {
  const lines: RemoteGrepLine[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim() || line === "--") continue;
    const match = REMOTE_GREP_LINE_RE.exec(line);
    if (!match) continue;
    const [, absolutePath, separator, lineNumberText, text] = match;
    const lineNumber = Number(lineNumberText);
    if (!Number.isFinite(lineNumber)) continue;
    lines.push({
      absolutePath,
      lineNumber,
      text,
      isMatch: separator === ":",
    });
  }
  return lines;
}
