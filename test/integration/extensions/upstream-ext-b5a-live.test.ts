/**
 * @vitest-environment node
 *
 * ext-b5a 批次（coordinator / subagent-v2）真实 CLI 集成测试：
 * 真实上游 CLI + fd3 桥 + 2 个扩展一起加载 + 本地假模型（标记路由到工具调用）
 * + 隔离 PI_CODING_AGENT_DIR + 临时项目目录。
 *
 * 覆盖：
 *  - 两个扩展一起加载时 CLI 正常启动，getChannelCapabilities 里
 *    coordinator / subagent 可用（subagent-v2 对 coordinator channel 走
 *    attachChannel 复用，属主的 server handler 不被清掉）；
 *  - coordinator channel：空 store 的 session_delegate_list 回复形状与
 *    fork-full 夹具一致（{tasks:[]}）→ session_delegate 往返（创建 →
 *    coordinator-tasks.json 落在会话目录且形状与 fork types 一致 → list 可见
 *    → status 形状 → stop → remove → clear_stopped），task_started /
 *    task_stopped 推送形状；
 *  - 真实 turn 调 session_delegate 工具（假模型路由）→ 工具文本 +
 *    JSONL 落 coordinator_delegate 条目；
 *  - 真实 turn 调 subagent 工具（user 目录 worker agent，PI_SUBAGENT_DEPTH
 *    未设置 → depth=1）→ session_delegate_sync 参数形状（depth/toolCallId）
 *    → 工具返回 finalText → JSONL 落 subagent 条目。
 *
 * 结束按 PID 清理、SIGKILL 兜底。上游包或扩展不可达时整文件跳过。
 * 完全离线，不消耗 token；HOME/PI_CODING_AGENT_DIR 全部指向临时目录。
 */
import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";
import { waitForCondition } from "../../helpers/extensions/wait-for-condition";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const EXTENSION_DIR = path.join(repoRoot, "extensions");
const EXTENSION_ENTRIES = ["coordinator", "subagent-v2"].map((name) =>
  path.join(EXTENSION_DIR, name, "index.ts"),
);
const UPSTREAM_AVAILABLE =
  existsSync(UPSTREAM_CLI) && EXTENSION_ENTRIES.every((entry) => existsSync(entry));

// ── 本地假模型（OpenAI 兼容 SSE；标记 → 工具调用）─────────────────────

interface ModelServer {
  baseUrl: string;
  close: () => Promise<void>;
}

function lastUserText(messages: Array<{ role: string; content: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "user") continue;
    const content = messages[i].content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((block) =>
          block && typeof block === "object" && (block as { type?: string }).type === "text"
            ? ((block as { text?: string }).text ?? "")
            : "",
        )
        .join("");
    }
  }
  return "";
}

function textChunk(
  id: string,
  model: string,
  delta: Record<string, unknown>,
  finish: string | null,
) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

