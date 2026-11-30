/**
 * CLI 异常死亡后的孤儿清理 × 真实上游 CLI（离线：本地假模型，不消耗 token）。
 *
 * 上游的 bash 工具给每条命令单独开进程会话，CLI 被 `kill -9` 后命令照跑。app 给 CLI
 * 一个本次运行独有的环境变量标记，CLI 异常退出后按标记把这些进程清掉
 * （src/shared/agent/upstream-backend/cli-session.ts）。
 *
 *  - 异常死亡：命令跑到一半直接 SIGKILL CLI（不经 stop()）→ 命令进程很快消失；
 *  - 正常停止：命令跑到一半 `client.stop()`（stdin EOF 的 orderly shutdown）→ 上游自己
 *    收掉命令，同样不留进程。
 * 找进程只读 `ps`（断言用），杀只按 PID。上游包不可达时整文件跳过。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import type { AppAgentEvent } from "../../../src/shared/agent/protocol";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI);

const TOOL_COMMAND = "sleep 30 && echo ORPHAN_PROBE_DONE";
/** 每个场景一个独特的后缀，避免并行 / 串行的其它场景互相误认。 */
let scenarioSeq = 0;

const workDirs: string[] = [];
const spawnedPids: number[] = [];
const mocks: Array<{ close: () => Promise<void> }> = [];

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

function startMockModelServer(
  command: string,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let counter = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as {
      messages?: Array<Record<string, unknown>>;
      model?: string;
    };
    const messages = parsed.messages ?? [];
    const last = messages.at(-1);
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const id = `chatcmpl-orphan-${++counter}`;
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
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    if (last?.role !== "tool" && textOf(lastUser?.content).includes("TOOLCALL")) {
      chunk({ role: "assistant", content: "" });
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call_orphan_${counter}`,
            type: "function",
            function: { name: "bash", arguments: JSON.stringify({ command }) },
          },
        ],
      });
      chunk({}, "tool_calls");
    } else {
      chunk({ role: "assistant", content: "Hello from mock model." });
      chunk({}, "stop");
    }
    send({ id, object: "chat.completion.chunk", created, model, choices: [] });
    res.write("data: [DONE]\n\n");
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("mock model server: no port"));
        return;
      }
      const handle = {
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: async () => {
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        },
      };
      mocks.push(handle);
      resolve(handle);
    });
  });
}

async function makeScenario(label: string): Promise<{
  root: string;
  agentDir: string;
  projectDir: string;
  sessionPath: string;
  command: string;
}> {
  scenarioSeq += 1;
  const command = TOOL_COMMAND.replace("ORPHAN_PROBE", `ORPHAN_PROBE_${scenarioSeq}`);
  const root = mkdtempSync(path.join(tmpdir(), `pi-cli-session-${label}-`));
  workDirs.push(root);
  const agentDir = path.join(root, "agent");
  const projectDir = path.join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const mock = await startMockModelServer(command);
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: `${mock.baseUrl}/v1`,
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
  const sessionsDir = path.join(agentDir, "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, `session-${label}.jsonl`);
  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: `orphan-it-${label}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      cwd: projectDir,
    })}\n`,
  );
  return { root, agentDir, projectDir, sessionPath, command };
}

function startClient(scenario: Awaited<ReturnType<typeof makeScenario>>) {
  const client = new UpstreamRpcClient({
    cliPath: UPSTREAM_CLI,
    cwd: scenario.projectDir,
    sessionPath: scenario.sessionPath,
    env: isolatedCliEnv(scenario.root, scenario.agentDir),
    readyTimeoutMs: 120_000,
    requestTimeoutMs: 60_000,
  });
  const events: AppAgentEvent[] = [];
  client.onEvent((event) => events.push(event));
  return {
    client,
    events,
    start: async () => {
      await client.start();
      const pid = client.getProcessSnapshot().pid;
      if (pid) spawnedPids.push(pid);
    },
  };
}

async function waitFor(
  label: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`${label} not satisfied within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** 只读：按命令行文本找出探针命令的 PID（断言用；真正杀进程只按这里拿到的 PID）。 */
function probePids(command: string): Promise<number[]> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-axww", "-o", "pid=,command="], (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      const pids: number[] = [];
      for (const line of String(stdout).split("\n")) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (match && match[2].includes(command)) pids.push(Number(match[1]));
      }
      resolve(pids);
    });
  });
}

/** 兜底清理：测试失败时把探针命令杀掉，别在测试机 / CI 上留 30 秒。 */
async function killProbes(command: string): Promise<void> {
  for (const pid of await probePids(command).catch(() => [])) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

/** 起一个 CLI 并让探针命令跑起来，返回命令进程确实存在的证据。 */
async function runUntilToolIsRunning(label: string) {
  const scenario = await makeScenario(label);
  const run = startClient(scenario);
  await run.start();
  await run.client.prompt("TOOLCALL please run the slow job");
  await waitFor("tool_execution_start", () =>
    run.events.some((event) => event.type === "tool_execution_start"),
  );
  await waitFor(
    "probe command is running",
    async () => (await probePids(scenario.command)).length > 0,
    15_000,
  );
  return { scenario, run };
}

afterAll(async () => {
  for (const pid of spawnedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
  await Promise.all(mocks.map((mock) => mock.close().catch(() => {})));
  for (const dir of workDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!UPSTREAM_AVAILABLE)("crashed CLI leaves no tool processes behind", () => {
  it("SIGKILL on the CLI: the command it was executing is reaped", async () => {
    const { scenario, run } = await runUntilToolIsRunning("crash");
    try {
      const cliPid = run.client.getProcessSnapshot().pid;
      expect(cliPid).toBeTruthy();
      // 进程树快照在工具开跑后 50 / 400 / 1500 ms 拍：等它们拍完再杀
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect((await probePids(scenario.command)).length).toBeGreaterThan(0);
      // 模拟崩溃：不经 stop()，直接杀 CLI 本身
      process.kill(cliPid as number, "SIGKILL");
      await waitFor(
        "probe command reaped after the CLI was killed",
        async () => (await probePids(scenario.command)).length === 0,
        15_000,
      );
    } finally {
      await killProbes(scenario.command);
    }
  }, 180_000);

  it("graceful stop(): upstream itself takes the command down", async () => {
    const { scenario, run } = await runUntilToolIsRunning("stop");
    try {
      await run.client.stop();
      await waitFor(
        "probe command gone after a graceful stop",
        async () => (await probePids(scenario.command)).length === 0,
        15_000,
      );
    } finally {
      await killProbes(scenario.command);
    }
  }, 180_000);
});
