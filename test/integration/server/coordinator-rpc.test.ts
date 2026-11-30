/**
 * @vitest-environment node
 *
 * coordinator WS RPC × 隔离真 server × 假模型（零 token）：无头创建委派 → `coordinator.session_created`
 * 事件到达 → 子会话出现在列表 → 查状态 / 发消息；TOKEN_USERS 下不能借别人的会话发委派（403）。
 *
 * server 经 test/helpers/integration-server.ts 起（四个落盘目录全在一次性目录里），agent 目录指向假模型。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";
import { pointAgentDirAtMock, startMockModel, type MockModel } from "../../helpers/mock-model";
import { waitForCondition } from "../../helpers/extensions/wait-for-condition";

const ADMIN_TOKEN = "coord-rpc-admin-token-5be1";
const RPC_TIMEOUT = 60_000;

interface RpcResponse {
  id: string;
  type: "response";
  result?: unknown;
  error?: { code: number; message: string };
}

interface EventFrame {
  type: "event";
  eventType: string;
  payload: unknown;
  metadata: unknown;
}

/** 裸 WS RPC 客户端（和前端 / CLI 同一套帧） */
class Client {
  private ws: WebSocket;
  private pending = new Map<
    string,
    {
      resolve: (r: RpcResponse) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  events: Array<{ eventType: string; payload: unknown; metadata: unknown }> = [];

  constructor(private url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data: Buffer) => {
      const msg = JSON.parse(data.toString()) as RpcResponse & Partial<EventFrame>;
      if (msg.type === "response" && msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        entry.resolve(msg);
      } else if (msg.type === "event" && msg.eventType) {
        this.events.push({
          eventType: msg.eventType,
          payload: msg.payload,
          metadata: msg.metadata,
        });
      }
    });
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", (e) => reject(e));
    });
  }

  call(method: string, params: Record<string, unknown>): Promise<RpcResponse> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, RPC_TIMEOUT);
      this.pending.set(id, { resolve, reject, timer });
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

  subscribe(eventType: string): void {
    this.ws.send(JSON.stringify({ type: "subscribe", id: randomUUID(), eventType, filter: {} }));
  }

  close(): void {
    this.ws.close();
  }
}

interface ServerRig {
  server: TestServerResult;
  mock: MockModel;
  projectDir: string;
}

