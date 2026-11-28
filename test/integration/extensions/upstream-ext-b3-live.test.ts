/**
 * @vitest-environment node
 *
 * ext-b3 批次（todo-ext / bash-ext / loop-scheduler）真实 CLI 集成测试：
 * 真实上游 CLI + fd3 桥 + 3 个扩展一起加载 + 本地假模型（标记路由到工具调用）
 * + 隔离 PI_CODING_AGENT_DIR + 临时 git 仓库项目。
 *
 * 覆盖：
 *  - 3 个扩展一起加载时 CLI 正常启动，getChannelCapabilities 里
 *    todo / bash / loop-scheduler 可用；
 *  - bash-ext（channel 名是 "bash"）：经桥调 list（空）→ 真实 turn 调 bash 工具
 *    （backgroundAfter=2s 的 sleep）→ list 能看到该后台进程 →
 *    subscribe_output / write_stdin 的回复形状 → kill → remove → list 为空；
 *  - loop-scheduler：list / getStatus 回复形状与 fork-realnames 夹具一致 →
 *    create 一个远期 cron（次年 1 月 1 日）→ list 可见 → toggle 停止 →
 *    getStatus isRunning=false → remove → list 空；
 *  - todo-ext：真实 turn 调 todo 工具 add → todo channel 的 push（onReceive）
 *    形状与 fork 一致（action/todos/timestamp）→ session JSONL 落了
 *    customType=todo 条目。
 *
 * 结束按 PID 清理、SIGKILL 兜底、断言无残留 bash 子进程。
 * 上游包或扩展不可达时整文件跳过。完全离线，不消耗 token。
 */
import { execSync } from "node:child_process";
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
const EXTENSION_ENTRIES = ["todo-ext", "bash-ext", "loop-scheduler"].map((name) =>
  path.join(EXTENSION_DIR, name, "index.ts"),
);
const UPSTREAM_AVAILABLE =
  existsSync(UPSTREAM_CLI) && EXTENSION_ENTRIES.every((entry) => existsSync(entry));

// ── 本地假模型（OpenAI 兼容 SSE；标记 → 工具调用）─────────────────────

interface ModelServer {
  baseUrl: string;
  /** 每次模型请求的元数据；userTexts 是模型实际看到的 user 轮次文本。 */
  calls: Array<{ index: number; userTexts?: string[]; route?: string }>;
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
  const calls: ModelServer["calls"] = [];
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
        // 模型实际看到的 user 轮次（末 64 条、每条截 2000 字符）：用来证明扩展的
        // context 注入真的到达了 provider。
        calls.push({
          index: calls.length,
          userTexts: messages
            .filter((m) => m.role === "user")
            .slice(-64)
            .map((m) => lastUserText([m]).slice(0, 2000)),
        });
        const model = typeof body.model === "string" ? body.model : "mock-1";
        const id = `chatcmpl-b3-${Math.random().toString(36).slice(2, 8)}`;

        let toolCall: { name: string; arguments: Record<string, unknown> } | null = null;
        if (last?.role !== "tool") {
          if (userText.includes("BASHBG")) {
            toolCall = {
              name: "bash",
              arguments: {
                command: "sleep 30",
                description: "live background target",
                backgroundAfter: 2,
                timeout: 120,
              },
            };
          } else if (userText.includes("TODOADD")) {
            toolCall = {
              name: "todo",
              arguments: { action: "add", text: "live todo item", priority: "high" },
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
    calls,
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
  return agentDir;
}

function makeSessionFile(root: string, projectPath: string): string {
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: `ext-b3-it-${Date.now()}`,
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

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "ext-b3 三扩展 live（真实 CLI + fd3 桥 + todo/bash/loop-scheduler）",
  () => {
    let mock: ModelServer;
    let root: string;
    let projectPath: string;
    let agentDir: string;
    let sessionPath: string;
    let client: UpstreamRpcClient;
    let bashId: string;
    /** 测试里经 bash channel 观察到的后台目标进程 PID（收尾时按 PID 核对已退出）。 */
    const bashChildPids: number[] = [];

    beforeAll(async () => {
      mock = await startMockModelServer();
      root = mkdtempSync(path.join(tmpdir(), "pi-ext-b3-live-"));
      workDirs.push(root);
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });
      execSync("git init -q", { cwd: projectPath });
      execSync('git config user.email "test@example.com" && git config user.name "test"', {
        cwd: projectPath,
      });
      agentDir = makeAgentDir(root, mock.baseUrl);
      sessionPath = makeSessionFile(root, projectPath);
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        env: isolatedCliEnv(root, agentDir, {
          // loop-scheduler：测试进程不参与锁竞争（不启动 cron 心跳）
          PI_WARM_STANDBY: "1",
        }),
        extraArgs: ["-ne", ...EXTENSION_ENTRIES.flatMap((entry) => ["-e", entry])],
        readyTimeoutMs: 120_000,
      });
      await client.start();
      trackClient(client);
      try {
        await waitFor(
          async () => {
            const caps = (await client.getChannelCapabilities()) as {
              channels?: Record<string, { available?: boolean }>;
            };
            const channels = caps.channels ?? {};
            return (
              channels["bash"]?.available === true &&
              channels["todo"]?.available === true &&
              channels["loop-scheduler"]?.available === true
            );
          },
          120_000,
          "fd3 hello registration of bash/todo/loop-scheduler",
        );
      } catch (err: unknown) {
        console.log("[ext-b3-live] CLI stdout tail:\n", client.getStdout().slice(-3000));
        console.log("[ext-b3-live] CLI stderr tail:\n", client.getStderr().slice(-3000));
        throw err;
      }
    }, 300_000);

