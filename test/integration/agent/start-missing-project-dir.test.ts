/**
 * 会话的项目目录被删除后重开：`agent.start` 必须回一个错误，app server 必须还活着。
 *
 * 2026-11-30 实测的反例：目录不存在时 bun 的 spawn 抛出"抓不住"的 ENOENT——不进调用方的
 * try/catch、请求永远不回包；web server 靠 uncaughtException 兜底只是那个请求挂死，桌面
 * 主进程没有兜底就整个退出。修法是 spawn 之前先校验目录、按普通错误拒绝
 * （upstream-rpc-client.ts 的 start）。
 *
 * 真实 `bun src/server.ts`，环境由 test/helpers/integration-server.ts 隔离。
 */
import { randomUUID } from "crypto";
import { mkdirSync } from "fs";
import path from "path";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";

const AUTH_TOKEN = "pi-agent-chat-chat-token";
const RPC_TIMEOUT = 15_000;

interface RPCMessage {
  id: string;
  type: string;
  result?: unknown;
  error?: { code: number; message: string };
}

let server: TestServerResult;
let ws: WebSocket;

function sendRPC(method: string, params: Record<string, unknown>): Promise<RPCMessage> {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const timeout = setTimeout(() => reject(new Error(`RPC call timeout: ${method}`)), RPC_TIMEOUT);
    const handler = (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString()) as RPCMessage;
        if (msg.id === id && msg.type === "response") {
          clearTimeout(timeout);
          ws.off("message", handler);
          resolve(msg);
        }
      } catch {
        /* ignore */
      }
    };
    ws.on("message", handler);
    ws.send(JSON.stringify({ type: "request", id, method, params }));
  });
}

const serverIsAlive = (): boolean =>
  server.proc.exitCode === null && server.proc.signalCode === null;

beforeAll(async () => {
  server = await startTestServer({ authToken: AUTH_TOKEN });
  ws = new WebSocket(server.wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.on("open", () => resolve());
    ws.on("error", reject);
  });
}, 40000);

afterAll(async () => {
  ws?.close();
  await stopTestServer(server);
});

describe("agent.start with a deleted project directory", () => {
  it("answers with an error instead of taking the server down", async () => {
    const projectPath = path.join(server.tmpDir, "project");
    mkdirSync(projectPath, { recursive: true });
    const created = await sendRPC("session.create", { projectPath });
    expect(created.error).toBeUndefined();
    const { sessionId, sessionPath } = created.result as { sessionId: string; sessionPath: string };

    const started = await sendRPC("agent.start", {
      sessionId,
      projectPath: path.join(server.tmpDir, "deleted-project"),
      sessionPath,
    });
    expect(started.error?.message).toMatch(/project directory does not exist/);

    // 进程还在，而且还能正常服务
    expect(serverIsAlive()).toBe(true);
    const pong = await sendRPC("system.ping", {});
    expect(pong.error).toBeUndefined();
    expect(serverIsAlive()).toBe(true);
  }, 30_000);
});
