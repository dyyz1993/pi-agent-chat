/**
 * @vitest-environment node
 *
 * MCP 服务端（spawn `node cli/mcp-server.mjs`，stdio 上的 MCP JSON-RPC）× 隔离真 app server × 假模型（零 token）：
 * initialize → tools/list（16 个）→ session_create → send（工具调用 + 最终回答）→ status / messages；
 * 外部 Agent 先 status 看到未决提问再 respond_ui；错 token → 明确错误；TOKEN_USERS 下别人的会话 → 403。
 *
 * server 经 test/helpers/integration-server.ts 起，agent 目录指向假模型（test/helpers/mock-model.ts）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TOOL_NAMES } from "../../../cli/lib/mcp-tools.mjs";
import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";
import {
  FINAL_TEXT,
  MOCK_MODEL,
  pointAgentDirAtMock,
  startMockModel,
  type MockModel,
} from "../../helpers/mock-model";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MCP_ENTRY = path.join(repoRoot, "cli", "mcp-server.mjs");
const ADMIN_TOKEN = "mcp-live-admin-token-c41d";
const ALICE_TOKEN = "mcp-live-alice-token";
const BOB_TOKEN = "mcp-live-bob-token";

interface RpcReply {
  id: number;
  result?: {
    tools?: unknown[];
    serverInfo?: { name: string; version: string };
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text: string }>;
  };
  error?: { code: number; message: string };
}

/** 经 stdio 和一个 MCP server 进程说 JSON-RPC */
class McpProcess {
  private proc: ChildProcess;
  private buffer = "";
  private seq = 0;
  private waiters = new Map<
    number,
    {
      resolve: (r: RpcReply) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  stderr = "";

  constructor(env: Record<string, string>, cwd: string) {
    this.proc = spawn(process.execPath, [MCP_ENTRY], {
      cwd,
      env: { ...process.env, PI_CHAT_RUN_TIMEOUT: "60000", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawned.push(this.proc);
    this.proc.stdout!.on("data", (chunk: Buffer) => this.feed(chunk.toString()));
    this.proc.stderr!.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
    this.proc.once("exit", () => {
      for (const waiter of this.waiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`mcp-server exited (stderr: ${this.stderr.slice(-400)})`));
      }
      this.waiters.clear();
    });
  }

  private feed(text: string) {
    this.buffer += text;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) {
        const msg = JSON.parse(line) as RpcReply;
        if (msg.id !== undefined) this.waiters.get(msg.id)?.resolve(msg);
      }
      index = this.buffer.indexOf("\n");
    }
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<RpcReply> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`no reply for ${method} within 90s (stderr: ${this.stderr.slice(-400)})`));
      }, 90_000);
      this.waiters.set(id, { resolve, reject, timer });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string): void {
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`);
  }

  async handshake(): Promise<{ name: string; version: string }> {
    const init = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "0" },
    });
    if (init.error) throw new Error(`initialize failed: ${init.error.message}`);
    this.notify("notifications/initialized");
    return init.result!.serverInfo!;
  }

  /** tools/call，返回 structuredContent；isError 时抛错（带文本） */
  async tool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const reply = await this.request("tools/call", { name, arguments: args });
    if (reply.error)
      throw new Error(`${name}: JSON-RPC error ${reply.error.code} ${reply.error.message}`);
    const result = reply.result!;
    if (result.isError) {
      throw new Error(`${name} failed: ${result.content?.[0]?.text ?? ""}`);
    }
    return result.structuredContent ?? {};
  }

  close(): void {
    this.proc.stdin?.end();
  }
}

const spawned: ChildProcess[] = [];
const rigs: Array<{ server: TestServerResult; mock: MockModel; projectDir: string }> = [];

async function startRig(authToken: string, env: Record<string, string> = {}) {
  const mock = await startMockModel();
  const server = await startTestServer({ authToken, env });
  pointAgentDirAtMock(server.agentDir, mock.baseUrl);
  const projectDir = path.join(server.tmpDir, "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(projectDir, "README.md"), "# mcp live\n");
  const rig = { server, mock, projectDir };
  rigs.push(rig);
  return rig;
}

function mcpFor(rig: { server: TestServerResult; projectDir: string }, token: string) {
  return new McpProcess(
    { PI_CHAT_URL: `ws://127.0.0.1:${rig.server.port}`, PI_CHAT_TOKEN: token },
    rig.projectDir,
  );
}

async function pollStatus(
  mcp: McpProcess,
  sessionId: string,
  predicate: (s: Record<string, unknown>) => boolean,
) {
  const deadline = Date.now() + 30_000;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    last = await mcp.tool("status", { sessionId });
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`status never satisfied; last: ${JSON.stringify(last).slice(0, 400)}`);
}