    afterAll(async () => {
      await stopClientHard(client);
      await mock?.close().catch(() => {});
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
      // 断言无残留 bash 子进程：只核对测试自己记下的 PID（channel 事件里的 pid）。
      // 不能用 `ps | grep sleep 30`——那会匹配到别的会话的 `sleep 300` 之类的进程
      // （这台机器上同时有别的任务在跑），造成假失败，也绝不能据此去 kill。
      await new Promise((resolve) => setTimeout(resolve, 500));
      const stillAlive = bashChildPids.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      expect(stillAlive).toEqual([]);
      expect(bashChildPids.length).toBeGreaterThan(0);
      void spawnedPids;
    }, 60_000);

    it("getChannelCapabilities：todo / bash / loop-scheduler 都可用", async () => {
      const caps = (await client.getChannelCapabilities()) as {
        backend: string;
        channels: Record<
          string,
          { available: boolean; mappedMethods: number; reason: string | null }
        >;
      };
      expect(caps.backend).toBe("upstream");
      for (const name of ["todo", "bash", "loop-scheduler"]) {
        expect(caps.channels[name]).toMatchObject({ available: true, mappedMethods: 0 });
        expect(caps.channels[name]?.reason).toContain("registered via bridge");
      }
    }, 60_000);

    it("bash-ext：桥上 list（空）→ 后台 sleep → list 可见 → subscribe/write_stdin 形状 → kill+remove → list 空", async () => {
      // 1) list（空）
      const emptyList = await callWhenRegistered(client, "bash", "list", {});
      expect(emptyList).toMatchObject({ type: "list" });
      expect(Array.isArray(emptyList.processes)).toBe(true);
      expect(emptyList.processes).toHaveLength(0);
      expect(typeof emptyList.timestamp).toBe("number");

      // 2) 真实 turn 调 bash 工具（backgroundAfter=2s 的 sleep 30 → 自动转后台）
      const terminatedEvents: Array<Record<string, unknown>> = [];
      const off = client.channel("bash").onReceive((data: unknown) => {
        const d = data as { type?: string };
        if (d?.type === "terminated") terminatedEvents.push(data as Record<string, unknown>);
      });
      try {
        await client.prompt("BASHBG please");
        await client.waitForIdle(120_000);

        // 3) list 能看到后台进程（status=background），取 bashId
        const bgEntry = await waitFor(
          async () => {
            const list = (await callWhenRegistered(client, "bash", "list", {})) as {
              processes: Array<{
                bashId: string;
                status: string;
                command: string;
                pid?: number;
                toolCallId?: string;
              }>;
            };
            return list.processes.find(
              (p) => p.status === "background" && p.command.includes("sleep 30"),
            );
          },
          30_000,
          "backgrounded sleep in bash.list",
        );
        expect(bgEntry.bashId).toMatch(/^bash-/);
        expect(typeof bgEntry.pid).toBe("number");
        bashChildPids.push(bgEntry.pid as number);
        bashId = bgEntry.bashId;
        const target = bgEntry as typeof bgEntry & { toolCallId: string };
        expect(target.toolCallId).toBeTypeOf("string");

        // 4) subscribe_output / unsubscribe_output / write_stdin 的回复形状
        //    （void 方法 → reply 只带 invokeId）
        const subReply = await callWhenRegistered(client, "bash", "subscribe_output", {
          toolCallId: target.toolCallId,
        });
        expect(Object.keys(subReply).filter((k) => k !== "invokeId")).toHaveLength(0);
        const unsubReply = await callWhenRegistered(client, "bash", "unsubscribe_output", {
          toolCallId: target.toolCallId,
        });
        expect(Object.keys(unsubReply).filter((k) => k !== "invokeId")).toHaveLength(0);
        const stdinReply = await callWhenRegistered(client, "bash", "write_stdin", {
          toolCallId: target.toolCallId,
          data: "echo hi\n",
        });
        expect(Object.keys(stdinReply).filter((k) => k !== "invokeId")).toHaveLength(0);

        // 5) kill → terminated 事件；remove → list 为空
        const killReply = await callWhenRegistered(client, "bash", "kill", {
          toolCallId: target.toolCallId,
        });
        expect(Object.keys(killReply).filter((k) => k !== "invokeId")).toHaveLength(0);
        await waitFor(() => terminatedEvents.length > 0, 15_000, "terminated event after kill");

        const removeReply = await callWhenRegistered(client, "bash", "remove", {
          toolCallId: target.toolCallId,
        });
        expect(Object.keys(removeReply).filter((k) => k !== "invokeId")).toHaveLength(0);
        const finalList = (await callWhenRegistered(client, "bash", "list", {})) as {
          processes: Array<{ bashId: string }>;
        };
        expect(finalList.processes.some((p) => p.bashId === bashId)).toBe(false);
      } finally {
        off();
      }
    }, 240_000);

