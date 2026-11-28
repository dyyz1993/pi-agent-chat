/**
 * @vitest-environment node
 *
 * _multi-compaction 扩展 live 集成测试（真实上游 CLI + fd3 桥无关——本扩展没有
 * channel，只挂事件钩子；本地假模型 + 隔离 PI_CODING_AGENT_DIR + 临时项目目录）。
 *
 * 覆盖（fork harness 里需要真实核心的用例的等价 live 验证）：
 *  1. tool-result-budget：项目 `.pi/compaction.json` 调低阈值 → 模型调 read
 *     读一个 8KB 文件 → 下一次模型请求里工具结果被替换成 "[persisted-output:"
 *     预览（原文内容标记消失）；
 *  2. 上游自动 threshold 压缩（pi 生成）+ post-compact recovery：大文本 prompt
 *     把估算上下文顶过阈值 → JSONL 落 compaction 条目 → 压缩后下一轮请求里
 *     被读过的文件以 "[File context restored:" 用户消息回注（session_compact
 *     钩子 + sendMessage nextTurn）；
 *  3. sessionMemory 拦截：项目里放 `.pi/memory/notes.md` → 再次触发压缩 →
 *     compaction 条目 fromHook=true 且摘要含 memory 内容，JSONL 落
 *     compaction_session_memory 条目。
 *
 * HOME / PI_CODING_AGENT_DIR 全部指向临时目录，不碰真实 ~/.pi。
 * 上游包或扩展不可达时整文件跳过。完全离线，不消耗 token。
 */
import { execSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const EXTENSION_ENTRY = path.join(repoRoot, "extensions", "_multi-compaction", "index.ts");
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI) && existsSync(EXTENSION_ENTRY);

// ── 本地假模型（OpenAI 兼容 SSE；标记 → read 工具调用）──────────────────

/** 单条记录的消息（文本截断；messages 总量按每次请求末 64 条封顶，结构有界）。 */
interface RecordedMessage {
  role: string;
  text: string;
}
interface ModelCall {
  index: number;
  messages: RecordedMessage[];
}

function messageText(content: unknown): string {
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
  return "";
}

