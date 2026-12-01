/**
 * 会话优先首页第 0 期：默认空间 + 建会话时选智能体（真实上游 CLI + 本地假模型，零 token）。
 *
 *  - `session.create` 不传 projectPath → 会话落在默认空间 `~/pi-space/<日期>`（目录由 app 建）；
 *  - `agent.start` 带 `agent: "reviewer"` → 会话文件里有 `agent_selected` 条目，
 *    `agent.getCurrentAgent` 报 reviewer，**模型第二轮请求的系统提示里就是该智能体的提示**
 *    （这是真的生效了，不是只记了个名字），激活工具收窄成智能体定义的 `tools`；
 *  - 重开（新进程 resume 同一会话）→ 从会话文件恢复，不重设也是 reviewer；
 *  - `agent.switchAgent`（界面 Agent 面板用的同一个 RPC）回默认 → 工具还原、下一轮提示不再出现；
 *    `agent.getLatestAgentChange` 跟着报最新的选择；
 *  - 定义不存在 → 明确报错。
 *
 * 默认空间的根目录经 config.json 的 defaultSpaceDir 指到临时目录，不碰真实的 ~/pi-space。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";
import { pointAgentDirAtMock, startMockModel, type MockModel } from "../../helpers/mock-model";

const RPC_TIMEOUT = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface RpcReply {
  result?: unknown;
  error?: { message: string };
}

class Client {
  private ws: WebSocket;
  private pending = new Map<
    string,
    { resolve: (r: RpcReply) => void; timer: ReturnType<typeof setTimeout> }
  >();
  events = new Map<string, Array<{ type: string }>>();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "response" && this.pending.has(frame.id)) {
        const p = this.pending.get(frame.id)!;
        clearTimeout(p.timer);
        this.pending.delete(frame.id);
        p.resolve(frame);
      } else if (frame.type === "event" && frame.eventType === "agent.event") {
        const list = this.events.get(frame.payload.sessionId) ?? [];
        list.push(frame.payload.event);
        this.events.set(frame.payload.sessionId, list);
      }
    });
  }
  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.ws.send(
      JSON.stringify({ type: "subscribe", id: randomUUID(), eventType: "agent.event", filter: {} }),
    );
  }
  call(method: string, params: Record<string, unknown>): Promise<RpcReply> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, RPC_TIMEOUT);
      this.pending.set(id, { resolve, timer });
      this.ws.send(JSON.stringify({ type: "request", id, method, params }));
    });
  }
  async result<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    const reply = await this.call(method, params);
    if (reply.error) throw new Error(`${method} failed: ${reply.error.message}`);
    return reply.result as T;
  }
  eventCount(sessionId: string, type: string): number {
    return (this.events.get(sessionId) ?? []).filter((e) => e.type === type).length;
  }
  close(): void {
    this.ws.close();
  }
}

async function until(pred: () => boolean, label: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(50);
  }
  throw new Error(`timeout: ${label}`);
}

/** 轮询直到 mock 模型收到的请求里出现这段文字（慢机上 settled 事件和请求落账有先后差）。 */
function promptSeenIn(texts: string[][]): boolean {
  return texts.some((request) => request.some((t) => t.includes(AGENT_PROMPT)));
}
async function untilPromptSeen(
  requests: () => string[][],
  label: string,
  ms = 90_000,
): Promise<void> {
  await until(() => promptSeenIn(requests()), label, ms);
}

const AGENT_PROMPT = "You are REVIEWER-AGENT-7f3a. Only review, never edit.";

interface CreatedSession {
  sessionId: string;
  sessionPath: string;
  projectPath: string;
}