    it("loop-scheduler：list/getStatus 形状与 fork-realnames 一致；create/toggle/remove 全链路", async () => {
      // fork-realnames 夹具形状：list → {isScheduler:boolean,loops:[]}；
      // getStatus → {loops:[],type:"status"}
      const list = await callWhenRegistered(client, "loop-scheduler", "list", {});
      expect(list).toMatchObject({ isScheduler: expect.any(Boolean) });
      expect(Array.isArray(list.loops)).toBe(true);
      expect(list.loops).toHaveLength(0);

      const status = await callWhenRegistered(client, "loop-scheduler", "getStatus", {});
      expect(status).toMatchObject({ type: "status" });
      expect(Array.isArray(status.loops)).toBe(true);

      // create 一个不会真正触发的远期 cron（次年 1 月 1 日 00:00）
      const created = await callWhenRegistered(client, "loop-scheduler", "create", {
        name: "live-test-loop",
        cron: "0 0 1 1 *",
        prompt: "should never fire in this test",
        deliverAs: "followUp",
      });
      expect(created.ok).toBe(true);
      const loopId = created.id as string;
      expect(loopId).toMatch(/^loop-/);

      const afterCreate = await callWhenRegistered(client, "loop-scheduler", "list", {});
      const loops = afterCreate.loops as Array<{
        id: string;
        name: string;
        cron: string;
        enabled: boolean;
        prompt: string;
        deliverAs: string;
      }>;
      const created0 = loops.find((l) => l.id === loopId);
      expect(created0).toMatchObject({
        name: "live-test-loop",
        cron: "0 0 1 1 *",
        enabled: true,
        deliverAs: "followUp",
      });

      const statusAfter = await callWhenRegistered(client, "loop-scheduler", "getStatus", {});
      const statusLoops = statusAfter.loops as Array<{
        id: string;
        isRunning: boolean;
        nextRun: number | null;
        runCount: number;
        lastError: string | null;
      }>;
      const statusEntry = statusLoops.find((l) => l.id === loopId)!;
      // PI_WARM_STANDBY=1：记录配置但不启动 cron（isRunning=false、无 nextRun）
      expect(statusEntry.isRunning).toBe(false);
      expect(statusEntry.nextRun).toBeNull();
      expect(statusEntry.runCount).toBe(0);
      expect(statusEntry.lastError).toBeNull();

      // toggle 停止 → getStatus.isRunning 仍 false（本来就是 false）；再 remove → 空
      const toggled = await callWhenRegistered(client, "loop-scheduler", "toggle", {
        id: loopId,
        enabled: false,
      });
      expect(toggled.ok).toBe(true);
      const removed = await callWhenRegistered(client, "loop-scheduler", "remove", { id: loopId });
      expect(removed.ok).toBe(true);
      const finalList = await callWhenRegistered(client, "loop-scheduler", "list", {});
      expect(finalList.loops).toHaveLength(0);
    }, 120_000);

