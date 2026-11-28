/**
 * @vitest-environment node
 *
 * ext-b1 批次（6 个迁移扩展）真实 CLI 集成测试：
 * 真实上游 CLI + fd3 桥 + 全部 6 个扩展一起加载 + 本地假模型 + 本地假
 * Message Bridge 服务（不连任何外部网络）+ 隔离 PI_CODING_AGENT_DIR。
 *
 * 覆盖：
 *  - 6 个扩展一起加载时 CLI 正常启动，stderr 无扩展加载错误；
 *  - file-time-guard 注册的命令经 get_commands 可见；
 *  - auto-session-title：首轮 turn_end 后 setSessionName + auto_session_title
 *    自定义条目落盘（get_state.sessionName + JSONL 断言）；
 *  - ask-tools ask-user-question：工具 → 兼容层 UI hub → 桥 __ui → app 收到
 *    extension_ui_request(askUserQuestion) → respondUI → 工具拿到回答 →
 *    下一轮模型给最终答案（message-bridge 在场的竞争由假服务端的慢 pull 化解）；
 *  - ask-tools ask-notify：上游原生 ctx.ui.notify → app 收到
 *    extension_ui_request(notify)（stdout 子协议）；
 *  - message-bridge：本地假服务端收到 assistant 文本 push（agent_end 链路）
 *    和 askUserQuestion 转发载荷；
 *  - preview / output-guard：工具注册且可执行（假模型直接调用，断言
 *    tool_execution_end 的结果内容）；
 *  - 结束按 PID 清理、SIGKILL 兜底、断言无残留子进程。
 *
 * 上游包不可达时整文件跳过。完全离线，不消耗 token。
 */
import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const EXTENSION_DIR = path.join(repoRoot, "extensions");
const EXTENSION_ENTRIES = [
  "ask-tools",
  "auto-session-title",
  "file-time-guard",
  "message-bridge",
  "output-guard",
  "preview",
].map((name) => path.join(EXTENSION_DIR, name, "index.ts"));
const UPSTREAM_AVAILABLE =
  existsSync(UPSTREAM_CLI) && EXTENSION_ENTRIES.every((entry) => existsSync(entry));

// ── 本地假模型（OpenAI 兼容 SSE；按对话内容路由）───────────────────────