describe("session-first P0 · default space + session agent (real CLI + mock model)", () => {
  // CI 全量跑时这个文件被拖到 30s+（冷起 CLI + 慢 runner），给足余量
  let server: TestServerResult;
  let mock: MockModel;
  let client: Client;
  const clients: Client[] = [];
  let spaceRoot: string;

  beforeAll(async () => {
    mock = await startMockModel();
    server = await startTestServer({ authToken: "t" });
    pointAgentDirAtMock(server.agentDir, mock.baseUrl);
    // 默认空间根目录指到临时目录；默认空间里放一个 README，让假模型的 pwd && ls 有东西可看
    spaceRoot = path.join(server.tmpDir, "default-space");
    mkdirSync(spaceRoot, { recursive: true });
    writeFileSync(path.join(spaceRoot, "README.md"), "# default space\n");
    // 全局智能体定义（<agentDir>/agents/*.md）：上游 CLI 与 _host 的 discoverAgents 都从这里读。
    // 带 tools 白名单（YAML 列表或逗号分隔都认）→ 选它之后激活工具应收窄成这两个
    mkdirSync(path.join(server.agentDir, "agents"), { recursive: true });
    writeFileSync(
      path.join(server.agentDir, "agents", "reviewer.md"),
      [
        "---",
        "name: reviewer",
        "description: Reviews code without editing",
        "tools: read, grep",
        "---",
        "",
        AGENT_PROMPT,
        "",
      ].join("\n"),
    );
    client = new Client(`ws://127.0.0.1:${server.port}/ws?token=t`);
    clients.push(client);
    await client.open();
    await client.result("project.setDefaultSpaceDir", { dir: spaceRoot });
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) c.close();
    await stopTestServer(server).catch(() => {});
    await mock.close();
  });

  function sessionPath(sessionId: string): string {
    const root = path.join(server.agentDir, "sessions");
    const relative = (readdirSync(root, { recursive: true, encoding: "utf-8" }) as string[]).find(
      (f) => f.endsWith(`${sessionId}.jsonl`),
    );
    if (!relative) throw new Error(`session file not found for ${sessionId}`);
    return path.join(root, relative);
  }
  const entriesOf = (sessionId: string): Array<Record<string, unknown>> =>
    readFileSync(sessionPath(sessionId), "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  // 上游 appendCustomEntry 的形状：{ type:"custom", customType, data:{ name, tools?, at } }
  const selectedEntries = (sessionId: string) =>
    entriesOf(sessionId).filter((e) => e.type === "custom" && e.customType === "agent_selected");
  const lastNameSelected = (sessionId: string) =>
    (selectedEntries(sessionId).at(-1)?.data as { name?: string } | undefined)?.name;
  const requestsSince = (from: number) => mock.requests.slice(from);

  const createDefaultSession = () => client.result<CreatedSession>("session.create", {});
  const startSession = (created: CreatedSession, extra: Record<string, unknown> = {}) =>
    client.result("agent.start", {
      sessionId: created.sessionId,
      projectPath: created.projectPath,
      sessionPath: created.sessionPath,
      ...extra,
    });
  const activeTools = (sessionId: string) =>
    client
      .result<{ toolNames: string[] }>("agent.getActiveTools", { sessionId })
      .then((r) => [...r.toolNames].sort());
  const currentAgent = (sessionId: string) =>
    client
      .result<{ agentName: string | null }>("agent.getCurrentAgent", { sessionId })
      .then((r) => r.agentName);
  const latestAgentChange = (sessionId: string) =>
    client.result<{
      agentName: string;
      agentConfig?: { tools?: string[] };
      timestamp: string;
    } | null>("agent.getLatestAgentChange", { sessionId });
  const promptSeenIn = (texts: string[][]) =>
    texts.some((request) => request.some((t) => t.includes(AGENT_PROMPT)));

  it("session.create without projectPath lands in the default space (date folder)", async () => {
    const created = await createDefaultSession();
    expect(created.projectPath.startsWith(spaceRoot + "/")).toBe(true);
    expect(created.projectPath).toMatch(/\d{4}-\d{2}-\d{2}$/);
    // 目录是 session.create 建出来的（当天第一次用），会话头里的 cwd 就是它；
    // JSONL 本身照旧在上游的 <agentDir>/sessions 下（entriesOf 就是从那里找到的）
    expect(existsSync(created.projectPath)).toBe(true);
    expect(created.sessionPath.startsWith(path.join(server.agentDir, "sessions"))).toBe(true);
    expect(entriesOf(created.sessionId)[0]).toMatchObject({
      type: "session",
      cwd: created.projectPath,
    });
  });

  it("agent.start with agent=<name> applies the agent (prompt + tools), records it, and it survives a reopen", async () => {
    const created = await createDefaultSession();
    const sid = created.sessionId;
    const fullToolSet = await (async () => {
      // 另起一个默认会话量一下"没收窄"的工具表，后面用它判断还原
      const probe = await createDefaultSession();
      await startSession(probe);
      const tools = await activeTools(probe.sessionId);
      await client.result("agent.stop", { sessionId: probe.sessionId });
      return tools;
    })();
    expect(fullToolSet).toContain("bash");

    await startSession(created, { agent: "reviewer" });
    // 激活工具收窄成智能体定义里的 tools（activeTools 已排序）
    expect(await activeTools(sid)).toEqual(["grep", "read"]);
    expect(await currentAgent(sid)).toBe("reviewer");
    expect(await latestAgentChange(sid)).toMatchObject({
      agentName: "reviewer",
      agentConfig: { tools: ["read", "grep"] },
    });

    // 真的生效：模型这轮请求的系统提示里就是该智能体的提示
    await client.result("agent.send", { sessionId: sid, content: "hello" });
    await until(() => client.eventCount(sid, "agent_settled") >= 1, "first run settled");
    await untilPromptSeen(() => requestsSince(0), "reviewer prompt reached the model");
    expect(selectedEntries(sid).length).toBeGreaterThanOrEqual(1);
    expect(lastNameSelected(sid)).toBe("reviewer");

    // 重开：停掉进程，再用同一个会话文件起来，不重设智能体
    await client.result("agent.stop", { sessionId: sid });
    await startSession(created, { forceNewProcess: true });
    expect(await currentAgent(sid)).toBe("reviewer");
    expect(await activeTools(sid)).toEqual(["grep", "read"]);
    const before = mock.requests.length;
    await client.result("agent.send", { sessionId: sid, content: "again" });
    await until(() => client.eventCount(sid, "agent_settled") >= 2, "second run settled");
    await untilPromptSeen(
      () => requestsSince(before),
      "reviewer prompt reached the model after reopen",
    );
  });

  it("agent.switchAgent back to the default agent restores tools and drops the prompt", async () => {
    const created = await createDefaultSession();
    const sid = created.sessionId;
    await startSession(created, { agent: "reviewer" });
    expect(await activeTools(sid)).toEqual(["grep", "read"]);

    // 界面 Agent 面板用的就是 agent.switchAgent
    const switched = await client.result<{ agentName: string; tools: string[] }>(
      "agent.switchAgent",
      { sessionId: sid, agentName: "build" },
    );
    expect(switched).toEqual({ agentName: "build", tools: [] });
    expect(await currentAgent(sid)).toBe("build");
    const restored = await activeTools(sid);
    expect(restored).toContain("bash");
    expect(restored).toContain("read");
    expect(await latestAgentChange(sid)).toMatchObject({ agentName: "build" });

    const before = mock.requests.length;
    await client.result("agent.send", { sessionId: sid, content: "plain" });
    await until(() => client.eventCount(sid, "agent_settled") >= 1, "run settled");
    // 回默认：给模型侧一点余量（这轮请求可能晚于 settled 落账），再断言提示没出现
    await sleep(1_000);
    expect(promptSeenIn(requestsSince(before))).toBe(false);
    expect(lastNameSelected(sid)).toBe("build");
  });

  it("an unknown agent name fails loudly", async () => {
    const created = await createDefaultSession();
    const reply = await client.call("agent.start", {
      sessionId: created.sessionId,
      projectPath: created.projectPath,
      sessionPath: created.sessionPath,
      agent: "no-such-agent",
    });
    expect(reply.error?.message ?? "").toMatch(/no-such-agent/);
    // 没选成 → 还是默认智能体，工具没被动过
    expect(await currentAgent(created.sessionId)).toBe("build");
    await client.result("agent.stop", { sessionId: created.sessionId }).catch(() => {});
  });
});
