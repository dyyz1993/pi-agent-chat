/**
 * fork 核心 bash 进程助手的兼容层搬运。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，标签 fork-final-0.78.14）
 *   src/core/tools/output-collector.ts   → OutputCollector
 *   src/core/tools/spawn-managed.ts      → spawnManagedProcess
 *   src/utils/child-process.ts           → waitForChildProcess
 *   src/utils/shell.ts                   → killProcessTree / sanitizeBinaryOutput /
 *                                          getShellEnv / track·untrackDetachedChildPid
 *
 * 上游 1.6.1 内部有同名实现（dist/utils/shell.js、dist/utils/child-process.js），
 * 但包的 exports 只暴露根入口，这些成员不在根导出里；`getShellConfig` 在根导出
 * 上（直接用上游的），其余按 fork 源码逐字节搬运。差异：
 *  - `getShellEnv` 的 binDir 用 `_compat/storage.getAgentDir()`（fork 是同一语义）；
 *  - detached 子进程 pid 跟踪表挂 globalThis（jiti 会对每个 -e 入口复制本模块，
 *    跟踪表必须全进程唯一，写法同 bridge.ts 的共享单例）。
 * fork 的 `spawnProcess`/`cross-spawn`（仅 win32 分支用）没有搬运：fork 的
 * spawnManagedProcess 直接用 node spawn。
 */

import { spawn, type ChildProcess } from "child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  getShellConfig,
  type TruncationResult,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "./storage";

// ── shell.ts：进程树击杀 + detached pid 跟踪 ─────────────────────────

/**
 * Detached child processes must be tracked so they can be killed on parent
 * shutdown signals (SIGHUP/SIGTERM).
 * 跨 jiti 副本共享（fork 是 runner 级单例；上游 loader 对每个 -e 入口复制
 * 本模块，模块级 Set 不共享）。
 */
const TRACKED_PIDS_GLOBAL_KEY = "__pi_agent_chat_compat_tracked_detached_pids__";
const globalPidStore = globalThis as typeof globalThis & {
  [TRACKED_PIDS_GLOBAL_KEY]?: Set<number> | null;
};
let trackedDetachedChildPids: Set<number> | null = null;

function getTrackedDetachedChildPids(): Set<number> {
  const shared = trackedDetachedChildPids ?? globalPidStore[TRACKED_PIDS_GLOBAL_KEY] ?? null;
  if (shared) {
    trackedDetachedChildPids = shared;
    return shared;
  }
  const created = new Set<number>();
  trackedDetachedChildPids = created;
  globalPidStore[TRACKED_PIDS_GLOBAL_KEY] = created;
  return created;
}

export function trackDetachedChildPid(pid: number): void {
  getTrackedDetachedChildPids().add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
  getTrackedDetachedChildPids().delete(pid);
}

export function killTrackedDetachedChildren(): void {
  for (const pid of getTrackedDetachedChildPids()) {
    killProcessTree(pid);
  }
  getTrackedDetachedChildPids().clear();
}

/** Kill a process and all its children (cross-platform). */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    // Use taskkill on Windows to kill process tree
    try {
      spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
    } catch {
      // Ignore errors if taskkill fails
    }
  } else {
    // Use SIGKILL on Unix/Linux/Mac
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Fallback to killing just the child if process group kill fails
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already dead
      }
    }
  }
}

/** fork getShellEnv：PATH 前置 agent dir 的 bin 目录（上游 getBinDir 同语义）。 */
export function getShellEnv(): NodeJS.ProcessEnv {
  const binDir = join(getAgentDir(), "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const hasBinDir = pathEntries.includes(binDir);
  const updatedPath = hasBinDir
    ? currentPath
    : [binDir, currentPath].filter(Boolean).join(delimiter);

  return {
    ...process.env,
    [pathKey]: updatedPath,
  };
}

/**
 * Sanitize binary output for display/storage.
 * Removes characters that crash string-width or cause display issues:
 * - Control characters (except tab, newline, carriage return)
 * - Lone surrogates
 * - Unicode Format characters (crash string-width due to a bug)
 * - Characters with undefined code points
 */
export function sanitizeBinaryOutput(str: string): string {
  // Use Array.from to properly iterate over code points (not code units)
  // This handles surrogate pairs correctly and catches edge cases where
  // codePointAt() might return undefined
  return Array.from(str)
    .filter((char) => {
      const code = char.codePointAt(0);

      // Skip if code point is undefined (edge case with invalid strings)
      if (code === undefined) return false;

      // Allow tab, newline, carriage return
      if (code === 0x09 || code === 0x0a || code === 0x0d) return true;

      // Filter out control characters (0x00-0x1F, except 0x09, 0x0a, 0x0d)
      if (code <= 0x1f) return false;

      // Filter out Unicode format characters
      if (code >= 0xfff9 && code <= 0xfffb) return false;

      return true;
    })
    .join("");
}

// ── child-process.ts：不挂在继承 stdio 句柄上的等待 ──────────────────

const EXIT_STDIO_GRACE_MS = 100;

/**
 * Wait for a child process to terminate without hanging on inherited stdio handles.
 *
 * On Windows, daemonized descendants can inherit the child's stdout/stderr pipe
 * handles. In that case the child emits `exit`, but `close` can hang forever even
 * though the original process is already gone. We wait briefly for stdio to end,
 * then forcibly stop tracking the inherited handles.
 */
export function waitForChildProcess(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    const cleanup = () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
    };

    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };

    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return;
      if (stdoutEnded && stderrEnded) {
        finalize(exitCode);
      }
    };

    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };

    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalizeAfterExit();
      if (!settled) {
        postExitTimer = setTimeout(() => finalize(code), EXIT_STDIO_GRACE_MS);
      }
    };

    const onClose = (code: number | null) => {
      finalize(code);
    };

    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

