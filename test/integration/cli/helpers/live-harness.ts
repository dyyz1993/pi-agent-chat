/**
 * CLI 集成测试的公共件：假模型（OpenAI 兼容 SSE）、把隔离 agent 目录指到假模型、spawn CLI。
 *
 * server 一律经 test/helpers/integration-server.ts 起隔离的真实 `bun src/server.ts`
 * （HOME / PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR / LOG_DIR 全在一次性目录里）。
 * CLI 自己只连 server 的 WebSocket，不碰 agent 目录。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const CLI_ENTRY = path.join(repoRoot, "cli", "pi-chat.mjs");
export const MOCK_MODEL = "mock/mock-1";

export const FINAL_TEXT = "The tool ran. Final answer from mock model.";
export const HELLO_TEXT = "Hello from mock model.";

export interface MockModel {
  baseUrl: string;
  /** 每次模型请求的消息文本（按顺序；一条消息一项） */
  requests: string[][];
  close: () => Promise<void>;
}

type Message = { role?: string; content: unknown };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : "",
      )
      .join("");
  }
  return "";
}

/** 最后一条 user 消息的文本（工具结果消息不算） */
export function lastUserText(messages: Message[]): string {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  return textOf(lastUser?.content);
}

export type Decision =
  | { kind: "text"; text: string }
  | { kind: "slow"; chunks: number }
  | { kind: "tool"; name: string; args: Record<string, unknown> };

/**
 * 按会话内容路由（不看请求顺序）：
 *   最后一条是 tool 结果 → 收尾文本；用户文本含 TOOLCALL → bash；含 ASKUSER → ask-user-question；
 *   SLOW:<n> → n 个慢 chunk（每个 100ms）；其它 → 短文本。
 * bash 的参数要带 description：这个 app 的 bash 工具是 bash-ext 扩展给的，description 必填
 * （漏了会被参数校验拒绝，工具不执行）。
 */
export function decide(messages: Message[]): Decision {
  const last = messages.at(-1);
  if (last?.role === "tool") return { kind: "text", text: FINAL_TEXT };
  const text = lastUserText(messages);
  if (text.includes("TOOLCALL")) {
    return {
      kind: "tool",
      name: "bash",
      args: { command: "echo mock-tool-ran", description: "print a marker string" },
    };
  }
  if (text.includes("ASKUSER")) {
    return {
      kind: "tool",
      name: "ask-user-question",
      args: {
        title: "Pick one",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope?",
            options: [
              { label: "A", description: "option a" },
              { label: "B", description: "option b" },
            ],
          },
        ],
      },
    };
  }
  if (text.startsWith("SLOW:")) {
    const count = Number.parseInt(text.slice("SLOW:".length).trim(), 10);
    return { kind: "slow", chunks: Number.isFinite(count) && count > 0 ? count : 5 };
  }
  return { kind: "text", text: HELLO_TEXT };
}

export async function startMockModel({ slowChunkDelayMs = 100 } = {}): Promise<MockModel> {
  const requests: string[][] = [];
  let counter = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { messages?: Message[]; model?: string };
    const messages = parsed.messages ?? [];
    requests.push(messages.map((m) => textOf(m.content)));
    const decision = decide(messages);

    const id = `chatcmpl-cli-${++counter}`;
    const created = Math.floor(Date.now() / 1000);
    const model = typeof parsed.model === "string" ? parsed.model : "mock-1";
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
    const done = (promptTokens: number, completionTokens: number) => {
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    };

    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    if (decision.kind === "tool") {
      chunk({ role: "assistant", content: "" });
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call_mock_${counter}`,
            type: "function",
            function: { name: decision.name, arguments: JSON.stringify(decision.args) },
          },
        ],
      });
      chunk({}, "tool_calls");
      done(1, 3);
      return;
    }
    // 词间带空格、结尾不带：模型正文是什么样，CLI 收到的就是什么样
    const pieces =
      decision.kind === "slow"
        ? Array.from({ length: decision.chunks }, (_, index) => `tok${index} `)
        : (decision.text as string)
            .split(" ")
            .map((word, index, all) => (index < all.length - 1 ? `${word} ` : word));
    chunk({ role: "assistant", content: "" });
    for (const piece of pieces) {
      if (res.destroyed) return;
      if (decision.kind === "slow")
        await new Promise((resolve) => setTimeout(resolve, slowChunkDelayMs));
      chunk({ content: piece });
    }
    chunk({}, "stop");
    done(4, pieces.length);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * 把隔离 agent 目录指到假模型：models.json 只剩 mock 一个 provider，去掉拷进来的真实凭据，
 * settings.json 清空——保证 server 起的 CLI 子进程只会、也只能请求假模型（零 token）。
 * 要在第一个 agent.start 之前做（CLI 子进程启动时才读这些文件）。
 */
export function pointAgentDirAtMock(agentDir: string, baseUrl: string): void {
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: `${baseUrl}/v1`,
          apiKey: "mock-key",
          api: "openai-completions",
          models: [
            {
              id: "mock-1",
              name: "Mock Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        },
      },
    }),
  );
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  for (const name of ["auth.json", "models-store.json"]) {
    rmSync(path.join(agentDir, name), { force: true });
  }
}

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