async function startRig(authToken: string, env: Record<string, string> = {}): Promise<ServerRig> {
  const mock = await startMockModel();
  const server = await startTestServer({ authToken, env });
  pointAgentDirAtMock(server.agentDir, mock.baseUrl);
  const projectDir = path.join(server.tmpDir, "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(projectDir, "README.md"), "# coordinator rpc\n");
  return { server, mock, projectDir };
}

async function stopRig(rig: ServerRig | null): Promise<void> {
  if (!rig) return;
  await stopTestServer(rig.server);
  await rig.mock.close();
}

const rigs: ServerRig[] = [];
const clients: Client[] = [];

async function openClient(rig: ServerRig, token: string): Promise<Client> {
  const client = new Client(`ws://127.0.0.1:${rig.server.port}/ws?token=${token}`);
  clients.push(client);
  await client.open();
  return client;
}

/** 建会话 + 启动 agent + 等 coordinator channel 通告（hello 是异步到的） */
async function startSession(
  client: Client,
  rig: ServerRig,
): Promise<{ sessionId: string; sessionPath: string }> {
  const created = await client.result<{ sessionId: string; sessionPath: string }>(
    "session.create",
    { projectPath: rig.projectDir },
  );
  await client.result("agent.start", {
    sessionId: created.sessionId,
    projectPath: rig.projectDir,
    sessionPath: created.sessionPath,
  });
  await waitForCondition(
    async () => {
      const caps = await client.result<{ channels?: Record<string, { available?: boolean }> }>(
        "agent.getChannelCapabilities",
        {
          sessionId: created.sessionId,
        },
      );
      return caps.channels?.coordinator?.available === true;
    },
    60_000,
    "coordinator channel available",
    300,
  );
  return created;
}

describe("coordinator WS RPCs on a real server", () => {
  let rig: ServerRig;
  let client: Client;
  let parent: { sessionId: string; sessionPath: string };
  let childId = "";

  beforeAll(async () => {
    rig = await startRig(ADMIN_TOKEN);
    rigs.push(rig);
    client = await openClient(rig, ADMIN_TOKEN);
    client.subscribe("coordinator.session_created");
    parent = await startSession(client, rig);
  }, 120_000);

  afterAll(async () => {
    for (const c of clients.splice(0)) c.close();
    for (const r of rigs.splice(0)) await stopRig(r);
  }, 60_000);

  it("delegate creates a child session, emits session_created, and the child shows up in list / status", async () => {
    const created = await client.result<{ sessionId: string; status: string }>(
      "coordinator.delegate",
      {
        sessionId: parent.sessionId,
        task: "say hello and report back",
        title: "headless delegate",
        projectPath: rig.projectDir,
        replyMode: "followUp",
      },
    );
    expect(created.status).toBe("started");
    // 委派子会话的 id 是 coordinator 自己起的 sess_coord_*（不是 UUID）
    expect(created.sessionId).toMatch(/^sess_coord_/);
    childId = created.sessionId;

    await waitForCondition(
      () =>
        client.events.some(
          (e) =>
            e.eventType === "coordinator.session_created" &&
            (e.payload as { session?: { sessionId?: string } }).session?.sessionId === childId,
        ),
      30_000,
      "coordinator.session_created event",
      200,
    );

    const list = await client.result<{
      tasks: Array<{ sessionId: string; task: string; title?: string }>;
    }>("coordinator.delegate_list", {
      sessionId: parent.sessionId,
    });
    const entry = list.tasks.find((t) => t.sessionId === childId);
    expect(entry).toMatchObject({ task: "say hello and report back", title: "headless delegate" });

    const status = await client.result<{ task: { sessionId: string } | null; status?: string }>(
      "coordinator.delegate_status",
      {
        sessionId: parent.sessionId,
        targetSessionId: childId,
      },
    );
    expect(status.task?.sessionId).toBe(childId);
    expect(["idle", "streaming", "completed", "stopped", "not_found"]).toContain(status.status);
  }, 120_000);

  it("delegate_send delivers a message to the child", async () => {
    const sent = await client.result<{ delivered: boolean; targetStatus: string }>(
      "coordinator.delegate_send",
      {
        sessionId: parent.sessionId,
        targetSessionId: childId,
        message: "please also say what tool you have",
        mode: "followUp",
      },
    );
    expect(sent.delivered === true || sent.targetStatus === "not_found").toBe(true);
  }, 60_000);

  it("delegate auto-starts the parent's agent when it is not running (callChannel → ensureManagedClient)", async () => {
    const orphan = await client.result<{ sessionId: string }>("session.create", {
      projectPath: rig.projectDir,
    });
    // 没先 agent.start：channel 调用会把父会话的 CLI 拉起来，委派照常成功
    const reply = await client.result<{ sessionId: string; status: string }>(
      "coordinator.delegate",
      {
        sessionId: orphan.sessionId,
        task: "delegate from a session whose agent was not started",
        replyMode: "followUp",
      },
    );
    expect(reply.status).toBe("started");
    await client.result("agent.stop", { sessionId: reply.sessionId }).catch(() => undefined);
    await client.result("agent.stop", { sessionId: orphan.sessionId }).catch(() => undefined);
  }, 120_000);

  it("TOKEN_USERS: another user cannot delegate through your session (403), their own works", async () => {
    const aliceToken = "coord-alice-token";
    const bobToken = "coord-bob-token";
    const multi = await startRig("coord-multi-admin", {
      TOKEN_USERS: `${aliceToken}=alice,${bobToken}=bob`,
    });
    rigs.push(multi);
    const alice = await openClient(multi, aliceToken);
    const bob = await openClient(multi, bobToken);
    const aliceSession = await startSession(alice, multi);

    const forbidden = await bob.call("coordinator.delegate", {
      sessionId: aliceSession.sessionId,
      task: "intrude",
    });
    expect(forbidden.error?.code).toBe(403);
    expect(forbidden.error?.message).toContain("belongs to another user");
    const forbiddenList = await bob.call("coordinator.delegate_list", {
      sessionId: aliceSession.sessionId,
    });
    expect(forbiddenList.error?.code).toBe(403);

    // bob 自己的会话里可以
    const bobSession = await startSession(bob, multi);
    const own = await bob.result<{ sessionId: string; status: string }>("coordinator.delegate", {
      sessionId: bobSession.sessionId,
      task: "bob's own delegate",
      replyMode: "followUp",
    });
    expect(own.status).toBe("started");
    await bob.result("agent.stop", { sessionId: own.sessionId }).catch(() => undefined);
    await alice.result("agent.stop", { sessionId: aliceSession.sessionId }).catch(() => undefined);
    await bob.result("agent.stop", { sessionId: bobSession.sessionId }).catch(() => undefined);
  }, 180_000);

  it("cleanup: stop the child and the parent", async () => {
    await client.result("agent.stop", { sessionId: childId }).catch(() => undefined);
    await client.result("agent.stop", { sessionId: parent.sessionId }).catch(() => undefined);
  }, 60_000);
});
