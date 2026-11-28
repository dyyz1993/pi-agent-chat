/**
 * Bash Channel Extension - Replaces built-in bash tool with PID-aware version.
 *
 * Registers a "bash" tool that overrides the built-in one. Spawns child processes
 * with full lifecycle management: timeout, background/detach/kill operations,
 * streaming output via channel events, truncation with temp-file overflow,
 * and a companion get_background_process tool for polling backgrounded processes.
 *
 * Channel events:
 *   - "start": new bash process started (toolCallId, command, pid, timestamp)
 *   - "output": streaming output chunk (toolCallId, data, timestamp) — foreground only
 *   - "end": process finished (toolCallId, exitCode, duration, output)
 *   - "error": process failed/aborted/timed out
 *   - "background": process moved to background (tool resolved, process keeps running)
 *   - "terminated": process killed by user
 *
 * Channel receive commands (from UI):
 *   - { action: "kill", toolCallId } → kill process tree, resolve tool with terminated details
 *   - { action: "background", toolCallId } → resolve tool early, switch to file-only logging
 *   - { action: "list" } → return current process list
 *   - { action: "subscribe_output", toolCallId } → start receiving output events for a background process
 *   - { action: "unsubscribe_output", toolCallId } → stop receiving output events for a background process
 *
 * fork（@dyyz1993/pi-coding-agent 0.78）→ 上游原装 pi 迁移；改动清单见本目录
 * MIGRATION.md。注册的 channel 名是 **"bash"**（app 侧 bash handler / 面板按此
 * 名调用；"bash-ext" 只是 ion 时代的 app 侧静态表别名）。
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import stripAnsi from "strip-ansi";
import type { ChildProcess } from "child_process";
import { Type } from "typebox";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  BashOperations,
  BashToolDetails as _BashToolDetails,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import {
  OutputCollector,
  ServerChannel,
  createCompatApi,
  createTypedChannel,
  killProcessTree,
  sanitizeBinaryOutput,
  spawnManagedProcess,
  waitForChildProcess,
} from "../_compat/index.ts";
import { BASH_CHANNEL_NAME, type BashChannelContract, type BashProcess } from "./contract.ts";
import { wrapCommandWithSandboxRuntime } from "./sandbox-runtime.ts";
export type { BashProcess, BashChannelEvent } from "./contract.ts";

interface TerminatedDetails {
  reason: string;
  pid?: number;
  command: string;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  logPath?: string;
  exitCode?: number | null;
  timeoutSecs?: number;
  error?: string;
}

interface BackgroundDetails {
  pid?: number;
  command: string;
  startedAt: number;
  durationMs: number;
  logPath?: string;
  detached: boolean;
}

type BashToolDetails = _BashToolDetails & {
  terminated?: TerminatedDetails;
  background?: BackgroundDetails;
};

type BackgroundProcessReason =
  | "exit_zero"
  | "exit_nonzero"
  | "user_cancel"
  | "system_cancel"
  | "timeout"
  | "crash";

interface BackgroundProcessEventData {
  bashId: string;
  toolCallId: string;
  command: string;
  cwd: string;
  pid?: number;
  status: "done" | "error" | "terminated";
  reason: BackgroundProcessReason;
  backgroundTrigger: "auto" | "manual";
  exitCode: number | null;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  duration: string;
  logPath?: string;
  logPreview?: BackgroundLogPreview;
  error?: string;
}

interface BackgroundLogPreviewLine {
  kind: "line";
  text: string;
  repeatCount?: number;
}

interface BackgroundLogPreviewOmitted {
  kind: "omitted";
  lineCount: number;
}

type BackgroundLogPreviewSegment = BackgroundLogPreviewLine | BackgroundLogPreviewOmitted;

interface BackgroundLogPreview {
  totalLines: number;
  totalBytes: number;
  truncated: boolean;
  headLineCount: number;
  tailLineCount: number;
  segments: BackgroundLogPreviewSegment[];
}

const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 14400; // 4 hours — foreground commands shouldn't run longer
const DEFAULT_BACKGROUND_AFTER_SECONDS = 600;

const bashSchema = Type.Object({
  command: Type.String({ description: "Bash command to execute" }),
  description: Type.String({
    description: "Clear, concise description of what this command does in 5-10 words",
  }),
  timeout: Type.Optional(
    Type.Number({
      description: `Hard timeout in seconds (max ${MAX_TIMEOUT_SECONDS}s = 4h). Process is killed if still running after this duration. Defaults to ${DEFAULT_TIMEOUT_SECONDS}s (5 minutes). Acts as a safety net to prevent zombie processes.`,
    }),
  ),
  backgroundAfter: Type.Optional(
    Type.Number({
      description: `Soft limit in seconds. If the command runs longer than this, it is automatically moved to background instead of blocking the agent. Default: ${DEFAULT_BACKGROUND_AFTER_SECONDS}s (10 min). Must be less than timeout if set. Use for long-running tasks where the agent should stay productive.`,
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the command. Defaults to the agent's current working directory. Use this to run commands in a specific project or directory without cd.",
    }),
  ),
});

interface ManagedBash {
  proc: BashProcess;
  resolve: (result: AgentToolResult<BashToolDetails>) => void;
  reject: (error: Error) => void;
  child?: ChildProcess;
  abortController?: AbortController;
  resolved: boolean;
  backgrounded: boolean;
  backgroundTrigger?: "auto" | "manual";
  killedByUser?: boolean;
  logStream: ReturnType<typeof createWriteStream> | undefined;
  outputSubscribed: boolean;
  stdin?: ChildProcess["stdin"];
}

const managed = new Map<string, ManagedBash>();
const history: BashProcess[] = [];
const deletedIds = new Set<string>();

function generateBashId(): string {
  const id = randomBytes(3).toString("hex");
  return `bash-${id}`;
}

function getLogPath(bashId: string): string {
  return join(tmpdir(), `pi-${bashId}.log`);
}

const BG_PREVIEW_LINES = 20;
const BG_LOG_PREVIEW_HEAD_LINES = 24;
const BG_LOG_PREVIEW_TAIL_LINES = 24;

function takeLastLines(text: string, n: number): string {
  const lines = text.split("\n");
  if (lines.length <= n) return text;
  return `... (${lines.length - n} earlier lines)\n${lines.slice(-n).join("\n")}`;
}

function splitLogLines(text: string): string[] {
  const normalized = stripAnsi(text).replace(/\r/g, "");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function buildLineRuns(
  lines: string[],
): Array<{ text: string; count: number; start: number; end: number }> {
  const runs: Array<{ text: string; count: number; start: number; end: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const last = runs[runs.length - 1];
    if (last && last.text === text) {
      last.count++;
      last.end = i;
    } else {
      runs.push({ text, count: 1, start: i, end: i });
    }
  }
  return runs;
}

function sliceRuns(
  runs: Array<{ text: string; count: number; start: number; end: number }>,
  start: number,
  end: number,
): BackgroundLogPreviewLine[] {
  const result: BackgroundLogPreviewLine[] = [];
  for (const run of runs) {
    if (run.end < start || run.start >= end) continue;
    const overlapStart = Math.max(run.start, start);
    const overlapEnd = Math.min(run.end + 1, end);
    const repeatCount = overlapEnd - overlapStart;
    result.push({
      kind: "line",
      text: run.text,
      ...(repeatCount > 1 ? { repeatCount } : {}),
    });
  }
  return result;
}

function summarizeLogText(text: string): BackgroundLogPreview | undefined {
  if (!text.trim()) return undefined;

  const lines = splitLogLines(text);
  if (lines.length === 0) return undefined;

  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(text, "utf-8");
  const runs = buildLineRuns(lines);
  const previewWindow = BG_LOG_PREVIEW_HEAD_LINES + BG_LOG_PREVIEW_TAIL_LINES;
  const truncated = totalLines > previewWindow;

  if (!truncated) {
    return {
      totalLines,
      totalBytes,
      truncated: false,
      headLineCount: totalLines,
      tailLineCount: 0,
      segments: sliceRuns(runs, 0, totalLines),
    };
  }

  return {
    totalLines,
    totalBytes,
    truncated: true,
    headLineCount: BG_LOG_PREVIEW_HEAD_LINES,
    tailLineCount: BG_LOG_PREVIEW_TAIL_LINES,
    segments: [
      ...sliceRuns(runs, 0, BG_LOG_PREVIEW_HEAD_LINES),
      {
        kind: "omitted",
        lineCount: totalLines - previewWindow,
      },
      ...sliceRuns(runs, totalLines - BG_LOG_PREVIEW_TAIL_LINES, totalLines),
    ],
  };
}

function readLogPreview(proc: BashProcess): BackgroundLogPreview | undefined {
  if (proc.logPath) {
    try {
      const content = readFileSync(proc.logPath, "utf-8");
      const preview = summarizeLogText(content);
      if (preview) return preview;
    } catch {
      // Fall through to proc.output. The log path may have been removed or not flushed.
    }
  }
  return summarizeLogText(proc.output);
}

function formatLogPreviewForBody(preview: BackgroundLogPreview | undefined): string | null {
  if (!preview) return null;
  const lines = preview.segments.flatMap((segment) => {
    if (segment.kind === "omitted") {
      return [`... omitted ${segment.lineCount} middle lines ...`];
    }
    const result = [segment.text];
    if (segment.repeatCount && segment.repeatCount > 1) {
      result.push(`... repeated ${segment.repeatCount - 1} more lines ...`);
    }
    return result;
  });
  return [
    `Log preview (${preview.totalLines} lines, ${preview.totalBytes} bytes${preview.truncated ? ", head+tail" : ""}):`,
    ...lines,
  ].join("\n");
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${s % 60}s`;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildBackgroundProcessEvent(
  proc: BashProcess,
  reason: BackgroundProcessReason,
  backgroundTrigger: "auto" | "manual" | undefined,
  error?: string,
): { data: BackgroundProcessEventData; content: string } {
  const endedAt = proc.endedAt ?? Date.now();
  const durationMs = endedAt - proc.startedAt;
  const status: BackgroundProcessEventData["status"] =
    reason === "exit_zero"
      ? "done"
      : reason === "user_cancel" || reason === "system_cancel"
        ? "terminated"
        : "error";
  const data: BackgroundProcessEventData = {
    bashId: proc.bashId,
    toolCallId: proc.toolCallId,
    command: proc.command,
    cwd: proc.cwd,
    pid: proc.pid,
    status,
    reason,
    backgroundTrigger: backgroundTrigger ?? "auto",
    exitCode: proc.exitCode ?? null,
    startedAt: proc.startedAt,
    endedAt,
    durationMs,
    duration: formatDuration(durationMs),
    logPath: proc.logPath,
    logPreview: readLogPreview(proc),
    error,
  };

  const attrs: Record<string, string> = {
    bash_id: data.bashId,
    tool_call_id: data.toolCallId,
    status: data.status,
    reason: data.reason,
    trigger: data.backgroundTrigger,
    pid: data.pid != null ? String(data.pid) : "unknown",
    exit_code: data.exitCode != null ? String(data.exitCode) : "unknown",
    duration_ms: String(data.durationMs),
  };
  if (data.logPath) attrs.log_path = data.logPath;

  const attrText = Object.entries(attrs)
    .map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`)
    .join(" ");
  const errorLine = error ? `\nError: ${error}` : "";
  const logPreviewText = formatLogPreviewForBody(data.logPreview);
  const body = [
    `Command: ${data.command}`,
    `CWD: ${data.cwd}`,
    `Duration: ${data.duration}`,
    logPreviewText,
    `Use get_background_process with <bashId>${data.bashId}</bashId> to retrieve the output and continue your task.${errorLine}`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    data,
    content: `<background_process ${attrText}>${escapeXmlText(body)}</background_process>`,
  };
}

function notifyBackgroundProcess(
  pi: ExtensionAPI,
  proc: BashProcess,
  reason: BackgroundProcessReason,
  backgroundTrigger: "auto" | "manual" | undefined,
  error?: string,
): void {
  const event = buildBackgroundProcessEvent(proc, reason, backgroundTrigger, error);
  pi.appendEntry("bash_background_process", event.data);
  pi.sendMessage(
    {
      customType: "bash_background_process",
      content: event.content,
      display: false,
      details: event.data,
    },
    { triggerTurn: true, deliverAs: "steer" },
  );
}

function closeLogStream(m: ManagedBash, after: () => void): void {
  const stream = m.logStream;
  if (!stream) {
    after();
    return;
  }
  m.logStream = undefined;
  stream.end(after);
}

export default function (pi: ExtensionAPI) {
  const api = createCompatApi(pi, undefined, "bash-ext");
  let channel: ServerChannel<BashChannelContract> | null = null;

  function createLogStream(m: ManagedBash): void {
    if (m.logStream) return;
    const logPath = getLogPath(m.proc.bashId);
    const logStream = createWriteStream(logPath);
    if (m.proc.output) logStream.write(m.proc.output);
    m.proc.logPath = logPath;
    m.logStream = logStream;
  }

  api.on("session_start", async () => {
    // Kill all managed processes from previous session before clearing references.
    // Without this, background processes become orphans when the session switches.
    for (const m of managed.values()) {
      if (!m.resolved && m.proc.pid) {
        try {
          killProcessTree(m.proc.pid);
        } catch {
          // Process may have already exited — ignore
        }
      }
      if (m.logStream) m.logStream.end();
    }

    try {
      const rawChannel = api.registerChannel(BASH_CHANNEL_NAME);
      channel = createTypedChannel<BashChannelContract>(rawChannel).server;
    } catch {
      // registerChannel only available in RPC mode — skip in interactive mode
    }
    managed.clear();
    history.length = 0;
    deletedIds.clear();
    channel?.emit("list", { type: "list", processes: [], timestamp: Date.now() });

    channel?.handle("list", () => {
      const activeBg = Array.from(managed.values())
        .filter((m) => m.backgrounded)
        .map((m) => m.proc);
      const hist = history.filter((p) => !deletedIds.has(p.toolCallId));
      return {
        type: "list" as const,
        processes: [...activeBg, ...hist],
        timestamp: Date.now(),
      };
    });

    channel?.handle("kill", ({ toolCallId }) => {
      if (!toolCallId) return;
      const m = managed.get(toolCallId);
      if (!m) {
        // Process already exited — emit terminated event so frontend can sync state
        channel?.emit("terminated", {
          type: "terminated",
          toolCallId,
          pid: undefined,
          processes: Array.from(managed.values()).map((x) => x.proc),
          timestamp: Date.now(),
        });
        return;
      }
      if (m.proc.pid) {
        killProcessTree(m.proc.pid);
      } else {
        m.abortController?.abort();
      }
      m.proc.status = "terminated";
      m.proc.endedAt = Date.now();
      m.resolved = true;
      m.killedByUser = true;
      const durationMs = m.proc.endedAt - m.proc.startedAt;
      channel?.emit("terminated", {
        type: "terminated",
        toolCallId,
        pid: m.proc.pid,
        processes: Array.from(managed.values()).map((x) => x.proc),
        timestamp: Date.now(),
      });
      m.resolve({
        content: [
          {
            type: "text",
            text: `${m.proc.output || "(no output)"}\n\n[User cancelled after ${formatDuration(durationMs)}, PID: ${m.proc.pid ?? "unknown"}${m.proc.logPath ? `. Log: ${m.proc.logPath}` : ""}]`,
          },
        ],
        details: {
          terminated: {
            reason: "user_cancel",
            pid: m.proc.pid,
            command: m.proc.command,
            startedAt: m.proc.startedAt,
            endedAt: m.proc.endedAt,
            durationMs,
            logPath: m.proc.logPath,
          },
        },
      });
    });

    channel?.handle("background", ({ toolCallId }) => {
      if (!toolCallId) return;
      const m = managed.get(toolCallId);
      if (!m) {
        // Process already exited — emit terminated event so frontend can sync state
        channel?.emit("terminated", {
          type: "terminated",
          toolCallId,
          pid: undefined,
          processes: Array.from(managed.values()).map((x) => x.proc),
          timestamp: Date.now(),
        });
        return;
      }
      m.proc.status = "background";
      m.resolved = true;
      m.backgrounded = true;
      m.backgroundTrigger = "manual";
      m.outputSubscribed = false;
      createLogStream(m);
      const durationMs = Date.now() - m.proc.startedAt;
      channel?.emit("background", {
        type: "background",
        toolCallId,
        pid: m.proc.pid,
        data: m.proc.output.slice(-2000),
        processes: Array.from(managed.values()).map((x) => x.proc),
        timestamp: Date.now(),
      });
      const outputPreview = m.proc.output
        ? takeLastLines(m.proc.output, BG_PREVIEW_LINES)
        : "(no output yet)";
      m.resolve({
        content: [
          {
            type: "text",
            text: `${outputPreview}\n\n[Moved to background by user after ${formatDuration(durationMs)}, PID: ${m.proc.pid ?? "unknown"}. <bashId>${m.proc.bashId}</bashId>. Log: ${m.proc.logPath}. Do NOT poll — the system will automatically send you the exit result when the process finishes. You can continue with other tasks.]`,
          },
        ],
        details: {
          background: {
            pid: m.proc.pid,
            command: m.proc.command,
            startedAt: m.proc.startedAt,
            durationMs,
            logPath: m.proc.logPath,
            detached: false,
          },
        },
      });
    });

    channel?.handle("subscribe_output", ({ toolCallId }) => {
      if (!toolCallId) return;
      const m = managed.get(toolCallId);
      if (m?.backgrounded) m.outputSubscribed = true;
    });

    channel?.handle("unsubscribe_output", ({ toolCallId }) => {
      if (!toolCallId) return;
      const m = managed.get(toolCallId);
      if (m) m.outputSubscribed = false;
    });

    channel?.handle("remove", ({ toolCallId }) => {
      if (!toolCallId) return;
      deletedIds.add(toolCallId);
      managed.delete(toolCallId);
      const idx = history.findIndex((p) => p.toolCallId === toolCallId);
      if (idx >= 0) history.splice(idx, 1);
    });

    channel?.handle("write_stdin", ({ toolCallId, data }) => {
      if (!toolCallId || !data) return;
      const m = managed.get(toolCallId);
      if (m?.stdin && !m.stdin.destroyed) {
        m.stdin.write(data);
      }
    });
  });

  pi.registerTool({
    name: "bash",
    label: "bash",
    description: [
      `Execute a bash command. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file.`,
      "",
      "Timeout and background behavior:",
      `- timeout: Hard limit in seconds. Process is killed after this duration. Default: ${DEFAULT_TIMEOUT_SECONDS}s (5 min). Max: ${MAX_TIMEOUT_SECONDS}s (4h). This is a safety net — always present.`,
      "- backgroundAfter: Soft limit in seconds. If the command runs longer, it is automatically moved to background. Default: ${DEFAULT_BACKGROUND_AFTER_SECONDS}s (10 min). The process keeps running, the agent receives a notification and can continue other work.",
      "- If backgroundAfter < timeout: command goes to background first, then gets killed if it reaches timeout.",
      "- If backgroundAfter >= timeout (or not set): command runs until timeout, then gets killed.",
      "",
      "When to use backgroundAfter:",
      "- Long builds (npm install, cargo build, docker build): set backgroundAfter to a reasonable time so the agent stays productive.",
      "- Quick commands (ls, grep, echo): no need for backgroundAfter, they finish fast.",
      "",
      "Rules:",
      "- ALWAYS provide a description (5-10 words explaining what the command does).",
      "- Use cwd to run commands in a specific directory instead of cd.",
      "- When a command is moved to background, the result includes a <bashId>. Do NOT poll — the system will automatically notify you when it finishes. Continue with other tasks. Only use get_background_process to check progress mid-execution.",
    ].join("\n"),
    promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
    parameters: bashSchema,
    async execute(
      toolCallId: string,
      {
        command,
        timeout,
        backgroundAfter,
        cwd: cwdParam,
      }: {
        command: string;
        description: string;
        timeout?: number;
        backgroundAfter?: number;
        cwd?: string;
      },
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<BashToolDetails>,
      _ctx?: ExtensionContext,
    ): Promise<AgentToolResult<BashToolDetails>> {
      const effectiveTimeout = Math.min(timeout ?? DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS);
      const rawBackgroundAfter = backgroundAfter ?? DEFAULT_BACKGROUND_AFTER_SECONDS;
      const effectiveBackgroundAfter =
        rawBackgroundAfter < effectiveTimeout ? rawBackgroundAfter : undefined;
      const cwd = cwdParam ?? _ctx?.cwd ?? process.cwd();
      const providerBash = (
        api.getToolOperationsProvider() as { bash?: BashOperations } | undefined
      )?.bash;
      if (providerBash) {
        const bashId = generateBashId();
        return new Promise((resolve, reject) => {
          const proc: BashProcess = {
            bashId,
            toolCallId,
            command,
            cwd,
            startedAt: Date.now(),
            output: "",
            status: "running",
          };
          const collector = new OutputCollector();
          const controller = new AbortController();
          const timeoutHandle = setTimeout(() => controller.abort(), effectiveTimeout * 1000);
          const onAbort = () => controller.abort();
          if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }

          managed.set(toolCallId, {
            proc,
            resolve,
            reject,
            abortController: controller,
            resolved: false,
            backgrounded: false,
            logStream: undefined,
            outputSubscribed: false,
          });

          const current = managed.get(toolCallId)!;
          createLogStream(current);
          channel?.emit("start", {
            type: "start",
            toolCallId,
            data: command,
            processes: Array.from(managed.values()).map((m) => m.proc),
            timestamp: proc.startedAt,
          });

          let backgroundAfterHandle: NodeJS.Timeout | undefined;
          const moveToBackground = (trigger: "auto" | "manual") => {
            const m = managed.get(toolCallId);
            if (!m || m.resolved || m.backgrounded) return;
            m.proc.status = "background";
            m.resolved = true;
            m.backgrounded = true;
            m.backgroundTrigger = trigger;
            m.outputSubscribed = false;
            createLogStream(m);
            const durationMs = Date.now() - m.proc.startedAt;
            channel?.emit("background", {
              type: "background",
              toolCallId,
              pid: m.proc.pid,
              data: m.proc.output.slice(-2000),
              processes: Array.from(managed.values()).map((x) => x.proc),
              timestamp: Date.now(),
            });
            const outputPreview = m.proc.output
              ? takeLastLines(m.proc.output, BG_PREVIEW_LINES)
              : "(no output yet)";
            const prefix =
              trigger === "auto"
                ? `Automatically moved to background after ${formatDuration(durationMs)} (backgroundAfter=${effectiveBackgroundAfter}s)`
                : `Moved to background by user after ${formatDuration(durationMs)}`;
            m.resolve({
              content: [
                {
                  type: "text",
                  text: `${outputPreview}\n\n[${prefix}, PID: ${m.proc.pid ?? "unknown"}. <bashId>${m.proc.bashId}</bashId>. Log: ${m.proc.logPath}. Do NOT poll — the system will automatically send you the exit result when the process finishes. You can continue with other tasks.]`,
                },
              ],
              details: {
                background: {
                  pid: m.proc.pid,
                  command: m.proc.command,
                  startedAt: m.proc.startedAt,
                  durationMs,
                  logPath: m.proc.logPath,
                  detached: false,
                },
              },
            });
          };

          if (effectiveBackgroundAfter !== undefined) {
            backgroundAfterHandle = setTimeout(
              () => moveToBackground("auto"),
              effectiveBackgroundAfter * 1000,
            );
          }

          void providerBash
            .exec(command, cwd, {
              signal: controller.signal,
              timeout: effectiveTimeout,
              onData: (data: Buffer) => {
                const m = managed.get(toolCallId);
                if (m?.logStream) m.logStream.write(data);
                const rawText = data.toString("utf-8");
                const text = sanitizeBinaryOutput(stripAnsi(rawText)).replace(/\r/g, "");
                proc.output += text;
                if (m?.backgrounded) {
                  if (m.outputSubscribed) {
                    channel?.emit("output", {
                      type: "output",
                      toolCallId,
                      data: text,
                      processes: Array.from(managed.values()).map((x) => x.proc),
                      timestamp: Date.now(),
                    });
                  }
                  return;
                }
                collector.push(data);
                channel?.emit("output", {
                  type: "output",
                  toolCallId,
                  data: text,
                  processes: Array.from(managed.values()).map((m) => m.proc),
                  timestamp: Date.now(),
                });
                if (onUpdate) {
                  const truncation = collector.getTruncation();
                  onUpdate({
                    content: [{ type: "text", text: truncation.content || "" }],
                    details: {
                      truncation: truncation.truncated ? truncation : undefined,
                      fullOutputPath: collector.fullOutputPath,
                    },
                  });
                }
              },
            })
            .then((result) => {
              if (backgroundAfterHandle) clearTimeout(backgroundAfterHandle);
              proc.exitCode = result.exitCode;
              proc.endedAt = Date.now();
              const m = managed.get(toolCallId);
              if (m?.resolved) {
                proc.status =
                  m.killedByUser || controller.signal.aborted
                    ? "terminated"
                    : result.exitCode === 0
                      ? "done"
                      : "error";
                channel?.emit(
                  proc.status === "done"
                    ? "end"
                    : proc.status === "terminated"
                      ? "terminated"
                      : "error",
                  {
                    type:
                      proc.status === "done"
                        ? "end"
                        : proc.status === "terminated"
                          ? "terminated"
                          : "error",
                    toolCallId,
                    data: proc.output.slice(-2000),
                    processes: Array.from(managed.values()).map((x) => x.proc),
                    timestamp: Date.now(),
                  },
                );
                if (!deletedIds.has(toolCallId)) history.push({ ...proc });
                managed.delete(toolCallId);
                closeLogStream(m, () => {
                  try {
                    const reason: BackgroundProcessReason = m.killedByUser
                      ? "user_cancel"
                      : controller.signal.aborted
                        ? "timeout"
                        : result.exitCode === 0
                          ? "exit_zero"
                          : "exit_nonzero";
                    notifyBackgroundProcess(
                      pi,
                      proc,
                      reason,
                      m.backgroundTrigger,
                      reason === "timeout" ? `Timed out after ${effectiveTimeout}s` : undefined,
                    );
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (msg.includes("stale")) return;
                    console.debug("[bash-ext] provider background exit notification failed:", msg);
                  }
                });
                return;
              }

              const truncation = collector.finalize();
              let outputText = truncation.content || "(no output)";
              let details: BashToolDetails | undefined;
              if (truncation.truncated) {
                details = { truncation, fullOutputPath: collector.fullOutputPath };
                const startLine = truncation.totalLines - truncation.outputLines + 1;
                const endLine = truncation.totalLines;
                outputText += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${collector.fullOutputPath}]`;
              }

              if (controller.signal.aborted || signal?.aborted) {
                proc.status = "terminated";
                const durationMs = proc.endedAt - proc.startedAt;
                const reason = signal?.aborted ? "Aborted" : `Timed out after ${effectiveTimeout}s`;
                outputText += `\n\n[${reason} after ${formatDuration(durationMs)}]`;
                channel?.emit("terminated", {
                  type: "terminated",
                  toolCallId,
                  data: outputText,
                  processes: Array.from(managed.values()).map((m) => m.proc),
                  timestamp: Date.now(),
                });
                managed.delete(toolCallId);
                resolve({
                  content: [{ type: "text", text: outputText }],
                  details: {
                    terminated: {
                      reason: signal?.aborted ? "signal" : "timeout",
                      command,
                      startedAt: proc.startedAt,
                      endedAt: proc.endedAt,
                      durationMs,
                      timeoutSecs: signal?.aborted ? undefined : effectiveTimeout,
                      logPath: collector.fullOutputPath,
                    },
                  },
                });
                return;
              }

              if (result.exitCode !== 0 && result.exitCode !== null) {
                proc.status = "error";
                const durationMs = proc.endedAt - proc.startedAt;
                outputText += `\n\n[Command failed with exit code ${result.exitCode} after ${formatDuration(durationMs)}]`;
                channel?.emit("error", {
                  type: "error",
                  toolCallId,
                  data: outputText,
                  processes: Array.from(managed.values()).map((m) => m.proc),
                  timestamp: Date.now(),
                });
                managed.delete(toolCallId);
                resolve({
                  content: [{ type: "text", text: outputText }],
                  details: {
                    terminated: {
                      reason: "error",
                      command,
                      startedAt: proc.startedAt,
                      endedAt: proc.endedAt,
                      durationMs,
                      exitCode: result.exitCode,
                      logPath: collector.fullOutputPath,
                    },
                  },
                });
                return;
              }

              proc.status = "done";
              channel?.emit("end", {
                type: "end",
                toolCallId,
                data: outputText,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [{ type: "text", text: outputText }],
                details,
              } as AgentToolResult<BashToolDetails>);
            })
            .catch((err) => {
              if (backgroundAfterHandle) clearTimeout(backgroundAfterHandle);
              proc.status = controller.signal.aborted ? "terminated" : "error";
              proc.endedAt = Date.now();
              proc.exitCode = null;
              const message = err instanceof Error ? err.message : String(err);
              const m = managed.get(toolCallId);
              if (m?.resolved) {
                proc.error = message;
                channel?.emit(proc.status === "terminated" ? "terminated" : "error", {
                  type: proc.status === "terminated" ? "terminated" : "error",
                  toolCallId,
                  data: proc.output.slice(-2000),
                  processes: Array.from(managed.values()).map((x) => x.proc),
                  timestamp: Date.now(),
                });
                if (!deletedIds.has(toolCallId)) history.push({ ...proc });
                managed.delete(toolCallId);
                closeLogStream(m, () => {
                  try {
                    const reason: BackgroundProcessReason = m.killedByUser
                      ? "user_cancel"
                      : controller.signal.aborted
                        ? "system_cancel"
                        : "crash";
                    notifyBackgroundProcess(pi, proc, reason, m.backgroundTrigger, message);
                  } catch (innerErr) {
                    const msg = innerErr instanceof Error ? innerErr.message : String(innerErr);
                    if (msg.includes("stale")) return;
                    console.debug("[bash-ext] provider background crash notification failed:", msg);
                  }
                });
                return;
              }

              const truncation = collector.finalize();
              const outputText = truncation.content || proc.output || "(no output)";
              channel?.emit(proc.status === "terminated" ? "terminated" : "error", {
                type: proc.status === "terminated" ? "terminated" : "error",
                toolCallId,
                data: outputText,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [
                  { type: "text", text: `${outputText}\n\n[Remote bash failed: ${message}]` },
                ],
                details: {
                  terminated: {
                    reason: controller.signal.aborted ? "timeout" : "crash",
                    command,
                    startedAt: proc.startedAt,
                    endedAt: proc.endedAt,
                    durationMs: proc.endedAt - proc.startedAt,
                    timeoutSecs: controller.signal.aborted ? effectiveTimeout : undefined,
                    error: message,
                    logPath: collector.fullOutputPath,
                  },
                },
              });
            })
            .finally(() => {
              clearTimeout(timeoutHandle);
              if (backgroundAfterHandle) clearTimeout(backgroundAfterHandle);
              signal?.removeEventListener("abort", onAbort);
              collector.close();
            });
        });
      }
      const bashId = generateBashId();
      const sandboxRuntime = await wrapCommandWithSandboxRuntime(command, cwd, signal);
      const commandToExecute = sandboxRuntime.command;

      return new Promise((resolve, reject) => {
        const spawnResult = spawnManagedProcess({
          command: commandToExecute,
          cwd,
          timeout: effectiveTimeout,
          signal,
          stdin: "pipe",
        });

        if (spawnResult instanceof Error) {
          reject(spawnResult);
          return;
        }

        const { child, cleanup: spawnCleanup, isTimedOut } = spawnResult;

        // Immediately send EOF on stdin so CLI tools that read stdin (e.g. xbrowser readStdin())
        // don't hang forever waiting for input. Interactive stdin is handled via write_stdin channel.
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }

        const proc: BashProcess = {
          bashId,
          toolCallId,
          command,
          cwd,
          pid: child.pid ?? undefined,
          startedAt: Date.now(),
          output: "",
          status: "running",
        };

        managed.set(toolCallId, {
          proc,
          resolve,
          reject,
          child,
          resolved: false,
          backgrounded: false,
          logStream: undefined,
          outputSubscribed: false,
          stdin: child.stdin,
        });

        const logPath = getLogPath(bashId);
        const logStream = createWriteStream(logPath);
        proc.logPath = logPath;
        const m = managed.get(toolCallId)!;
        m.logStream = logStream;

        channel?.emit("start", {
          type: "start",
          toolCallId,
          pid: child.pid ?? undefined,
          data: command,
          processes: Array.from(managed.values()).map((m) => m.proc),
          timestamp: proc.startedAt,
        });

        const collector = new OutputCollector();

        const handleData = (data: Buffer) => {
          const m = managed.get(toolCallId);
          if (m?.logStream) m.logStream.write(data);

          if (m?.backgrounded) {
            if (m.outputSubscribed) {
              const text = sanitizeBinaryOutput(stripAnsi(data.toString("utf-8"))).replace(
                /\r/g,
                "",
              );
              channel?.emit("output", {
                type: "output",
                toolCallId,
                data: text,
                processes: Array.from(managed.values()).map((x) => x.proc),
                timestamp: Date.now(),
              });
            }
            return;
          }

          collector.push(data);

          const rawText = data.toString("utf-8");
          const text = sanitizeBinaryOutput(stripAnsi(rawText)).replace(/\r/g, "");
          proc.output += text;

          channel?.emit("output", {
            type: "output",
            toolCallId,
            data: text,
            processes: Array.from(managed.values()).map((x) => x.proc),
            timestamp: Date.now(),
          });

          if (onUpdate) {
            const truncation = collector.getTruncation();
            onUpdate({
              content: [{ type: "text", text: truncation.content || "" }],
              details: {
                truncation: truncation.truncated ? truncation : undefined,
                fullOutputPath: collector.fullOutputPath,
              },
            });
          }
        };

        child.stdout?.on("data", handleData);
        child.stderr?.on("data", handleData);

        let backgroundAfterHandle: NodeJS.Timeout | undefined;
        if (effectiveBackgroundAfter !== undefined) {
          backgroundAfterHandle = setTimeout(() => {
            const m = managed.get(toolCallId);
            if (!m || m.resolved || m.backgrounded) return;
            m.proc.status = "background";
            m.resolved = true;
            m.backgrounded = true;
            m.backgroundTrigger = "auto";
            m.outputSubscribed = false;
            createLogStream(m);
            const durationMs = Date.now() - m.proc.startedAt;
            channel?.emit("background", {
              type: "background",
              toolCallId,
              pid: m.proc.pid,
              data: m.proc.output.slice(-2000),
              processes: Array.from(managed.values()).map((x) => x.proc),
              timestamp: Date.now(),
            });
            const outputPreview = m.proc.output
              ? takeLastLines(m.proc.output, BG_PREVIEW_LINES)
              : "(no output yet)";
            m.resolve({
              content: [
                {
                  type: "text",
                  text: `${outputPreview}\n\n[Automatically moved to background after ${formatDuration(durationMs)} (backgroundAfter=${effectiveBackgroundAfter}s), PID: ${m.proc.pid ?? "unknown"}. <bashId>${m.proc.bashId}</bashId>. Log: ${m.proc.logPath}. Do NOT poll — the system will automatically send you the exit result when the process finishes. You can continue with other tasks. Use get_background_process with <bashId>${m.proc.bashId}</bashId> only if you need to check progress mid-execution.]`,
                },
              ],
              details: {
                background: {
                  pid: m.proc.pid,
                  command: m.proc.command,
                  startedAt: m.proc.startedAt,
                  durationMs,
                  logPath: m.proc.logPath,
                  detached: false,
                },
              },
            });
          }, effectiveBackgroundAfter * 1000);
        }

        waitForChildProcess(child)
          .then((code) => {
            spawnCleanup();
            if (backgroundAfterHandle) clearTimeout(backgroundAfterHandle);
            collector.close();

            const m = managed.get(toolCallId);
            if (m?.resolved) {
              proc.exitCode = code;
              proc.endedAt = Date.now();
              proc.status = m.killedByUser ? "terminated" : code === 0 ? "done" : "error";
              channel?.emit(proc.status === "done" ? "end" : "error", {
                type: proc.status === "done" ? "end" : "error",
                toolCallId,
                data: proc.output.slice(-2000),
                processes: Array.from(managed.values()).map((x) => x.proc),
                timestamp: Date.now(),
              });
              if (!deletedIds.has(toolCallId)) history.push({ ...proc });
              managed.delete(toolCallId);
              closeLogStream(m, () => {
                try {
                  const reason: BackgroundProcessReason = m.killedByUser
                    ? "user_cancel"
                    : isTimedOut()
                      ? "timeout"
                      : code === 0
                        ? "exit_zero"
                        : "exit_nonzero";
                  notifyBackgroundProcess(
                    pi,
                    proc,
                    reason,
                    m.backgroundTrigger,
                    reason === "timeout" ? `Timed out after ${effectiveTimeout}s` : undefined,
                  );
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  if (msg.includes("stale")) return;
                  console.debug("[bash-ext] background exit notification failed:", msg);
                }
              });
              return;
            }

            if (signal?.aborted) {
              proc.status = "terminated";
              proc.endedAt = Date.now();
              const durationMs = proc.endedAt - proc.startedAt;
              const outputText = proc.output || "(no output)";
              channel?.emit("terminated", {
                type: "terminated",
                toolCallId,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [
                  {
                    type: "text",
                    text: `${outputText}\n\n[Aborted after ${formatDuration(durationMs)}, PID: ${proc.pid ?? "unknown"}]`,
                  },
                ],
                details: {
                  terminated: {
                    reason: "signal",
                    pid: proc.pid,
                    command: proc.command,
                    startedAt: proc.startedAt,
                    endedAt: proc.endedAt,
                    durationMs,
                    logPath: collector.fullOutputPath,
                  },
                },
              });
              return;
            }
            if (isTimedOut()) {
              proc.status = "error";
              proc.endedAt = Date.now();
              const durationMs = proc.endedAt - proc.startedAt;
              const outputText = proc.output || "(no output)";
              channel?.emit("error", {
                type: "error",
                toolCallId,
                data: `Timed out after ${effectiveTimeout}s`,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [
                  {
                    type: "text",
                    text: `${outputText}\n\n[Timed out after ${effectiveTimeout}s, PID: ${proc.pid ?? "unknown"}]`,
                  },
                ],
                details: {
                  terminated: {
                    reason: "timeout",
                    pid: proc.pid,
                    command: proc.command,
                    startedAt: proc.startedAt,
                    endedAt: proc.endedAt,
                    durationMs,
                    timeoutSecs: effectiveTimeout,
                    logPath: collector.fullOutputPath,
                  },
                },
              });
              return;
            }

            proc.exitCode = code;
            proc.endedAt = Date.now();

            const truncation = collector.finalize();

            let outputText = truncation.content || "(no output)";
            let details: BashToolDetails | undefined;
            if (truncation.truncated) {
              details = { truncation, fullOutputPath: collector.fullOutputPath };
              const startLine = truncation.totalLines - truncation.outputLines + 1;
              const endLine = truncation.totalLines;
              outputText += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${collector.fullOutputPath}]`;
            }

            if (code !== 0 && code !== null) {
              proc.status = "error";
              const durationMs = proc.endedAt - proc.startedAt;
              outputText += `\n\n[Command failed with exit code ${code} after ${formatDuration(durationMs)}, PID: ${proc.pid ?? "unknown"}]`;
              channel?.emit("error", {
                type: "error",
                toolCallId,
                data: outputText,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [{ type: "text", text: outputText }],
                details: {
                  terminated: {
                    reason: "error",
                    pid: proc.pid,
                    command: proc.command,
                    startedAt: proc.startedAt,
                    endedAt: proc.endedAt,
                    durationMs,
                    exitCode: code,
                    logPath: collector.fullOutputPath,
                  },
                },
              });
            } else {
              proc.status = "done";
              channel?.emit("end", {
                type: "end",
                toolCallId,
                data: outputText,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [{ type: "text", text: outputText }],
                details: details as BashToolDetails,
              } as AgentToolResult<BashToolDetails>);
            }
          })
          .catch((err: Error) => {
            spawnCleanup();
            if (backgroundAfterHandle) clearTimeout(backgroundAfterHandle);
            collector.close();

            const m = managed.get(toolCallId);
            if (m?.resolved) {
              proc.status = "error";
              proc.endedAt = Date.now();
              proc.exitCode = null;
              proc.error = err.message;
              channel?.emit("error", {
                type: "error",
                toolCallId,
                data: proc.output.slice(-2000),
                processes: Array.from(managed.values()).map((x) => x.proc),
                timestamp: Date.now(),
              });
              if (!deletedIds.has(toolCallId)) history.push({ ...proc });
              managed.delete(toolCallId);
              closeLogStream(m, () => {
                try {
                  const reason: BackgroundProcessReason = m.killedByUser
                    ? "user_cancel"
                    : err.message === "aborted"
                      ? "system_cancel"
                      : "crash";
                  notifyBackgroundProcess(pi, proc, reason, m.backgroundTrigger, err.message);
                } catch (innerErr) {
                  const msg = innerErr instanceof Error ? innerErr.message : String(innerErr);
                  if (msg.includes("stale")) return;
                  console.debug("[bash-ext] background crash notification failed:", msg);
                }
              });
              return;
            }

            const durationMs = (proc.endedAt || Date.now()) - proc.startedAt;
            const outputText = proc.output || "(no output)";

            if (err.message === "aborted") {
              proc.status = "terminated";
              channel?.emit("terminated", {
                type: "terminated",
                toolCallId,
                data: outputText,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [
                  {
                    type: "text",
                    text: `${outputText}\n\n[Aborted after ${formatDuration(durationMs)}, PID: ${proc.pid ?? "unknown"}]`,
                  },
                ],
                details: {
                  terminated: {
                    reason: "signal",
                    pid: proc.pid,
                    command: proc.command,
                    startedAt: proc.startedAt,
                    endedAt: proc.endedAt,
                    durationMs,
                    logPath: collector.fullOutputPath,
                  },
                },
              });
            } else if (err.message.startsWith("timeout:")) {
              const timeoutSecs = Number(err.message.split(":")[1]);
              channel?.emit("error", {
                type: "error",
                toolCallId,
                data: outputText,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [
                  {
                    type: "text",
                    text: `${outputText}\n\n[Timed out after ${timeoutSecs}s, PID: ${proc.pid ?? "unknown"}]`,
                  },
                ],
                details: {
                  terminated: {
                    reason: "timeout",
                    pid: proc.pid,
                    command: proc.command,
                    startedAt: proc.startedAt,
                    endedAt: proc.endedAt,
                    durationMs,
                    timeoutSecs,
                    logPath: collector.fullOutputPath,
                  },
                },
              });
            } else {
              channel?.emit("error", {
                type: "error",
                toolCallId,
                data: outputText,
                processes: Array.from(managed.values()).map((m) => m.proc),
                timestamp: Date.now(),
              });
              managed.delete(toolCallId);
              resolve({
                content: [
                  {
                    type: "text",
                    text: `${outputText}\n\n[Command crashed after ${formatDuration(durationMs)}, PID: ${proc.pid ?? "unknown"}: ${err.message}]`,
                  },
                ],
                details: {
                  terminated: {
                    reason: "error",
                    pid: proc.pid,
                    command: proc.command,
                    startedAt: proc.startedAt,
                    endedAt: proc.endedAt,
                    durationMs,
                    error: err.message,
                    logPath: collector.fullOutputPath,
                  },
                },
              });
            }
          });
      });
    },
  });

  const bashStatusSchema = Type.Object({
    bashId: Type.String({
      description:
        "The bashId returned when a command was moved to background. Example: bash-abc123",
    }),
    lastLines: Type.Optional(
      Type.Number({
        description:
          "Only show the last N lines of output. Useful for checking tail of long-running builds. Default: show last 2000 chars.",
      }),
    ),
    grep: Type.Optional(
      Type.String({
        description:
          "Filter output to only lines containing this keyword (case-insensitive). Useful for finding errors, warnings, or specific patterns in build output.",
      }),
    ),
  });

  function findProcess(bashId: string): { proc: BashProcess; isLive: boolean } | null {
    for (const m of managed.values()) {
      if (m.proc.bashId === bashId) return { proc: m.proc, isLive: !m.proc.endedAt };
    }
    const histProc = history.find((p) => p.bashId === bashId);
    if (histProc) return { proc: histProc, isLive: false };
    return null;
  }

  pi.registerTool({
    name: "get_background_process",
    label: "get_background_process",
    description: [
      "Query the status and output of a backgrounded bash process by its bashId.",
      "",
      "When a bash command is moved to background (manually or via backgroundAfter), it returns a <bashId>.",
      "IMPORTANT: You do NOT need to poll. The system automatically delivers the exit result when the process finishes.",
      "Use this tool ONLY when you want to inspect output mid-execution (e.g. to check build progress).",
      "",
      "This tool can:",
      "- Check if the process is still running, finished, or errored",
      "- Get the accumulated output (filtered if needed)",
      "- Get the exit code (if finished)",
      "",
      "Filtering options:",
      "- lastLines: show only the last N lines (e.g. lastLines=5 for quick status check)",
      "- grep: filter output to lines containing a keyword (e.g. grep='error' to find failures)",
      "- Both can be combined: lastLines=10 + grep='warning'",
      "",
      "Typical flow:",
      "1. Start long command: bash({ command: 'npm install', backgroundAfter: 60 })",
      "2. Do other work while it runs — do NOT poll, wait for the system notification",
      "3. If you need to check progress mid-execution: get_background_process({ bashId: 'bash-abc123' })",
      "4. Otherwise, just wait for the automatic exit notification",
    ].join("\n"),
    promptSnippet: "Check status of a backgrounded bash command",
    parameters: bashStatusSchema,
    async execute(
      _toolCallId: string,
      {
        bashId,
        lastLines,
        grep: grepPattern,
      }: { bashId: string; lastLines?: number; grep?: string },
    ): Promise<AgentToolResult<BashToolDetails>> {
      const result = findProcess(bashId);

      if (!result) {
        return {
          content: [
            {
              type: "text",
              text: `No process found with <bashId>${bashId}</bashId>. It may have never existed, been removed, or the session has been reset.`,
            },
          ],
          details: undefined as unknown as BashToolDetails,
        };
      }

      const { proc, isLive } = result;
      const durationMs = (proc.endedAt ?? Date.now()) - proc.startedAt;

      const rawOutput = proc.output || "(no output yet)";
      const allLines = rawOutput.split("\n");
      const totalLines = allLines.length;

      let displayLines: string[];
      let startLine: number;
      let endLine: number;

      if (grepPattern) {
        // Grep mode: filter matching lines, keep line numbers
        const matched = allLines
          .map((line, i) => ({ line, num: i + 1 }))
          .filter((e) => e.line.toLowerCase().includes(grepPattern.toLowerCase()));
        if (matched.length === 0) {
          displayLines = [`(no lines matching "${grepPattern}")`];
          startLine = 0;
          endLine = 0;
        } else {
          // Apply lastLines to grep results if specified
          const sliced = lastLines && lastLines > 0 ? matched.slice(-lastLines) : matched;
          displayLines = sliced.map((e) => `L${e.num}: ${e.line}`);
          startLine = sliced[0].num;
          endLine = sliced[sliced.length - 1].num;
        }
      } else {
        // Normal mode: take last N lines with line numbers
        const n = lastLines && lastLines > 0 ? lastLines : 50;
        startLine = Math.max(1, totalLines - n + 1);
        endLine = totalLines;
        const selected = allLines.slice(-n);
        displayLines = selected.map((line, i) => `L${startLine + i}: ${line}`);
      }

      const output = displayLines.join("\n");

      const header = [
        `Process: ${proc.command}`,
        `<bashId>${proc.bashId}</bashId>`,
        `Status: ${proc.status}${isLive ? " (still running)" : ""}`,
        `PID: ${proc.pid ?? "unknown"}`,
        `Duration: ${formatDuration(durationMs)}`,
        proc.exitCode !== undefined ? `Exit code: ${proc.exitCode}` : null,
        proc.logPath ? `Log: ${proc.logPath}` : null,
        proc.error ? `Error: ${proc.error}` : null,
        totalLines > 0 ? `Lines: ${startLine}-${endLine} of ${totalLines} total` : null,
        grepPattern ? `Filtered by: "${grepPattern}"` : null,
        "",
        isLive ? "Output so far:" : "Output:",
      ]
        .filter(Boolean)
        .join("\n");

      return {
        content: [{ type: "text", text: `${header}\n${output}` }],
        details: undefined as unknown as BashToolDetails,
      };
    },
  });
}