describe("MCP server against a real app server", () => {
  let rig: Awaited<ReturnType<typeof startRig>>;
  let mcp: McpProcess;
  let sessionId = "";

  beforeAll(async () => {
    rig = await startRig(ADMIN_TOKEN);
    mcp = mcpFor(rig, ADMIN_TOKEN);
  }, 60_000);

  afterAll(async () => {
    for (const proc of spawned) if (proc.exitCode === null) proc.kill("SIGKILL");
    for (const r of rigs.splice(0)) {
      await stopTestServer(r.server);
      await r.mock.close();
    }
  }, 60_000);

  it("initialize + tools/list: 16 tools with the spec names", async () => {
    const info = await mcp.handshake();
    expect(info.name).toBe("pi-agent-chat");
    expect(info.version).toMatch(/^\d+\.\d+\.\d+$/);
    const list = await mcp.request("tools/list");
    const names = (list.result!.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual([...TOOL_NAMES]);
    // stdout 只有协议帧：没有一行不是 JSON
    expect(mcp.stderr).toBe("");
  }, 30_000);

  it("session_create → send (tool call + final answer) → status → messages", async () => {
    const created = await mcp.tool("session_create", { projectPath: rig.projectDir });
    sessionId = String(created.sessionId);
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);

    const sent = await mcp.tool("send", { sessionId, content: "TOOLCALL please run the echo" });
    expect(sent).toMatchObject({
      sessionId,
      outcome: "done",
      answer: FINAL_TEXT,
      stopReason: "stop",
    });
    const calls = sent.toolCalls as Array<{ name: string; isError: boolean }>;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "bash", isError: false });

    const status = await mcp.tool("status", { sessionId });
    expect(status).toMatchObject({
      sessionId,
      status: "idle",
      isStreaming: false,
      model: MOCK_MODEL,
      pendingUIRequests: [],
    });

    const history = await mcp.tool("messages", { sessionId, limit: 20 });
    const texts = JSON.stringify(history.messages);
    expect(texts).toContain("TOOLCALL please run the echo");
    expect(texts).toContain(FINAL_TEXT);

    // 排队模式：立即返回，不阻塞
    const queued = await mcp.tool("send", {
      sessionId,
      content: "quick follow-up",
      waitForSettled: false,
    });
    expect(queued).toMatchObject({ sessionId, status: "queued" });
    await pollStatus(mcp, sessionId, (s) => s.isStreaming === false);
  }, 120_000);

  it("the external agent answers a pending question via status + respond_ui while send is blocked", async () => {
    const before = rig.mock.requests.length;
    const pending = mcp.tool("send", { sessionId, content: "ASKUSER which scope?" });
    const status = await pollStatus(
      mcp,
      sessionId,
      (s) => Array.isArray(s.pendingUIRequests) && s.pendingUIRequests.length > 0,
    );
    const request = (
      status.pendingUIRequests as Array<{ id: string; method: string; question: string[] }>
    )[0];
    expect(request.method).toBe("askUserQuestion");
    expect(request.question.join("\n")).toContain("Which scope?");

    const answered = await mcp.tool("respond_ui", {
      sessionId,
      requestId: request.id,
      response: { action: "responded", answers: { scope: { selected: ["A"] } } },
    });
    expect(answered).toMatchObject({ ok: true, requestId: request.id });

    const result = await pending;
    expect(result).toMatchObject({ outcome: "done", answer: FINAL_TEXT });
    expect(
      rig.mock.requests
        .slice(before)
        .flat()
        .some((t) => t.includes("User answered")),
    ).toBe(true);
  }, 120_000);

  it("a wrong token: tools/list still works, every call is an isError that names PI_CHAT_TOKEN", async () => {
    const wrong = mcpFor(rig, "definitely-not-a-token");
    await wrong.handshake();
    expect(((await wrong.request("tools/list")).result!.tools as unknown[]).length).toBe(16);
    await expect(wrong.tool("sessions_list", {})).rejects.toThrow(/PI_CHAT_TOKEN/);
    await expect(wrong.tool("status", { sessionId })).rejects.toThrow(/PI_CHAT_TOKEN/);
    expect(wrong.stderr).toBe("");
    wrong.close();
  }, 60_000);

  it("TOKEN_USERS: bob cannot send into alice's session (403 surfaces as isError), admin can", async () => {
    const multi = await startRig("mcp-live-multi-admin", {
      TOKEN_USERS: `${ALICE_TOKEN}=alice,${BOB_TOKEN}=bob`,
    });
    const alice = mcpFor(multi, ALICE_TOKEN);
    await alice.handshake();
    const created = await alice.tool("session_create", { projectPath: multi.projectDir });
    const aliceSession = String(created.sessionId);

    const bob = mcpFor(multi, BOB_TOKEN);
    await bob.handshake();
    const bobSend = await bob.request("tools/call", {
      name: "send",
      arguments: { sessionId: aliceSession, content: "intrude" },
    });
    expect(bobSend.result!.isError).toBe(true);
    expect(bobSend.result!.structuredContent).toMatchObject({ ok: false, code: 403 });
    expect(String(bobSend.result!.content?.[0]?.text)).toContain("belongs to another user");

    const admin = mcpFor(multi, "mcp-live-multi-admin");
    await admin.handshake();
    const adminStatus = await admin.tool("status", { sessionId: aliceSession });
    expect(adminStatus).toMatchObject({ sessionId: aliceSession });

    alice.close();
    bob.close();
    admin.close();
  }, 120_000);

  it("token strings never appear in the MCP server's stderr or in any tool result", async () => {
    const wrong = mcpFor(rig, "definitely-not-a-token");
    await wrong.handshake();
    const reply = await wrong.request("tools/call", { name: "status", arguments: { sessionId } });
    const text = JSON.stringify(reply);
    for (const token of [ADMIN_TOKEN, ALICE_TOKEN, BOB_TOKEN]) {
      expect(text).not.toContain(token);
      expect(mcp.stderr).not.toContain(token);
    }
    wrong.close();
  }, 60_000);
});
