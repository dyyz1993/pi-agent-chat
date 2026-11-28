import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TextContent, ToolResultMessage } from "@earendil-works/pi-ai";

export interface ToolResultBudgetConfig {
  enabled: boolean;
  maxResultChars: number;
  previewChars: number;
  /** Minimum interval between budget operations in ms (default: 600_000 = 10 min).
   *  Prevents cache-busting mid-conversation; runs only when the cache is likely cold. */
  minIntervalMs: number;
}

export const DEFAULT_TOOL_RESULT_BUDGET_CONFIG: ToolResultBudgetConfig = {
  enabled: true,
  maxResultChars: 200_000,
  previewChars: 2000,
  minIntervalMs: 10 * 60 * 1000,
};

/**
 * 落盘目录的保留上限。fork 原实现每次持久化都写一个新文件、从不清理，
 * `<tmpdir>/pi-tool-results/<项目>/` 只增不减。这里在写新文件前先清一次：
 * 超过 RETENTION_MS 的文件删掉；剩下的若多于 MAX_FILES_PER_PROJECT 个，删最旧的。
 * 会话里 `[persisted-output: …]` 引用的都是近期文件，不受影响。
 */
export const TOOL_RESULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const TOOL_RESULT_MAX_FILES_PER_PROJECT = 500;

/** 运行环境（测试可注入；生产用进程的 cwd、系统临时目录和当前时间）。 */
export interface ToolResultBudgetEnv {
  cwd: string;
  tmpDir: string;
  now: number;
}

function defaultEnv(): ToolResultBudgetEnv {
  return { cwd: process.cwd(), tmpDir: tmpdir(), now: Date.now() };
}

function getOutputDir(env: ToolResultBudgetEnv): string {
  // Include project dir name (path slashes → dashes) for uniqueness
  const projectSlug = env.cwd.replace(/[/\\]/g, "-").replace(/^-/, "");
  const dir = join(env.tmpDir, "pi-tool-results", projectSlug);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 把一个目录里的落盘文件按最旧→最新排序（读不到 mtime 的跳过）。 */
function listSpillFiles(dir: string): { path: string; mtimeMs: number }[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: { path: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".txt")) continue;
    const filePath = join(dir, entry.name);
    try {
      files.push({ path: filePath, mtimeMs: statSync(filePath).mtimeMs });
    } catch {
      // 正被别的进程删掉：跳过
    }
  }
  return files.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

/**
 * 清理一个项目的落盘目录（测试可直接调用）。返回被删掉的文件路径。
 * `now` 可注入时钟；`keep` 是清理后最多保留的文件数。
 */
export function pruneSpillDir(
  dir: string,
  now: number = Date.now(),
  keep: number = TOOL_RESULT_MAX_FILES_PER_PROJECT,
  retentionMs: number = TOOL_RESULT_RETENTION_MS,
): string[] {
  const files = listSpillFiles(dir);
  const fresh = files.filter((file) => now - file.mtimeMs <= retentionMs);
  const expired = files.filter((file) => now - file.mtimeMs > retentionMs);
  // 给即将写入的新文件留一个位置
  const overflow = fresh.slice(0, Math.max(0, fresh.length - (keep - 1)));
  const removed: string[] = [];
  for (const file of [...overflow, ...expired]) {
    try {
      unlinkSync(file.path);
      removed.push(file.path);
    } catch {
      // 已被别的进程删掉：无所谓
    }
  }
  return removed;
}

function getTextContentLength(content: ToolResultMessage["content"]): number {
  let total = 0;
  for (const block of content) {
    if (block.type === "text") {
      total += block.text.length;
    }
  }
  return total;
}

function persistToolResult(
  toolMsg: ToolResultMessage,
  previewChars: number,
  env: ToolResultBudgetEnv,
): ToolResultMessage {
  const outputDir = getOutputDir(env);
  const timestamp = env.now;
  const sanitized = toolMsg.toolName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `${sanitized}-${timestamp}.txt`;
  const filePath = join(outputDir, filename);

  mkdirSync(outputDir, { recursive: true });
  pruneSpillDir(outputDir, timestamp);

  const fullText = toolMsg.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  writeFileSync(filePath, fullText, "utf-8");

  const relPath = relative(env.cwd, filePath);
  const preview = fullText.length > previewChars ? fullText.slice(0, previewChars) : fullText;

  const replacementContent: TextContent[] = [
    {
      type: "text",
      text: `[persisted-output: ${relPath}]\n<preview>\n${preview}\n... (truncated, full output saved to ${relPath})`,
    },
  ];

  return {
    ...toolMsg,
    content: replacementContent,
  };
}

export function budgetToolResults(
  messages: AgentMessage[],
  config: ToolResultBudgetConfig,
  env: ToolResultBudgetEnv = defaultEnv(),
): { messages: AgentMessage[] } | undefined {
  let totalChars = 0;
  const toolResults: { msgIndex: number; msg: ToolResultMessage; chars: number }[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "toolResult") continue;
    const toolMsg = msg as ToolResultMessage;
    if (toolMsg.isError) continue;

    const chars = getTextContentLength(toolMsg.content);
    totalChars += chars;
    toolResults.push({ msgIndex: i, msg: toolMsg, chars });
  }

  if (totalChars <= config.maxResultChars) return undefined;

  const budget = totalChars - config.maxResultChars;

  const sorted = toolResults
    .map((r, originalIndex) => ({ ...r, originalIndex }))
    .sort((a, b) => b.chars - a.chars);

  let saved = 0;
  const toPersist = new Set<number>();

  for (const result of sorted) {
    if (saved >= budget) break;
    // Don't persist results that are individually very small
    if (result.chars <= config.previewChars) continue;

    toPersist.add(result.msgIndex);
    saved += result.chars;
  }

  if (toPersist.size === 0) return undefined;

  const modified = messages.map((msg, i) => {
    if (!toPersist.has(i)) return msg;
    const toolMsg = msg as ToolResultMessage;
    return persistToolResult(toolMsg, config.previewChars, env);
  });

  return { messages: modified };
}
