/**
 * run-resume 扩展 × 真实上游 CLI 的集成测试（离线：本地假模型，不消耗 token）。
 *
 * 四种局面各走一遍，全部按 spawn 返回的 PID 清理（SIGKILL 兜底）：
 *  - 工具执行中进程被 kill -9 → 重开后 status 报 crash，autoResume 自动续跑，
 *    模型收到的请求里有「这些工具调用被中断、可能跑了一半」的说明；
 *  - 用户主动停止 → status 报 aborted，autoResume 不动，continue 能在原上下文上续跑；
 *  - 模型请求失败 → status 报 error，continue 后重新回答；
 *  - 正常收尾 → 不可续跑；
 *  - 扩展没加载 → channel 明确拒绝，不伪装成功。
 *
 * 上游包或扩展不可达时整文件跳过。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import type { AppAgentEvent } from "../../../../src/shared/agent/protocol";
import { isolatedCliEnv } from "../../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const RUN_RESUME_ENTRY = path.join(repoRoot, "extensions/run-resume/index.ts");
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI) && existsSync(RUN_RESUME_ENTRY);

const workDirs: string[] = [];
const spawnedPids: number[] = [];
const mocks: MockModel[] = [];

const TOOL_COMMAND = "sleep 8 && echo SLOW_DONE";

// ── 本地假模型 ──────────────────────────────────────────────────────

interface RecordedRequest {
  roles: string[];
  texts: string[];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : ""))
      .join("");
  }
  return "";
}

function startMockModelServer(): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  /** 设成 N：接下来 N 个请求返回 500（测模型出错）。 */
  failNextRequests: number;
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const state = { failNextRequests: 0 };
  let counter = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { messages?: Array<Record<string, unknown>>; model?: string };
    const messages = parsed.messages ?? [];
    const last = messages.at(-1);
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const userText = textOf(lastUser?.content);
    requests.push({ roles: messages.map((m) => String(m.role)), texts: messages.map((m) => textOf(m.content)) });

    if (state.failNextRequests > 0) {
      state.failNextRequests -= 1;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "mock model outage", type: "server_error" } }));
      return;
    }

    const id = `chatcmpl-resume-${++counter}`;
    const created = Math.floor(Date.now() / 1000);
    const model = typeof parsed.model === "string" ? parsed.model : "mock-1";
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
      send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] });

    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    if (last?.role !== "tool" && userText.includes("TOOLCALL")) {
      chunk({ role: "assistant", content: "" });
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call_mock_${counter}`,
            type: "function",
            function: { name: "bash", arguments: JSON.stringify({ command: TOOL_COMMAND }) },
          },
        ],
      });
      chunk({}, "tool_calls");
    } else {
      const text = last?.role === "tool" ? "The tool ran. Final answer from mock model." : "Hello from mock model.";
      chunk({ role: "assistant", content: text });
      chunk({}, "stop");
    }
    send({ id, object: "chat.completion.chunk", created, model, choices: [], usage: { prompt_tokens: 1, completion_tokens: 3, total_tokens: 4 } });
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
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        get failNextRequests() {
          return state.failNextRequests;
        },
        set failNextRequests(value: number) {
          state.failNextRequests = value;
        },
        close: async () => {
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        },
      });
    });
  });
}

// ── 脚手架 ──────────────────────────────────────────────────────────

type MockModel = Awaited<ReturnType<typeof startMockModelServer>>;

interface Scenario {
  root: string;
  agentDir: string;
  projectDir: string;
  sessionPath: string;
  mock: MockModel;
}

function makeSessionFile(root: string, projectPath: string, label: string): string {
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, `session-${label}.jsonl`);
  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: `resume-it-${label}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      cwd: projectPath,
    })}\n`,
  );
  return sessionPath;
}

/** 一个隔离的场景目录 + 假模型；settings 关掉自动重试，让「模型出错」的局面快速落定。 */
async function makeScenario(label: string): Promise<Scenario> {
  const root = mkdtempSync(path.join(tmpdir(), `pi-resume-live-${label}-`));
  workDirs.push(root);
  const agentDir = path.join(root, "agent");
  const projectDir = path.join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const mock = await startMockModelServer();
  mocks.push(mock);
  writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false } }, null, 2),
  );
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
  const sessionPath = makeSessionFile(root, projectDir, label);
  return { root, agentDir, projectDir, sessionPath, mock };
}

function startClient(scenario: Scenario, options: { withExtension?: boolean } = {}) {
  const extraArgs = options.withExtension === false ? [] : ["-e", RUN_RESUME_ENTRY];
  const client = new UpstreamRpcClient({
    cliPath: UPSTREAM_CLI,
    cwd: scenario.projectDir,
    sessionPath: scenario.sessionPath,
    extraArgs,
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

async function waitFor(label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`${label} not satisfied within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const sawEvent = (events: AppAgentEvent[], type: string) => events.some((event) => event.type === type);