function recordMessages(messages: Array<{ role: string; content: unknown }>): RecordedMessage[] {
  return messages
    .slice(-64)
    .map((m) => ({ role: m.role, text: messageText(m.content).slice(0, 2000) }));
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

async function startMockModelServer(): Promise<{
  baseUrl: string;
  calls: ModelCall[];
  close: () => Promise<void>;
}> {
  const calls: ModelCall[] = [];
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
        const lastUserText = (() => {
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "user") return messageText(messages[i].content);
          }
          return "";
        })();
        // 模型实际看到的消息（末 64 条、每条文本截 2000 字符）：有界记录，
        // 用来断言扩展的 context 裁剪 / 压缩注入真的到达了 provider。
        calls.push({ index: calls.length, messages: recordMessages(messages) });
        const model = typeof body.model === "string" ? body.model : "mock-1";
        const id = `chatcmpl-b5c-${Math.random().toString(36).slice(2, 8)}`;

        let toolCall: { name: string; arguments: Record<string, unknown> } | null = null;
        if (last?.role !== "tool") {
          const readTarget = readTargets.get(lastUserText.slice(0, 64));
          if (readTarget) {
            toolCall = { name: "read", arguments: { path: readTarget } };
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
            last?.role === "tool" ? "The file was read. Final answer." : "Hello from mock model.";
          write(textChunk(id, model, { content: text }, null));
          write(textChunk(id, model, {}, "stop"));
        }
        // 上游的 threshold 自动压缩按"最后一次 assistant usage.totalTokens"判定
        // （_checkCompaction Case 3），假模型必须按请求体实际大小报 usage，
        // 压缩阈值才会真实触发（500KB prompt → ~126K token）。
        const totalChars = messages.reduce((sum, m) => sum + messageText(m.content).length, 0);
        const promptTokens = Math.min(Math.ceil(totalChars / 4), 400_000);
        write({
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          usage: { prompt_tokens: promptTokens, completion_tokens: 4, total_tokens: promptTokens + 4 },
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

/** prompt 前 64 字符 → read 工具目标路径（假模型的路由表）。 */
const readTargets = new Map<string, string>();

// ── 基础设施 ────────────────────────────────────────────────────────────

const workDirs: string[] = [];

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
    id: `ext-b5c-it-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
}

async function waitFor<T>(
  fn: () => T | undefined | null | false,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

interface JsonlEntry {
  type: string;
  customType?: string;
  content?: string;
  data?: { count?: number; memoryFiles?: number; filesRestored?: number; strategy?: string };
  summary?: string;
  fromHook?: boolean;
  details?: { readFiles?: string[]; modifiedFiles?: string[] };
  firstKeptEntryId?: string;
  tokensBefore?: number;
}

function readJsonlEntries(sessionPath: string): JsonlEntry[] {
  const lines = readFileSync(sessionPath, "utf8").split("\n").filter((l) => l.trim().length > 0);
  const entries: JsonlEntry[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as JsonlEntry);
    } catch {
      // 忽略无法解析的行（假模型流量不会写进这里；防御性跳过）
    }
  }
  return entries;
}

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "ext-b5c _multi-compaction live（真实 CLI + 假模型 + 隔离 agent dir）",
  () => {
    let mock: { baseUrl: string; calls: ModelCall[]; close: () => Promise<void> };
    let root: string;
    let projectPath: string;
    let bigFile: string;
    let markedFile: string;
    let sessionPath: string;
    let client: UpstreamRpcClient;

    beforeAll(async () => {
      mock = await startMockModelServer();
      root = mkdtempSync(path.join(tmpdir(), "pi-ext-b5c-live-"));
      workDirs.push(root);
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });
      execSync("git init -q", { cwd: projectPath });
      execSync('git config user.email "test@example.com" && git config user.name "test"', {
        cwd: projectPath,
      });

      // 8KB 的 read 目标（低于默认预算 → 项目 compaction.json 调低阈值后触发持久化）
      bigFile = path.join(projectPath, "sample-output.txt");
      writeFileSync(bigFile, `${"sample output line\n".repeat(400)}`, "utf-8"); // ~8KB
      // 内容尾部唯一标记：预览只保留前 2000 字符，标记应从模型视野消失
      writeFileSync(bigFile, `${readFileSync(bigFile, "utf8")}BIGFILEMARKER-TAIL-9f3a\n`, "utf-8");

      // 压缩后恢复验证的被读文件
      markedFile = path.join(projectPath, "recovery-target.txt");
      writeFileSync(markedFile, "RECOVERYMARKER small readable file", "utf-8");

      // 项目级 compaction 配置（fork 同名行为：扩展读 <cwd>/.pi/compaction.json）
      mkdirSync(path.join(projectPath, ".pi"), { recursive: true });
      writeFileSync(
        path.join(projectPath, ".pi", "compaction.json"),
        JSON.stringify({
          toolResultBudget: { enabled: true, maxResultChars: 5000, previewChars: 2000 },
        }),
        "utf-8",
      );

      // 假模型路由表
      readTargets.set("READBIG please", bigFile);
      readTargets.set("READFILE please", markedFile);

      const agentDir = makeAgentDir(root, mock.baseUrl);
      sessionPath = makeSessionFile(root, projectPath);
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        env: {
          PI_CODING_AGENT_DIR: agentDir,
          HOME: root,
        },
        extraArgs: ["-ne", "-e", EXTENSION_ENTRY],
        readyTimeoutMs: 120_000,
      });
      await client.start();
    }, 300_000);

    afterAll(async () => {
      await client?.stop().catch(() => {});
      const pid = client?.getProcessSnapshot().pid;
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // 已退出
        }
      }
      await mock?.close().catch(() => {});
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    it("tool-result-budget：read 8KB 文件后下一次请求被替换成 [persisted-output: 预览", async () => {
      const callsBefore = mock.calls.length;
      await client.prompt("READBIG please");
      await client.waitForIdle(120_000);
      // 工具结果落进会话后，下一次 LLM 请求应看到预算替换
      await client.prompt("summarize what you read");
      await client.waitForIdle(120_000);

      const requests = mock.calls.slice(callsBefore);
      expect(requests.length).toBeGreaterThan(1);

      // 工具执行后的第一个请求（tool 角色消息在场）：budget 持久化生效，
      // 预览替换原文（尾部标记不出现）
      const toolRequest = requests.find((r) => r.messages.some((m) => m.role === "tool"));
      expect(toolRequest).toBeDefined();
      const toolMsg = toolRequest!.messages.find((m) => m.role === "tool")!;
      expect(toolMsg.text).toContain("[persisted-output:");
      expect(toolMsg.text.includes("BIGFILEMARKER-TAIL-9f3a")).toBe(false);

      // 再下一轮请求（budget 10min 门已关，fork 原装语义：原文回来但 lineFold
      // 把 400 行重复折叠成一行 + 折叠标记）——顺带钉住 lineFold 的 live 行为
      const laterToolMsgs = requests
        .slice(requests.indexOf(toolRequest) + 1)
        .flatMap((r) => r.messages.filter((m) => m.role === "tool"));
      expect(laterToolMsgs.length).toBeGreaterThan(0);
      expect(laterToolMsgs[0].text).toContain("[... 399 identical lines folded]");
    }, 240_000);

    it("自动 threshold 压缩：JSONL 落 compaction 条目 → 恢复消息回注", async () => {
      // 先读一个小文件（压缩条目的 details.readFiles 应包含它）
      await client.prompt("READFILE please");
      await client.waitForIdle(120_000);

      // ~500KB 文本 ≈ 126K 估算 token > contextWindow 128000 - reserveTokens 16384。
      // 上游对非 virtual 模型的 threshold 检查在"下一次 assistant 响应前"
      // （prepareNextTurnWithContext）触发，所以本轮先超限、下一轮触发压缩。
      const bigText = `FILLER-${"lorem ipsum dolor sit amet ".repeat(18_000)}`;
      await client.prompt(`${bigText}\nplease acknowledge briefly`);
      await client.waitForIdle(180_000);

      // 下一轮 prompt：prepareNextTurn 时超过阈值 → 自动压缩先跑
      await client.prompt("hello after compaction");
      await client.waitForIdle(180_000);

      // compaction 条目落盘（pi 生成）
      const compactionEntry = await waitFor(() => {
        const entries = readJsonlEntries(sessionPath);
        return entries.find((e) => e.type === "compaction") ?? undefined;
      }, 120_000, "compaction entry in session JSONL");
      expect(compactionEntry!.summary).toBeTruthy();
      expect(typeof compactionEntry!.firstKeptEntryId).toBe("string");
      expect(typeof compactionEntry!.tokensBefore).toBe("number");
      // pi 生成（非扩展拦截）→ fromHook 非 true；details 带 readFiles
      expect(compactionEntry!.fromHook).not.toBe(true);
      expect(compactionEntry!.details?.readFiles?.includes(markedFile)).toBe(true);

      // post-compact recovery 的 nextTurn 消息在再下一轮请求里注入模型
      const callsBeforeRecovery = mock.calls.length;
      await client.prompt("one more after recovery");
      await client.waitForIdle(120_000);
      const recoveryRequests = mock.calls.slice(callsBeforeRecovery);
      expect(recoveryRequests.length).toBeGreaterThan(0);
      const recovered = recoveryRequests.some((request) =>
        request.messages.some((m) => m.role === "user" && m.text.includes("[File context restored:")),
      );
      expect(recovered).toBe(true);
      // JSONL 落两类 compaction_recovery 条目：appendEntry 的 custom 条目（带
      // filesRestored 元数据）+ sendMessage nextTurn 的 custom_message 条目（注入
      // 模型的恢复内容，fork 同名同形状）
      const entries = readJsonlEntries(sessionPath);
      const recoveryCustom = entries.filter(
        (e) => e.type === "custom" && e.customType === "compaction_recovery",
      );
      expect(recoveryCustom.length).toBeGreaterThan(0);
      expect(recoveryCustom.at(-1)!.data?.filesRestored).toBeGreaterThan(0);
      const recoveryMessages = entries.filter(
        (e) => e.type === "custom_message" && e.customType === "compaction_recovery",
      );
      expect(recoveryMessages.length).toBeGreaterThan(0);
      expect((recoveryMessages.at(-1) as { content?: string }).content).toContain("[File context restored:");
    }, 360_000);

    it("sessionMemory 拦截：放 memory 文件后压缩由扩展接管（fromHook=true）", async () => {
      // 项目里放 memory 文件（sessionMemory 默认读 <cwd>/.pi/memory/*.md）
      const memoryDir = path.join(projectPath, ".pi", "memory");
      mkdirSync(memoryDir, { recursive: true });
      writeFileSync(
        join(memoryDir, "notes.md"),
        "# MEMORYNOTES-PROJECT\nKey decisions and context for the session go here.",
        "utf-8",
      );

      // 再堆一轮大文本超限，下一轮 prompt 触发压缩 → session_before_compact
      // 里的 sessionMemory 处理器用 memory 文件替代 LLM 摘要
      const bigText = `MEMFILLER-${"padding text for compaction pressure ".repeat(18_000)}`;
      await client.prompt(`${bigText}\nplease acknowledge briefly`);
      await client.waitForIdle(180_000);
      await client.prompt("trigger the second compaction now");
      await client.waitForIdle(180_000);

      // 扩展提供的 compaction：fromHook=true，摘要含 memory 内容
      const memCompaction = await waitFor(() => {
        const entries = readJsonlEntries(sessionPath);
        return entries.find((e) => e.type === "compaction" && e.fromHook === true) ?? undefined;
      }, 120_000, "extension-provided compaction entry");
      expect(memCompaction!.summary).toContain("notes.md");
      expect(memCompaction!.summary).toContain("MEMORYNOTES-PROJECT");

      const entries = readJsonlEntries(sessionPath);
      const memoryEntries = entries.filter(
        (e) => e.type === "custom" && e.customType === "compaction_session_memory",
      );
      expect(memoryEntries.length).toBeGreaterThan(0);
      expect(memoryEntries.at(-1)!.data?.memoryFiles).toBe(1);
    }, 360_000);
  },
);