    it("loop-scheduler：运行中的定时任务摘要经 context hook 注入模型请求（fork 里从未生效）", async () => {
      // 成为 scheduler：锁写在隔离的 agent dir 里，不碰真实会话的锁。
      const become = await callWhenRegistered(client, "loop-scheduler", "becomeScheduler", {});
      expect(become.ok).toBe(true);
      const created = await callWhenRegistered(client, "loop-scheduler", "create", {
        name: "ctx-inject-loop",
        cron: "0 0 1 1 *",
        prompt: "should never fire in this test",
        deliverAs: "followUp",
      });
      expect(created.ok).toBe(true);
      const loopId = created.id as string;
      const status = await callWhenRegistered(client, "loop-scheduler", "getStatus", {});
      const running = (status.loops as Array<{ id: string; isRunning: boolean }>).find(
        (l) => l.id === loopId,
      );
      expect(running?.isRunning).toBe(true);

      try {
        const callsBefore = mock.calls.length;
        await client.prompt("hello from the context injection test");
        await client.waitForIdle(120_000);
        const requests = mock.calls.slice(callsBefore);
        expect(requests.length).toBeGreaterThan(0);
        const injected = requests.some((request) =>
          (request.userTexts ?? []).some(
            (text) => text.includes("[Loop Scheduler") && text.includes("ctx-inject-loop"),
          ),
        );
        expect(injected).toBe(true);
      } finally {
        const removed = await callWhenRegistered(client, "loop-scheduler", "remove", {
          id: loopId,
        });
        expect(removed.ok).toBe(true);
      }

      // 没有运行中的任务 → 不再注入
      const callsAfterRemove = mock.calls.length;
      await client.prompt("hello again after the loop was removed");
      await client.waitForIdle(120_000);
      const laterRequests = mock.calls.slice(callsAfterRemove);
      expect(laterRequests.length).toBeGreaterThan(0);
      expect(
        laterRequests.some((request) =>
          (request.userTexts ?? []).some((text) => text.includes("[Loop Scheduler")),
        ),
      ).toBe(false);
    }, 240_000);

    it("todo-ext：真实 turn 调 todo 工具 add → todo channel push 形状与 fork 一致 + JSONL 落 todo 条目", async () => {
      const pushes: Array<Record<string, unknown>> = [];
      const off = client.channel("todo").onReceive((data: unknown) => {
        const d = data as { action?: string };
        if (d && typeof d.action === "string") pushes.push(d);
      });
      try {
        await client.prompt("TODOADD please");
        await client.waitForIdle(120_000);

        // onReceive 收到 add push：{action:"add", todos:[...], timestamp}
        const addPush = await waitFor(
          () => pushes.find((p) => p.action === "add"),
          30_000,
          "todo add push",
        );
        expect(addPush.action).toBe("add");
        expect(Array.isArray(addPush.todos)).toBe(true);
        expect(typeof addPush.timestamp).toBe("number");
        const todos = addPush.todos as Array<{
          id: number;
          text: string;
          done: boolean;
          priority?: string;
        }>;
        const added = todos.find((t) => t.text === "live todo item");
        expect(added).toMatchObject({ id: expect.any(Number), done: false, priority: "high" });
      } finally {
        off();
      }

      // appendEntry 落了 todo 条目（session JSONL）
      const jsonl = readFileSync(sessionPath, "utf8");
      const todoEntries = jsonl
        .split("\n")
        .filter((line) => line.includes('"customType":"todo"'))
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string;
              customType: string;
              data: { action: string; todos: Array<{ text: string }> };
            },
        );
      expect(todoEntries.length).toBeGreaterThan(0);
      expect(todoEntries.at(-1)!.type).toBe("custom");
      expect(todoEntries.at(-1)!.data.action).toBe("add");
      expect(todoEntries.at(-1)!.data.todos.some((t) => t.text === "live todo item")).toBe(true);
    }, 180_000);
  },
);