interface ModelServer {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

const ASK_TOOL_CALL = {
  title: "Deploy check",
  questions: [
    {
      id: "deploy",
      header: "Deploy",
      question: "Proceed with deploy?",
      options: [
        { label: "Yes", description: "ship it" },
        { label: "No", description: "not yet" },
      ],
    },
  ],
};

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

/** 启动假模型：ASKME/NOTIFYME/PREVIEWME/PDFME 标记各路由到一个工具调用；
 *  tool 结果之后给最终文本；默认给 "Hello from mock model."。 */
async function startMockModelServer(targets: {
  previewPath: string;
  pdfPath: string;
}): Promise<ModelServer> {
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
        const id = `chatcmpl-live-${Math.random().toString(36).slice(2, 8)}`;

        let toolCall: { name: string; arguments: Record<string, unknown> } | null = null;
        if (last?.role !== "tool") {
          if (userText.includes("ASKME"))
            toolCall = { name: "ask-user-question", arguments: ASK_TOOL_CALL };
          else if (userText.includes("NOTIFYME")) {
            toolCall = {
              name: "ask-notify",
              arguments: { message: "build finished", type: "info" },
            };
          } else if (userText.includes("PREVIEWME")) {
            toolCall = {
              name: "preview",
              arguments: { source: targets.previewPath, title: "live preview" },
            };
          } else if (userText.includes("PDFME")) {
            toolCall = { name: "pdf_read", arguments: { path: targets.pdfPath } };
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
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ── 本地假 Message Bridge 服务（记录 push；ask 的 pull 故意慢回答）──────

interface FakeBridge {
  url: string;
  pushes: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

/** ask 请求的 pull 延迟 30s 才回（测试的 respondUI 先落定；扩展侧的 pull 由
 *  MESSAGE_BRIDGE_TIMEOUT_MS 超时兜底），其余 pull 回空回答（不再注入）。 */
async function startFakeMessageBridge(): Promise<FakeBridge> {
  let nextId = 0;
  const pushes: Array<Record<string, unknown>> = [];
  const byId = new Map<string, Record<string, unknown>>();
  const server = createHttpServer((req, res) => {
    void (async () => {
      const url = req.url ?? "";
      if (req.method === "POST" && url.endsWith("/push")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {
          body = {};
        }
        pushes.push(body);
        const id = `bridge-${++nextId}`;
        byId.set(id, body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id, status: "ok" }));
        return;
      }
      if (req.method === "GET" && url.includes("/pull/")) {
        const pullId = url.slice(url.lastIndexOf("/") + 1);
        const question = byId.get(pullId);
        const isAsk =
          !!question &&
          typeof question.question === "object" &&
          question.question !== null &&
          (question.question as Record<string, unknown>).method === "askUserQuestion";
        // ask 的 pull 故意慢：本测试的 respondUI 先落定，扩展侧 pull 由
        // MESSAGE_BRIDGE_TIMEOUT_MS 超时兜底（不影响后续断言）
        await new Promise((resolve) => setTimeout(resolve, isAsk ? 30_000 : 0));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: pullId, answer: "" }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `no route: ${req.method} ${url}` } }));
    })().catch(() => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    pushes,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ── 夹具准备（与 upstream-bridge-live.test.ts 同构）────────────────────

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-ext-b1-live-${label}-`));
  workDirs.push(dir);
  return dir;
}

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
    id: `ext-b1-it-${Date.now()}`,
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

async function waitFor<T>(
  fn: () => T | undefined | null,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// ── 测试 ────────────────────────────────────────────────────────────────

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "ext-b1 六扩展 live（真实 CLI + 假模型 + 假 Message Bridge）",
  () => {
    let mock: ModelServer;
    let bridge: FakeBridge;
    let root: string;
    let projectPath: string;
    let agentDir: string;
    let sessionPath: string;
    let previewTarget: string;
    let pdfTarget: string;
    let client: UpstreamRpcClient;

    beforeAll(async () => {
      root = makeWorkDir("main");
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });
      previewTarget = path.join(projectPath, "shot.png");
      writeFileSync(previewTarget, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      pdfTarget = path.join(projectPath, "doc.pdf");
      writeFileSync(pdfTarget, "%PDF-1.4 fake content for pdf_read");
      mock = await startMockModelServer({ previewPath: previewTarget, pdfPath: pdfTarget });
      bridge = await startFakeMessageBridge();
      agentDir = makeAgentDir(root, mock.baseUrl);
      sessionPath = makeSessionFile(root, projectPath);
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        env: isolatedCliEnv(root, agentDir, {
          MESSAGE_BRIDGE_URL: bridge.url,
          // ask 转发的 pull 1.5s 超时：测试的 respondUI 稳赢竞争，扩展侧不留长挂起
          MESSAGE_BRIDGE_TIMEOUT_MS: "1500",
        }),
        extraArgs: ["-ne", ...EXTENSION_ENTRIES.flatMap((entry) => ["-e", entry])],
        readyTimeoutMs: 120_000,
      });
      await client.start();
      trackClient(client);
    }, 180_000);

    afterAll(async () => {
      await stopClientHard(client);
      await mock?.close().catch(() => {});
      await bridge?.close().catch(() => {});
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it("6 个扩展一起加载：CLI 正常就绪，stderr 无扩展加载错误", async () => {
      const state = (await client.getState()) as Record<string, unknown>;
      expect(state.isStreaming).toBe(false);
      const stderr = client.getStderr();
      expect(stderr).not.toMatch(/Failed to load extension/i);
      expect(stderr).not.toMatch(/Extension does not export a valid factory/i);
      // 兼容层只允许告警 fork-only 事件（本批没有扩展注册它们）；其余桥错误也不该有
      expect(stderr).not.toMatch(/pi-agent-chat-compat.*unavailable/i);
    }, 60_000);

    it("file-time-guard：注册的 file-time-status 命令经 get_commands 可见", async () => {
      const commands = (await client.getCommands()) as Array<{
        name: string;
        source?: string;
        description?: string;
      }>;
      const command = commands.find((c) => c.name === "file-time-status");
      expect(command).toBeDefined();
      expect(command?.source).toBe("extension");
      expect(command?.description).toContain("文件时间戳检查状态");
    }, 60_000);

    it("auto-session-title：首轮对话结束产生标题（get_state.sessionName + JSONL 条目）", async () => {
      const events: Array<Record<string, unknown>> = [];
      const off = client.onEvent((event) => events.push(event as Record<string, unknown>));
      try {
        await client.prompt("please summarize this repository");
        await client.waitForIdle(120_000);
        const state = (await client.getState()) as { sessionName?: string };
        // 假模型首答即标题（首行、≤100 字符）
        expect(state.sessionName).toBe("Hello from mock model.");
        // appendEntry 落盘：会话 JSONL 里有 auto_session_title 自定义条目
        const jsonl = readFileSync(sessionPath, "utf-8");
        const titleEntries = jsonl
          .split("\n")
          .filter((line) => line.includes('"auto_session_title"'))
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(titleEntries.length).toBeGreaterThanOrEqual(1);
        const firstAgentEnd = events.find((event) => event.type === "agent_end");
        expect(firstAgentEnd).toBeDefined();
      } finally {
        off();
      }
    }, 150_000);

    it("ask-tools ask 链路：桥上 UI 请求 → respondUI → 工具拿到回答 → 最终答案", async () => {
      const uiEvents: Array<Record<string, unknown>> = [];
      const offEvent = client.onEvent((event) => {
        const raw = event as { type?: string };
        if (raw.type === "extension_ui_request" || raw.type === "extension_ui_resolved") {
          uiEvents.push(event as unknown as Record<string, unknown>);
        }
      });
      try {
        await client.prompt("ASKME: should we deploy");
        const request = (await waitFor(
          () =>
            uiEvents.find(
              (event) =>
                event.type === "extension_ui_request" && event.method === "askUserQuestion",
            ) as { id?: string; title?: string; questions?: unknown[] } | undefined,
          30_000,
          "askUserQuestion extension_ui_request",
        )) as { id: string; title?: string; questions?: Array<Record<string, unknown>> };
        expect(request.title).toBe("Deploy check");
        expect(request.questions?.[0]).toMatchObject({ id: "deploy", header: "Deploy" });

        // 前端 respondUI（app 侧 agent.respondUI 入口；桥来源按 id 记账）
        client.respondUI(request.id, {
          action: "responded",
          answers: { deploy: { selected: ["Yes"] } },
        });

        // 工具拿到回答 → 下一轮模型给最终答案
        await client.waitForIdle(120_000);
        const lastText = await client.getLastAssistantText();
        expect(lastText).toBe("The tool ran. Final answer.");

        // 扩展侧落定后 push resolved（桥来源；app 不重复发）
        const resolved = await waitFor(
          () =>
            uiEvents.find(
              (event) =>
                event.type === "extension_ui_resolved" &&
                event.id === request.id &&
                event.reason === "responded",
            ),
          15_000,
          "extension_ui_resolved",
        );
        expect(resolved).toBeDefined();
        expect(
          uiEvents.filter(
            (event) => event.type === "extension_ui_resolved" && event.id === request.id,
          ),
        ).toHaveLength(1);
      } finally {
        offEvent();
      }
    }, 180_000);

    it("ask-tools notify：上游原生 ctx.ui.notify → app 收到 extension_ui_request(notify)", async () => {
      const uiEvents: Array<Record<string, unknown>> = [];
      const offEvent = client.onEvent((event) => {
        if ((event as { type?: string }).type === "extension_ui_request") {
          uiEvents.push(event as unknown as Record<string, unknown>);
        }
      });
      try {
        await client.prompt("NOTIFYME: tell me when done");
        const notify = await waitFor(
          () =>
            uiEvents.find((event) => event.method === "notify") as
              | { id?: string; message?: string; notifyType?: string }
              | undefined,
          30_000,
          "notify extension_ui_request",
        );
        expect(notify.message).toBe("build finished");
        expect(notify.notifyType).toBe("info");
        await client.waitForIdle(120_000);
        // notify 是 fire-and-forget：无需回答，会话正常落定
        expect(((await client.getState()) as { isStreaming?: boolean }).isStreaming).toBe(false);
      } finally {
        offEvent();
      }
    }, 180_000);

    it("message-bridge：本地假服务端收到 assistant 文本 push 与 askUserQuestion 转发", async () => {
      const pushes = bridge.pushes;
      // agent_end 链路：assistant 文本被推到 Message Bridge
      const textPush = await waitFor(
        () =>
          pushes.find(
            (push) =>
              typeof push.question === "string" &&
              (push.question as string).includes("Hello from mock model."),
          ),
        20_000,
        "assistant text push",
      );
      expect(textPush).toBeDefined();
      // askUserQuestion 转发：完整 Ask v2 载荷（含 questions / request_id）
      const askPush = pushes.find((push) => {
        const question = push.question;
        return (
          question &&
          typeof question === "object" &&
          (question as Record<string, unknown>).method === "askUserQuestion"
        );
      }) as { question?: Record<string, unknown>; request_id?: string } | undefined;
      expect(askPush).toBeDefined();
      expect(askPush!.question).toMatchObject({
        type: "extension_ui_request",
        method: "askUserQuestion",
        title: "Deploy check",
      });
      expect(typeof askPush!.request_id).toBe("string");
    }, 60_000);

    it("preview：工具已注册且可执行（tool_execution_end 结果可见）", async () => {
      const toolEvents: Array<Record<string, unknown>> = [];
      const offEvent = client.onEvent((event) => {
        if ((event as { type?: string }).type === "tool_execution_end") {
          toolEvents.push(event as unknown as Record<string, unknown>);
        }
      });
      try {
        await client.prompt("PREVIEWME: show me the screenshot");
        await client.waitForIdle(120_000);
        const previewEnd = (await waitFor(
          () => toolEvents.find((event) => event.toolName === "preview"),
          15_000,
          "preview tool_execution_end",
        )) as {
          result?: {
            content?: Array<{ type: string; text?: string }>;
            details?: Record<string, unknown>;
          };
        };
        expect(previewEnd).toBeDefined();
        const text = previewEnd.result?.content?.find((block) => block.type === "text")?.text ?? "";
        expect(text).toContain(previewTarget);
        expect(previewEnd.result?.details).toMatchObject({ resourceType: "image", status: "ok" });
      } finally {
        offEvent();
      }
    }, 180_000);

    it("output-guard：pdf_read 工具已注册（pdf-parse 缺失时的降级文案可观察）", async () => {
      const toolEvents: Array<Record<string, unknown>> = [];
      const offEvent = client.onEvent((event) => {
        if ((event as { type?: string }).type === "tool_execution_end") {
          toolEvents.push(event as unknown as Record<string, unknown>);
        }
      });
      try {
        await client.prompt("PDFME: read the pdf");
        await client.waitForIdle(120_000);
        const pdfEnd = (await waitFor(
          () => toolEvents.find((event) => event.toolName === "pdf_read"),
          15_000,
          "pdf_read tool_execution_end",
        )) as { isError?: boolean; result?: { content?: Array<{ type: string; text?: string }> } };
        expect(pdfEnd).toBeDefined();
        const text = pdfEnd.result?.content?.find((block) => block.type === "text")?.text ?? "";
        // 工具已执行到"pdf-parse 未安装"降级分支（未注册的工具到不了这里）
        expect(text).toContain("pdf-parse is not installed");
        expect(pdfEnd.isError).toBe(true);
      } finally {
        offEvent();
      }
    }, 180_000);
  },
);

describe("ext-b1 live 进程清理", () => {
  it("CLI 子进程已退出且无残留（按 PID 核对；上一 describe 的 afterAll 已 stop + SIGKILL 兜底）", async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const leftover: number[] = [];
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 0);
        leftover.push(pid);
      } catch {
        // 进程已退出
      }
    }
    expect(leftover).toEqual([]);
  }, 15_000);
});