async function startMockModelServer(): Promise<ModelServer> {
  const server = createHttpServer((req, res) => {
    void (async () => {
      try {
        if (req.method === "GET" && /\/models$/.test(req.url ?? "")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
          return;
        }
        if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url ?? "")) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: `no route: ${req.method} ${req.url}` } }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ role: string; content: unknown }>;
          model?: string;
        };
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const last = messages.at(-1);
        const userText = lastUserText(messages);
        const model = typeof body.model === "string" ? body.model : "mock-1";
        const id = `chatcmpl-b5a-${Math.random().toString(36).slice(2, 8)}`;

        let toolCall: { name: string; arguments: Record<string, unknown> } | null = null;
        if (last?.role !== "tool") {
          if (userText.includes("DELEGATEBG")) {
            toolCall = {
              name: "session_delegate",
              arguments: {
                task: "live delegate task",
                projectPath: process.env.B5A_PROJECT_PATH ?? "/tmp",
              },
            };
          } else if (userText.includes("SUBAGENT")) {
            toolCall = {
              name: "subagent",
              arguments: { agent: "worker", task: "live subagent task" },
            };
          }
        }

        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const write = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
        write(textChunk(id, model, { role: "assistant", content: "" }, null));
        if (toolCall) {
          write(
            textChunk(
              id,
              model,
              {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${Math.random().toString(36).slice(2, 8)}`,
                    type: "function",
                    function: {
                      name: toolCall.name,
                      arguments: JSON.stringify(toolCall.arguments),
                    },
                  },
                ],
              },
              null,
            ),
          );
          write(textChunk(id, model, {}, "tool_calls"));
        } else {
          const text =
            last?.role === "tool" ? "The tool ran. Final answer." : "Hello from mock model.";
          write(textChunk(id, model, { content: text }, null));
          write(textChunk(id, model, {}, "stop"));
        }
        write({
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
        });
        res.write("data: [DONE]\n\n");
        res.end();
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(error) } }));
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ── 基础设施 ────────────────────────────────────────────────────────────

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeAgentDir(root: string, mockBaseUrl: string): string {
  const agentDir = path.join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: mockBaseUrl,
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
  // subagent 工具的 user agent 发现源：一个 worker agent（fork 默认解析首选）
  mkdirSync(path.join(agentDir, "agents"), { recursive: true });
  writeFileSync(
    path.join(agentDir, "agents", "worker.md"),
    ["---", "name: worker", "description: Live test worker agent", "---", "# Worker"].join("\n"),
  );
  return agentDir;
}

function makeSessionFile(root: string, projectPath: string): string {
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: `ext-b5a-it-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
}

function trackClient(client: UpstreamRpcClient): void {
  const pid = client.getProcessSnapshot().pid;
  if (pid) spawnedPids.push(pid);
}

async function stopClientHard(client: UpstreamRpcClient | undefined): Promise<void> {
  if (!client) return;
  await client.stop().catch(() => {});
  const pid = client.getProcessSnapshot().pid;
  if (pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

/** hello 通告到达前 call 会以 not available 拒绝：轮询直到可调用或超时。 */
async function callWhenRegistered(
  client: UpstreamRpcClient,
  channel: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return (await client.channel(channel).call(method, params, 5_000)) as Record<string, unknown>;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("not available") && !message.includes("timed out")) throw err;
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function waitFor<T>(
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return waitForCondition(fn, timeoutMs, label);
}

interface DelegateCallRecord {
  method: string;
  params: Record<string, unknown>;
}

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "ext-b5a 双扩展 live（真实 CLI + fd3 桥 + coordinator/subagent-v2）",
  () => {
    let mock: ModelServer;
    let root: string;
    let projectPath: string;
    let agentDir: string;
    let sessionPath: string;
    let sessionDir: string;
    let client: UpstreamRpcClient;
    const delegateCalls: DelegateCallRecord[] = [];
    const pushedEvents: Array<Record<string, unknown>> = [];
    let childSeq = 0;
    let stopResponder: (() => void) | undefined;

    beforeAll(async () => {
      mock = await startMockModelServer();
      root = mkdtempSync(path.join(tmpdir(), "pi-ext-b5a-live-"));
      workDirs.push(root);
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });
      process.env.B5A_PROJECT_PATH = projectPath;
      agentDir = makeAgentDir(root, mock.baseUrl);
      sessionPath = makeSessionFile(root, projectPath);
      sessionDir = path.dirname(sessionPath);
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        // HOME 也必须隔离：node 在 HOME 未设置时回退到系统用户目录
        env: isolatedCliEnv(root, agentDir),
        extraArgs: ["-ne", ...EXTENSION_ENTRIES.flatMap((entry) => ["-e", entry])],
        readyTimeoutMs: 120_000,
      });
      await client.start();
      trackClient(client);

      // 测试扮演 app 侧 CoordinatorHandler：把扩展发来的 __call 帧按 fork
      // 形状回包（reply = 带匹配 invokeId 的帧）。只实现桩行为，不真正起子会话。
      stopResponder = client.channel("coordinator").onReceive((data: unknown) => {
        const d = (data ?? {}) as Record<string, unknown>;
        const method = d.__call;
        const invokeId = d.invokeId;
        if (typeof method !== "string" || typeof invokeId !== "string") {
          // 事件推送（task_started / task_stopped / task_error 等）
          if (d && typeof d === "object" && !("invokeId" in d)) pushedEvents.push(d);
          return;
        }
        delegateCalls.push({ method, params: d });
        let result: Record<string, unknown>;
        switch (method) {
          case "session_delegate":
            result = { sessionId: `sess-child-${++childSeq}`, status: "started" };
            break;
          case "session_delegate_sync":
            result = {
              sessionId: `sess-sync-${++childSeq}`,
              status: "completed",
              exitCode: 0,
              finalText: "sync delegate finished",
            };
            break;
          case "session_delegate_send":
            result = { delivered: true, targetStatus: "started" };
            break;
          case "session_delegate_status":
            result = { task: null, status: "idle" };
            break;
          case "session_delegate_stop":
            result = { ok: true };
            break;
          case "session_delegate_remove":
            result = { ok: true };
            break;
          case "session_delegate_clear_stopped":
            result = { removed: 0 };
            break;
          default:
            result = {};
        }
        client.channel("coordinator").send({ ...result, invokeId });
      });

      try {
        await waitFor(
          async () => {
            const caps = (await client.getChannelCapabilities()) as {
              channels?: Record<string, { available?: boolean }>;
            };
            const channels = caps.channels ?? {};
            return (
              channels["coordinator"]?.available === true &&
              channels["subagent"]?.available === true
            );
          },
          120_000,
          "fd3 hello registration of coordinator/subagent",
        );
      } catch (err: unknown) {
        console.log("[ext-b5a-live] CLI stdout tail:\n", client.getStdout().slice(-3000));
        console.log("[ext-b5a-live] CLI stderr tail:\n", client.getStderr().slice(-3000));
        throw err;
      }
    }, 300_000);

    afterAll(async () => {
      stopResponder?.();
      await stopClientHard(client);
      await mock?.close().catch(() => {});
      delete process.env.B5A_PROJECT_PATH;
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
      void spawnedPids;
    }, 60_000);

    it("getChannelCapabilities：coordinator / subagent 都可用", async () => {
      const caps = (await client.getChannelCapabilities()) as {
        backend: string;
        channels: Record<
          string,
          { available: boolean; mappedMethods: number; reason: string | null }
        >;
      };
      expect(caps.backend).toBe("upstream");
      for (const name of ["coordinator", "subagent"]) {
        expect(caps.channels[name]).toMatchObject({ available: true, mappedMethods: 0 });
        expect(caps.channels[name]?.reason).toContain("registered via bridge");
      }
    }, 60_000);

    it("session_delegate_list（空 store）回复形状与 fork-full 夹具一致", async () => {
      const list = await callWhenRegistered(client, "coordinator", "session_delegate_list", {});
      // fork-full 夹具 dataShape: {tasks:[]}（reply 帧额外带 invokeId 关联字段）
      expect(Object.keys(list).filter((k) => k !== "invokeId")).toEqual(["tasks"]);
      expect(Array.isArray(list.tasks)).toBe(true);
      expect(list.tasks).toHaveLength(0);
    }, 60_000);

    it("session_delegate 往返：创建 → coordinator-tasks.json 落会话目录 → list → status → stop → remove → clear_stopped", async () => {
      const pushed: Array<Record<string, unknown>> = [];
      const off = client.channel("coordinator").onReceive((data: unknown) => {
        const d = (data ?? {}) as Record<string, unknown>;
        if (!("invokeId" in d) && typeof d.type === "undefined" && "sessionId" in d) pushed.push(d);
      });
      try {
        // 1) 创建（扩展侧 server handler：经 serverProxy 调宿主桩，写 store）
        const created = await callWhenRegistered(client, "coordinator", "session_delegate", {
          task: "round trip task",
          projectPath,
          title: "Round Trip",
          replyMode: "followUp",
          timeoutMs: 600_000,
        });
        expect(created).toMatchObject({ sessionId: "sess-child-1", status: "started" });

        // 2) coordinator-tasks.json 落在会话目录（与 session JSONL 同目录），
        //    内容形状与 fork DelegatedTask 一致
        const storePath = path.join(sessionDir, "coordinator-tasks.json");
        const stored = JSON.parse(readFileSync(storePath, "utf8")) as Array<
          Record<string, unknown>
        >;
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          sessionId: "sess-child-1",
          title: "Round Trip",
          task: "round trip task",
          projectPath,
          status: "idle",
          replyMode: "followUp",
          timeoutMs: 600_000,
        });
        expect(typeof stored[0].dispatchedAt).toBe("number");
        expect(typeof stored[0].timeoutAt).toBe("number");

        // 3) task_started 推送（扩展 → 宿主的 push 帧）
        const started = await waitFor(
          () => pushed.find((p) => p.sessionId === "sess-child-1" && p.task === "round trip task"),
          15_000,
          "task_started push",
        );
        expect(started).toMatchObject({
          sessionId: "sess-child-1",
          title: "Round Trip",
          task: "round trip task",
        });

        // 4) list：store 里能看到该任务，状态经宿主刷新（idle）
        const list = (await callWhenRegistered(client, "coordinator", "session_delegate_list", {})) as {
          tasks: Array<{ sessionId: string; status: string }>;
        };
        expect(list.tasks).toHaveLength(1);
        expect(list.tasks[0]).toMatchObject({ sessionId: "sess-child-1", status: "idle" });

        // 5) status： DelegateStatusExt 形状（task + status + isCompacting + contextUsage）
        const status = await callWhenRegistered(client, "coordinator", "session_delegate_status", {
          sessionId: "sess-child-1",
        });
        expect(status.task).toMatchObject({ sessionId: "sess-child-1", status: "idle" });
        expect(status.status).toBe("idle");
        expect(status.isCompacting).toBe(false);
        expect(status.contextUsage).toEqual({ tokens: null, contextWindow: 0, percent: null });

        // 6) stop：{ok:true} + store 标记 stopped + task_stopped 推送
        const stopped = await callWhenRegistered(client, "coordinator", "session_delegate_stop", {
          sessionId: "sess-child-1",
        });
        expect(Object.keys(stopped).filter((k) => k !== "invokeId")).toEqual(["ok"]);
        expect(stopped.ok).toBe(true);
        await waitFor(
          () => pushed.some((p) => p.sessionId === "sess-child-1" && Object.keys(p).length === 1),
          15_000,
          "task_stopped push",
        );
        const afterStop = JSON.parse(readFileSync(storePath, "utf8")) as Array<
          Record<string, unknown>
        >;
        expect(afterStop[0]).toMatchObject({ sessionId: "sess-child-1", status: "stopped" });
        expect(typeof afterStop[0].completedAt).toBe("number");

        // 7) remove：{ok:true} + store 清空
        const removed = await callWhenRegistered(client, "coordinator", "session_delegate_remove", {
          sessionId: "sess-child-1",
        });
        expect(Object.keys(removed).filter((k) => k !== "invokeId")).toEqual(["ok"]);
        expect(removed.ok).toBe(true);
        const afterRemove = JSON.parse(readFileSync(storePath, "utf8")) as Array<unknown>;
        expect(afterRemove).toHaveLength(0);

        // 8) clear_stopped：{removed:0}
        const cleared = await callWhenRegistered(
          client,
          "coordinator",
          "session_delegate_clear_stopped",
          {},
        );
        expect(Object.keys(cleared).filter((k) => k !== "invokeId")).toEqual(["removed"]);
        expect(cleared.removed).toBe(0);
      } finally {
        off();
      }
    }, 120_000);

    it("真实 turn 调 session_delegate 工具 → 工具文本 + JSONL coordinator_delegate 条目", async () => {
      await client.prompt("DELEGATEBG please");
      await client.waitForIdle(180_000);

      const jsonl = readFileSync(sessionPath, "utf8");
      const entries = jsonl
        .split("\n")
        .filter((line) => line.includes('"customType":"coordinator_delegate"'))
        .map((line) => JSON.parse(line) as { type: string; customType: string; data: Record<string, unknown> });
      expect(entries.length).toBeGreaterThan(0);
      const last = entries.at(-1)!;
      expect(last.type).toBe("custom");
      expect(last.data).toMatchObject({
        sessionId: expect.stringMatching(/^sess-child-\d+$/),
        status: "started",
        task: "live delegate task",
        projectPath,
        replyMode: "interrupt",
        dispatchedBy: expect.any(String),
      });

      // 工具执行走了宿主桩：session_delegate 调用到达 responder
      expect(
        delegateCalls.some((c) => c.method === "session_delegate" && c.params.task === "live delegate task"),
      ).toBe(true);
    }, 240_000);

    it("真实 turn 调 subagent 工具 → session_delegate_sync（depth=1 + toolCallId）→ finalText + JSONL subagent 条目", async () => {
      const syncCallsBefore = delegateCalls.filter((c) => c.method === "session_delegate_sync").length;
      await client.prompt("SUBAGENT please");
      await client.waitForIdle(180_000);

      const syncCalls = delegateCalls.filter((c) => c.method === "session_delegate_sync");
      expect(syncCalls.length).toBeGreaterThan(syncCallsBefore);
      const sync = syncCalls.at(-1)!;
      expect(sync.params).toMatchObject({
        task: "live subagent task",
        title: "worker: live subagent task",
        agent: "worker",
        depth: 1,
        projectPath,
      });
      expect(typeof sync.params.toolCallId).toBe("string");

      const jsonl = readFileSync(sessionPath, "utf8");
      const entries = jsonl
        .split("\n")
        .filter((line) => line.includes('"customType":"subagent"'))
        .map((line) => JSON.parse(line) as { type: string; customType: string; data: Record<string, unknown> });
      expect(entries.length).toBeGreaterThan(0);
      const last = entries.at(-1)!;
      expect(last.type).toBe("custom");
      expect(last.data).toMatchObject({
        sessionId: expect.stringMatching(/^sess-sync-\d+$/),
        description: "worker",
        instruction: "live subagent task",
        exitCode: 0,
        finalText: "sync delegate finished",
      });
    }, 240_000);
  },
);