/** 桥的回包是 `{ ...结果, invokeId }`：去掉 invokeId 再断言。 */
async function stripInvokeId(reply: unknown): Promise<Record<string, unknown>> {
  const raw = (await reply) as Record<string, unknown>;
  delete raw.invokeId;
  return raw;
}

function resumeChannel(client: UpstreamRpcClient) {
  const channel = client.channel("resume");
  return {
    status: () => stripInvokeId(channel.call("status", {})),
    autoResume: () => stripInvokeId(channel.call("autoResume", {})),
  };
}

/** 等 `resume` channel 经 hello 通告（CLI 就绪与 hello 帧到达之间有极小的窗口）。 */
async function waitUntilSupported(client: UpstreamRpcClient): Promise<void> {
  await waitFor(
    "resume channel hello",
    async () => {
      try {
        const reply = await resumeChannel(client).status();
        return reply.supported === true;
      } catch {
        return false;
      }
    },
    30_000,
  );
}

/** 直接读会话 JSONL：按类型列出 custom_message / custom 条目。 */
function sessionMarks(sessionPath: string): { markers: string[]; settled: string[] } {
  const markers: string[] = [];
  const settled: string[] = [];
  for (const line of readFileSync(sessionPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type === "custom_message" && entry.customType === "run_resume") {
      const details = (entry.details ?? {}) as { trigger?: string };
      markers.push(String(details.trigger));
    }
    if (entry.type === "custom" && entry.customType === "run_resume_settled") {
      settled.push(String((entry.data as { outcome?: string } | undefined)?.outcome));
    }
  }
  return { markers, settled };
}

function stopClientHard(client: UpstreamRpcClient): void {
  const pid = client.getProcessSnapshot().pid;
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // 已退出
  }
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