// ── spawn-managed.ts：detached + 超时/abort 击杀的受管子进程 ─────────

export interface SpawnedProcess {
  child: ChildProcess;
  pid: number | undefined;
  cleanup: () => void;
  isTimedOut: () => boolean;
}

export interface SpawnManagedOptions {
  command: string;
  cwd: string;
  timeout?: number;
  signal?: AbortSignal;
  stdin?: "pipe" | "ignore";
  env?: NodeJS.ProcessEnv;
  shellPath?: string;
}

export function spawnManagedProcess(options: SpawnManagedOptions): SpawnedProcess | Error {
  const { command, cwd, timeout, signal, stdin = "ignore", env, shellPath } = options;

  if (!existsSync(cwd)) {
    return new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
  }

  const { shell, args } = getShellConfig(shellPath);
  const child = spawn(shell, [...args, command], {
    cwd,
    detached: true,
    env: env ?? getShellEnv(),
    stdio: [stdin, "pipe", "pipe"],
  });

  if (child.pid) trackDetachedChildPid(child.pid);

  let timedOut = false;
  let timeoutHandle: NodeJS.Timeout | undefined;

  if (timeout !== undefined && timeout > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      if (child.pid) killProcessTree(child.pid);
    }, timeout * 1000);
  }

  const onAbort = () => {
    if (child.pid) killProcessTree(child.pid);
  };

  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const cleanup = () => {
    if (child.pid) untrackDetachedChildPid(child.pid);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (signal) signal.removeEventListener("abort", onAbort);
  };

  return {
    child,
    pid: child.pid ?? undefined,
    cleanup,
    isTimedOut: () => timedOut,
  };
}

// ── output-collector.ts：尾部截断 + 超限落盘 ─────────────────────────

export class OutputCollector {
  private chunks: Buffer[] = [];
  private chunksBytes = 0;
  private totalBytes = 0;
  private tempFilePath: string | undefined;
  private tempFileStream: ReturnType<typeof createWriteStream> | undefined;
  private readonly maxChunksBytes: number;
  private readonly maxBytes: number;

  constructor(options?: { maxBytes?: number; maxChunksBytes?: number }) {
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxChunksBytes = options?.maxChunksBytes ?? this.maxBytes * 2;
  }

  push(data: Buffer): void {
    this.totalBytes += data.length;
    if (this.totalBytes > this.maxBytes) this.ensureTempFile();
    if (this.tempFileStream) this.tempFileStream.write(data);
    this.chunks.push(data);
    this.chunksBytes += data.length;
    while (this.chunksBytes > this.maxChunksBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift();
      if (!removed) break;
      this.chunksBytes -= removed.length;
    }
  }

  getBufferedText(): string {
    return Buffer.concat(this.chunks).toString("utf-8");
  }

  getTruncation(): TruncationResult {
    const fullText = this.getBufferedText();
    const result = truncateTail(fullText);
    if (result.truncated) this.ensureTempFile();
    return result;
  }

  finalize(): TruncationResult {
    const truncation = this.getTruncation();
    this.close();
    return truncation;
  }

  close(): void {
    this.tempFileStream?.end();
  }

  get fullOutputPath(): string | undefined {
    return this.tempFilePath;
  }

  get totalBytesWritten(): number {
    return this.totalBytes;
  }

  private ensureTempFile(): void {
    if (this.tempFilePath) return;
    const id = randomBytes(8).toString("hex");
    this.tempFilePath = join(tmpdir(), `pi-bash-${id}.log`);
    this.tempFileStream = createWriteStream(this.tempFilePath);
    for (const chunk of this.chunks) this.tempFileStream.write(chunk);
  }
}
