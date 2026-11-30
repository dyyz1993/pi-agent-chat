/**
 * @vitest-environment node
 *
 * upstream 后端集成测试：真实上游 CLI（@earendil-works/pi-coding-agent
 * dist/cli.js）+ mock 模型服务 + 隔离 PI_CODING_AGENT_DIR，走
 * UpstreamRpcClient 验证裸聊天闭环。
 *
 * 上游包不可达时整文件跳过（AGENTS.md "CI vs 本地环境差异"规则）：
 * 正常安装（bun install 后 node_modules 有 dist/cli.js）即会执行；
 * 该测试完全离线（mock 模型走本地 127.0.0.1），不消耗 token。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AgentEvent } from "../../../src/shared/agent/protocol";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI);

interface MockModelServer {
  port: number;
  baseUrl: string;
  calls: Array<{ route?: string }>;
  close: () => Promise<void>;
}

const workDirs: string[] = [];

function makeWorkDir(label: string): string {
  const dir = path.join(tmpdir(), `pi-upstream-live-${label}-${Date.now()}-${workDirs.length}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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

/** app 的 session.create 等价物：v3 header 先落盘（fsync 由测试省略）。 */
function makeSessionFile(root: string, projectPath: string): string {
  const sessionPath = path.join(root, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: `it-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
}

function collectEvents(client: UpstreamRpcClient): {
  events: AgentEvent[];
  detach: () => void;
} {
  const events: AgentEvent[] = [];
  const detach = client.onEvent((event) => events.push(event));
  return { events, detach };
}

async function waitForEvent(
  events: AgentEvent[],
  predicate: (event: AgentEvent) => boolean,
  timeoutMs: number,
  label: string,
): Promise<AgentEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = events.find(predicate);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(
        `timeout waiting for ${label}; got types: ${events.map((e) => e.type).join(",")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const isType = (type: string) => (event: AgentEvent) => event.type === type;

describe.skipIf(!UPSTREAM_AVAILABLE)("upstream backend live（真实 CLI + mock 模型）", () => {
  let mock: MockModelServer;
  let root: string;
  let projectPath: string;
  let agentDir: string;
  let sessionPath: string;
  let client: UpstreamRpcClient;
  let mockModule: { startMockModelServer: () => Promise<MockModelServer> };

  beforeAll(async () => {
    mockModule = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/pi-contract/mock-model-server.mjs")).href
    )) as { startMockModelServer: () => Promise<MockModelServer> };
    mock = await mockModule.startMockModelServer({ slowChunkDelayMs: 15 });
    root = makeWorkDir("main");
    projectPath = path.join(root, "project");
    mkdirSync(projectPath, { recursive: true });
    agentDir = makeAgentDir(root, mock.baseUrl);
    sessionPath = makeSessionFile(root, projectPath);
    client = new UpstreamRpcClient({
      cliPath: UPSTREAM_CLI,
      cwd: projectPath,
      sessionPath,
      env: isolatedCliEnv(root, agentDir),
      readyTimeoutMs: 90_000,
    });
    await client.start();
  }, 120_000);

  afterAll(async () => {
    await client?.stop().catch(() => {});
    await mock?.close().catch(() => {});
    for (const dir of workDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("start → prompt → 收齐事件到 agent_end，事件序列与消息形状符合 fork 形状", async () => {
    const { events } = collectEvents(client);
    await client.prompt("hello");
    await waitForEvent(events, isType("agent_end"), 90_000, "agent_end");
    await waitForEvent(events, isType("agent_settled"), 30_000, "agent_settled");

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("agent_start");
    expect(types).toContain("turn_start");
    expect(types).toContain("message_start");
    expect(types).toContain("message_update");
    expect(types).toContain("message_end");
    expect(types).toContain("turn_end");
    expect(types.at(-1)).toBe("agent_settled");
    // 上游没有 fork 的 ready 事件；system 消息事件被丢弃
    expect(types).not.toContain("ready");
    const starts = events.filter(isType("message_start")) as Array<{
      message?: { role?: string };
    }>;
    expect(starts.every((e) => e.message?.role !== "system")).toBe(true);

    // message_update 是 fork 形状：cumulative message + 增量描述
    const update = events.find(isType("message_update")) as Extract<
      AgentEvent,
      { type: "message_update" }
    > & { message?: { role?: string; content?: Array<{ type: string; text?: string }> } };
    expect(update.message?.role).toBe("assistant");
    expect(Array.isArray(update.message?.content)).toBe(true);

    const end = events.filter(isType("message_end")).at(-1) as unknown as {
      message: { role: string; content: Array<{ type: string; text: string }>; stopReason: string };
    };
    expect(end.message.role).toBe("assistant");
    expect(end.message.stopReason).toBe("stop");
    expect(end.message.content.map((c) => c.text).join("")).toContain("Hello from mock model");

    // 裸聊天的 JSONL 路径：上游把消息写进 app 创建的会话文件
    const jsonl = readFileSync(sessionPath, "utf8").trim().split("\n");
    const writtenTypes = jsonl
      .map((line) => {
        try {
          return (JSON.parse(line) as { type?: string }).type ?? "";
        } catch {
          return "<malformed>";
        }
      })
      .filter((type) => type !== "");
    expect(writtenTypes[0]).toBe("session");
    expect(writtenTypes.filter((type) => type === "message").length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it("getState：fork 消费字段齐全，permissionMode 缺省", async () => {
    const state = (await client.getState()) as Record<string, unknown>;
    expect(state.isStreaming).toBe(false);
    expect(state.thinkingLevel).toBe("off");
    expect(typeof state.sessionId).toBe("string");
    expect("permissionMode" in state).toBe(false);
  }, 30_000);

  it("getTreeWithLeaf / getTree：平铺 entries + leafId 指向真实条目", async () => {
    const withLeaf = (await client.getTreeWithLeaf()) as {
      entries: Array<{ id: string; parentId: string | null }>;
      leafId: string | null;
    };
    expect(withLeaf.entries.length).toBeGreaterThanOrEqual(2);
    expect(withLeaf.leafId).toBeTruthy();
    expect(withLeaf.entries.some((e) => e.id === withLeaf.leafId)).toBe(true);
    const tree = (await client.getTree()) as { entries: unknown[] };
    expect(tree.entries.length).toBe(withLeaf.entries.length);
  }, 30_000);

  it("getFullMessages：entryId/树/customEntries 形状与 JSONL 写入一致", async () => {
    const full = (await client.getFullMessages()) as {
      messages: Array<{ entryId: string; role?: string }>;
      hasMore: boolean;
      totalCount: number;
      nextCursor: string | null;
      tree: { entries: unknown[]; leafId: string | null };
      customEntries: unknown[];
      compactionEntries: unknown[];
    };
    expect(full.messages.length).toBe(full.totalCount);
    expect(full.messages.some((m) => m.role === "user")).toBe(true);
    expect(full.messages.some((m) => m.role === "assistant")).toBe(true);
    expect(full.messages.every((m) => typeof m.entryId === "string" && m.entryId !== "")).toBe(
      true,
    );
    expect(full.messages.every((m) => m.role !== "system")).toBe(true);
    expect(full.tree.leafId).toBeTruthy();
    expect(full.hasMore).toBe(false);
    expect(full.nextCursor).toBeNull();
  }, 30_000);

  it("steer：流式中投递，run 结束后两轮消息都可见", async () => {
    const { events } = collectEvents(client);
    await client.prompt("SLOW:40");
    await waitForEvent(events, isType("message_update"), 60_000, "first message_update");
    await client.steer("STEER change of plan");
    await waitForEvent(events, isType("agent_settled"), 90_000, "agent_settled after steer");
    const full = (await client.getFullMessages()) as {
      messages: Array<{ role?: string; content?: unknown }>;
    };
    const userTexts = full.messages
      .filter((m) => m.role === "user")
      .map((m) => JSON.stringify(m.content ?? ""));
    expect(userTexts.some((text) => text.includes("STEER change of plan"))).toBe(true);
  }, 150_000);

  it("followUp：排队在 run 结束后执行", async () => {
    const { events } = collectEvents(client);
    await client.prompt("SLOW:30");
    await waitForEvent(events, isType("message_update"), 60_000, "message_update");
    await client.followUp("and then answer this follow-up");
    await waitForEvent(events, isType("agent_settled"), 90_000, "agent_settled after follow-up");
    const full = (await client.getFullMessages()) as {
      messages: Array<{ role?: string; content?: unknown }>;
    };
    const userTexts = full.messages
      .filter((m) => m.role === "user")
      .map((m) => JSON.stringify(m.content ?? ""));
    expect(userTexts.some((text) => text.includes("answer this follow-up"))).toBe(true);
  }, 150_000);

  it("abort：中断后收到 aborted 的 agent_end 与 agent_settled", async () => {
    const { events } = collectEvents(client);
    await client.prompt("SLOW:400");
    await waitForEvent(events, isType("message_update"), 60_000, "message_update before abort");
    await client.abort();
    const settled = (await waitForEvent(
      events,
      isType("agent_settled"),
      60_000,
      "agent_settled after abort",
    )) as { aborted?: boolean };
    expect(settled.aborted).toBe(true);
    const state = (await client.getState()) as { isStreaming?: boolean };
    expect(state.isStreaming).toBe(false);
  }, 120_000);

  it("CLI 路径缺失时 start 报清晰错误", async () => {
    const bad = new UpstreamRpcClient({
      cliPath: path.join(root, "no-such", "cli.js"),
      cwd: projectPath,
      env: isolatedCliEnv(root, agentDir),
      readyTimeoutMs: 5_000,
    });
    await expect(bad.start()).rejects.toThrow(/upstream pi CLI not found/);
  }, 30_000);

  it("项目目录缺失时 start 在 spawn 之前就按普通错误拒绝（bun 的 spawn ENOENT 抓不住）", async () => {
    const missingCwd = path.join(root, "gone-project");
    const bad = new UpstreamRpcClient({
      cliPath: UPSTREAM_CLI,
      cwd: missingCwd,
      env: isolatedCliEnv(root, agentDir),
      readyTimeoutMs: 5_000,
    });
    await expect(bad.start()).rejects.toThrow(/project directory does not exist/);
    // 没有进程被起出来
    expect(bad.getProcessSnapshot().pid).toBeUndefined();
  }, 30_000);

  it("rawSend：原始命令出口返回完整响应，未知命令返回 success:false 而不是抛错", async () => {
    const raw = (command: Record<string, unknown>) => client.rawSend(command as never);
    const ok = await raw({ type: "get_available_thinking_levels" });
    expect(ok.success).toBe(true);
    expect(Array.isArray((ok.data as { levels?: unknown[] } | undefined)?.levels)).toBe(true);
    const unknown = await raw({ type: "get_full_messages" });
    expect(unknown.success).toBe(false);
    expect(unknown.error).toMatch(/Unknown command/);
  }, 30_000);

  it("promptAndWait / waitForIdle / collectEvents：测试辅助在 agent_end 收尾", async () => {
    const events = await client.promptAndWait("hello via promptAndWait", undefined, 90_000);
    expect(events.some((e) => e.type === "agent_end")).toBe(true);
    await expect(client.waitForIdle(30_000)).resolves.toBeUndefined();
    expect(Array.isArray(await client.collectEvents(200))).toBe(true);
  }, 120_000);

  it("fork-only 方法显式抛错；channel 调用抛错；能力表是 upstream 且 channel 全关", async () => {
    // 未加载扩展的 spawn（无 extraArgs）：__host 不在场，缺口保持显式 not
    // implemented（消息带原因后缀，见 upstream-rpc-client 的 notImplemented 注释）
    await expect(client.getTierModels()).rejects.toThrow(/getTierModels.*not implemented/);
    await expect(client.getMcpServers()).rejects.toThrow(/not implemented/);
    await expect(client.channel("file-review").call("review.pending", {})).rejects.toThrow(
      /not available/,
    );
    await expect(client.getChannelCapabilities()).resolves.toMatchObject({ backend: "upstream" });
  }, 30_000);
});
