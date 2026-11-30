/**
 * CLI 集成测试的公共件：spawn CLI、累积输出、按行回调。
 *
 * 假模型与"把隔离 agent 目录指到假模型"在 test/helpers/mock-model.ts（和 server 侧集成测试共用），
 * 这里只是转出来方便 CLI 测试 import。
 *
 * server 一律经 test/helpers/integration-server.ts 起隔离的真实 `bun src/server.ts`
 * （HOME / PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR / LOG_DIR 全在一次性目录里）。
 * CLI 自己只连 server 的 WebSocket，不碰 agent 目录。
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export {
  FINAL_TEXT,
  HELLO_TEXT,
  MOCK_MODEL,
  pointAgentDirAtMock,
  startMockModel,
  type MockModel,
} from "../../../helpers/mock-model";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const CLI_ENTRY = path.join(repoRoot, "cli", "pi-chat.mjs");

export type JsonLine = Record<string, unknown>;

export function jsonLines(text: string): JsonLine[] {
  return text
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as JsonLine);
}

export interface CliRunOptions {
  args: string[];
  url: string;
  token: string;
  cwd?: string;
  env?: Record<string, string>;
  /** stdout 每出一整行就回调（驱动交互：看到 ui_request 就写答案） */
  onStdoutLine?: (line: string, run: CliRun) => void;
  onStderrLine?: (line: string, run: CliRun) => void;
}

export interface CliRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  lines: JsonLine[];
  /** 最后一行结果对象 */
  result: JsonLine | undefined;
}

export interface CliRun {
  proc: ChildProcess;
  done: Promise<CliRunResult>;
  write: (line: string) => void;
  stdout: () => string;
  stderr: () => string;
}

/** spawn `node cli/pi-chat.mjs`；token 只经 env；返回累积输出与退出结果的句柄。 */
export function runCli({
  args,
  url,
  token,
  cwd,
  env = {},
  onStdoutLine,
  onStderrLine,
}: CliRunOptions): CliRun {
  const proc = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    env: {
      ...process.env,
      PI_CHAT_URL: url,
      PI_CHAT_TOKEN: token,
      PI_CHAT_RUN_TIMEOUT: "120000",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  spawned.push(proc);
  let stdout = "";
  let stderr = "";
  const tail = { stdout: "", stderr: "" };
  const feed = (
    which: "stdout" | "stderr",
    chunk: Buffer,
    onLine: CliRunOptions["onStdoutLine" | "onStderrLine"],
  ) => {
    if (which === "stdout") stdout += chunk.toString();
    else stderr += chunk.toString();
    tail[which] += chunk.toString();
    let index = tail[which].indexOf("\n");
    while (index >= 0) {
      const line = tail[which].slice(0, index);
      tail[which] = tail[which].slice(index + 1);
      if (line) onLine?.(line, run);
      index = tail[which].indexOf("\n");
    }
  };
  proc.stdout?.on("data", (chunk: Buffer) => feed("stdout", chunk, onStdoutLine));
  proc.stderr?.on("data", (chunk: Buffer) => feed("stderr", chunk, onStderrLine));
  const done = new Promise<CliRunResult>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code) => {
      const lines = jsonLines(stdout);
      resolve({ code, stdout, stderr, lines, result: lines.findLast((l) => l.type === "result") });
    });
  });
  const run: CliRun = {
    proc,
    done,
    write: (line) => proc.stdin?.write(line.endsWith("\n") ? line : `${line}\n`),
    stdout: () => stdout,
    stderr: () => stderr,
  };
  return run;
}

const spawned: ChildProcess[] = [];

/** 测试收尾：按 PID 结束还没退出的 CLI 子进程（SIGKILL 兜底），不看进程名。 */
export async function killSpawnedCli(): Promise<void> {
  for (const proc of spawned) {
    if (proc.exitCode !== null || proc.signalCode !== null) continue;
    proc.kill("SIGKILL");
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}

/** 轮询直到 predicate 为真；超时抛错（带 context）。 */
export async function waitFor<T>(
  what: string,
  predicate: () => T | false | undefined | null,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | false | undefined | null = null;
  while (Date.now() < deadline) {
    last = predicate();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}