describe.skipIf(!UPSTREAM_AVAILABLE)("run-resume extension live", () => {
  it(
    "工具执行中进程被 kill -9：重开后自动续跑，模型被告知哪些调用被中断",
    async () => {
      const scenario = await makeScenario("crash");
      const first = startClient(scenario);
      await first.start();

      await first.client.prompt("TOOLCALL please run the slow job");
      await waitFor("tool_execution_start", () => sawEvent(first.events, "tool_execution_start"));
      // 助手消息在工具开跑前已落盘；稍等一下再杀，确保杀在工具执行期间
      await new Promise((resolve) => setTimeout(resolve, 1500));
      stopClientHard(first.client);
      await new Promise((resolve) => setTimeout(resolve, 700));

      const second = startClient(scenario);
      await second.start();
      await waitUntilSupported(second.client);
      const resume = resumeChannel(second.client);

      const before = await resume.status();
      expect(before).toMatchObject({
        supported: true,
        canContinue: true,
        interrupted: { kind: "crash", toolCalls: [{ name: "bash" }] },
      });

      expect(await resume.autoResume()).toEqual({ started: true });
      await waitFor("agent_settled after auto resume", () => sawEvent(second.events, "agent_settled"));

      const after = await resume.status();
      expect(after).toMatchObject({ canContinue: false, interrupted: null });

      const marks = sessionMarks(scenario.sessionPath);
      expect(marks.markers).toEqual(["auto"]);
      expect(marks.settled).toEqual(["completed"]);

      const request = scenario.mock.requests.at(-1);
      expect(request?.roles).toContain("tool");
      expect(request?.texts.some((text) => text.includes("No result provided"))).toBe(true);
      expect(request?.texts.some((text) => text.includes("MAY have run partially"))).toBe(true);
      expect(request?.texts.some((text) => text.includes("sleep 8 && echo SLOW_DONE"))).toBe(true);

      stopClientHard(second.client);
      await scenario.mock.close();
    },
    180_000,
  );

  it(
    "用户主动停止：不自动续跑，continue 在原上下文上接着跑",
    async () => {
      const scenario = await makeScenario("abort");
      const run = startClient(scenario);
      await run.start();
      await waitUntilSupported(run.client);
      const resume = resumeChannel(run.client);

      await run.client.prompt("TOOLCALL please run the slow job");
      await waitFor("tool_execution_start", () => sawEvent(run.events, "tool_execution_start"));
      await new Promise((resolve) => setTimeout(resolve, 800));
      await run.client.abort();
      await waitFor("agent_settled after abort", () => sawEvent(run.events, "agent_settled"));

      expect(await resume.status()).toMatchObject({
        canContinue: true,
        interrupted: { kind: "aborted", toolCalls: [] },
      });
      expect(await resume.autoResume()).toEqual({ started: false, reason: "manual_only" });

      await run.client.continue();
      await waitFor(
        "second agent_settled after continue",
        () => run.events.filter((event) => event.type === "agent_settled").length >= 2,
      );
      expect(await resume.status()).toMatchObject({ canContinue: false, interrupted: null });

      const marks = sessionMarks(scenario.sessionPath);
      expect(marks.markers).toEqual(["manual"]);
      expect(marks.settled).toEqual(["aborted", "completed"]);
      const request = scenario.mock.requests.at(-1);
      expect(request?.texts.some((text) => text.includes("The user stopped the previous run"))).toBe(true);

      stopClientHard(run.client);
      await scenario.mock.close();
    },
    180_000,
  );

  it(
    "模型请求失败：报 error，continue 后重新回答",
    async () => {
      const scenario = await makeScenario("error");
      const run = startClient(scenario);
      await run.start();
      await waitUntilSupported(run.client);
      const resume = resumeChannel(run.client);

      scenario.mock.failNextRequests = 1;
      await run.client.prompt("hello, are you there?");
      await waitFor("agent_settled after model error", () => sawEvent(run.events, "agent_settled"));

      const failed = await resume.status();
      expect(failed).toMatchObject({ canContinue: true, interrupted: { kind: "error" } });
      expect(String((failed.interrupted as { errorDetail?: string }).errorDetail ?? "")).not.toBe("");
      expect(await resume.autoResume()).toEqual({ started: false, reason: "manual_only" });

      await run.client.continue();
      await waitFor(
        "second agent_settled after continue",
        () => run.events.filter((event) => event.type === "agent_settled").length >= 2,
      );
      expect(await resume.status()).toMatchObject({ canContinue: false, interrupted: null });

      const marks = sessionMarks(scenario.sessionPath);
      expect(marks.markers).toEqual(["manual"]);
      expect(marks.settled).toEqual(["error", "completed"]);
      const request = scenario.mock.requests.at(-1);
      expect(request?.texts.some((text) => text.includes("stopped with an error"))).toBe(true);

      stopClientHard(run.client);
      await scenario.mock.close();
    },
    180_000,
  );

  it(
    "正常收尾的会话：不可续跑",
    async () => {
      const scenario = await makeScenario("normal");
      const run = startClient(scenario);
      await run.start();
      await waitUntilSupported(run.client);
      const resume = resumeChannel(run.client);

      await run.client.prompt("hello there");
      await waitFor("agent_settled", () => sawEvent(run.events, "agent_settled"));

      expect(await resume.status()).toMatchObject({
        canContinue: false,
        interrupted: null,
        reason: "not_interrupted",
      });
      expect(await resume.autoResume()).toEqual({ started: false, reason: "not_interrupted" });
      await expect(run.client.continue()).rejects.toThrow(/did not start \(not_interrupted\)/);
      expect(sessionMarks(scenario.sessionPath).markers).toEqual([]);

      stopClientHard(run.client);
      await scenario.mock.close();
    },
    180_000,
  );

  it(
    "扩展没加载：channel 明确拒绝",
    async () => {
      const scenario = await makeScenario("noext");
      const run = startClient(scenario, { withExtension: false });
      await run.start();
      await expect(run.client.continue()).rejects.toThrow(/channel resume .*not available/);
      stopClientHard(run.client);
      await scenario.mock.close();
    },
    180_000,
  );
});
