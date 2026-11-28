import { describe, it, expect, beforeAll, afterAll } from "vitest";
import WebSocket from "ws";
import { randomUUID } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";
import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../helpers/integration-server";

const AUTH_TOKEN = "pi-agent-chat-chat-token";
const RPC_TIMEOUT = 30000;

// server 启动后才知道端口（helper 自动挑空闲端口）；项目目录是一次性的小目录：
// 这个测试只看 agent.start 的生命周期状态，不需要也不该拿整个仓库当项目去拍快照
// （以前用 process.cwd()：每个会话都给仓库树建 file-store 对象，一次全量三千多个文件）。
let WS_URL = "";
let PROJECT_PATH = "";
let server: TestServerResult;

interface RPCMessage {
  id: string;
  type: "request" | "response" | "event" | "subscribe" | "unsubscribe";
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
  eventType?: string;
  filter?: Record<string, unknown>;
  payload?: unknown;
  metadata?: { sessionId?: string };
}

function createWsClient(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error("WebSocket connection timeout"));
    }, 15000);
    ws.on("open", () => {
      clearTimeout(timeout);
      resolve(ws);
    });
    ws.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

function sendRPC(
  ws: WebSocket,
  method: string,
  params: Record<string, unknown>,
): Promise<RPCMessage> {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const timeout = setTimeout(() => {
      reject(new Error(`RPC call timeout: ${method}`));
    }, RPC_TIMEOUT);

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

async function createSession(
  ws: WebSocket,
  projectPath: string,
): Promise<{ sessionId: string; sessionPath: string }> {
  const resp = await sendRPC(ws, "session.create", { projectPath });
  if (resp.error) throw new Error(`session.create failed: ${resp.error.message}`);
  const { sessionId, sessionPath } = resp.result as { sessionId: string; sessionPath: string };
  // 会话文件必须落在这次测试自己的 agent 目录里。以前 helper 把真实的 ~/.pi/agent
  // 软链进隔离 HOME，这里的会话全都写进了用户真实的 agent 目录。
  expect(sessionPath.startsWith(server.agentDir + path.sep)).toBe(true);
  return { sessionId, sessionPath };
}

beforeAll(async () => {
  server = await startTestServer({ authToken: AUTH_TOKEN });
  WS_URL = server.wsUrl;
  PROJECT_PATH = path.join(server.tmpDir, "project");
  mkdirSync(PROJECT_PATH, { recursive: true });
  writeFileSync(path.join(PROJECT_PATH, "README.md"), "# session ready test\n");
}, 40000);

afterAll(async () => {
  await stopTestServer(server);
});

describe("Session Ready Lifecycle", () => {
  it("agent.start should return 'started' on first call", async () => {
    const ws = await createWsClient();
    try {
      const { sessionId, sessionPath } = await createSession(ws, PROJECT_PATH);

      const resp = await sendRPC(ws, "agent.start", {
        sessionId,
        projectPath: PROJECT_PATH,
        sessionPath,
      });

      expect(resp.error).toBeUndefined();
      const result = resp.result as { status: string };
      expect(result.status).toBe("started");

      await sendRPC(ws, "agent.stop", { sessionId });
    } finally {
      ws.close();
    }
  });

  it("agent.start should return 'already_running' when called twice", async () => {
    const ws = await createWsClient();
    try {
      const { sessionId, sessionPath } = await createSession(ws, PROJECT_PATH);

      const resp1 = await sendRPC(ws, "agent.start", {
        sessionId,
        projectPath: PROJECT_PATH,
        sessionPath,
      });
      expect((resp1.result as { status: string }).status).toBe("started");

      const resp2 = await sendRPC(ws, "agent.start", {
        sessionId,
        projectPath: PROJECT_PATH,
        sessionPath,
      });
      expect(resp2.error).toBeUndefined();
      expect((resp2.result as { status: string }).status).toBe("already_running");

      await sendRPC(ws, "agent.stop", { sessionId });
    } finally {
      ws.close();
    }
  });

  it("should recover sessionReady after WebSocket reconnect", async () => {
    const ws1 = await createWsClient();
    const { sessionId, sessionPath } = await createSession(ws1, PROJECT_PATH);

    const startResp = await sendRPC(ws1, "agent.start", {
      sessionId,
      projectPath: PROJECT_PATH,
      sessionPath,
    });
    expect((startResp.result as { status: string }).status).toBe("started");
    ws1.close();

    await new Promise((r) => setTimeout(r, 1000));

    const ws2 = await createWsClient();
    try {
      const recoverResp = await sendRPC(ws2, "agent.start", {
        sessionId,
        projectPath: PROJECT_PATH,
        sessionPath,
      });

      expect(recoverResp.error).toBeUndefined();
      const status = (recoverResp.result as { status: string }).status;
      expect(status === "started" || status === "already_running").toBe(true);

      await sendRPC(ws2, "agent.stop", { sessionId });
    } finally {
      ws2.close();
    }
  });

  it("agent.start on non-existent session should succeed and create new session", async () => {
    const ws = await createWsClient();
    try {
      const fakeSessionId = randomUUID();
      const fakeSessionPath = path.join(server.tmpDir, "nonexistent", "session.jsonl");

      const resp = await sendRPC(ws, "agent.start", {
        sessionId: fakeSessionId,
        projectPath: PROJECT_PATH,
        sessionPath: fakeSessionPath,
      });

      expect(resp.error).toBeUndefined();
      const result = resp.result as { status: string };
      expect(result.status === "started" || result.status === "already_running").toBe(true);

      await sendRPC(ws, "agent.stop", { sessionId: fakeSessionId });
    } finally {
      ws.close();
    }
  });

  it("should handle rapid session switching without stuck ready state", async () => {
    const ws = await createWsClient();
    try {
      const sessions = await Promise.all([
        createSession(ws, PROJECT_PATH),
        createSession(ws, PROJECT_PATH),
        createSession(ws, PROJECT_PATH),
      ]);

      for (const s of sessions) {
        const resp = await sendRPC(ws, "agent.start", {
          sessionId: s.sessionId,
          projectPath: PROJECT_PATH,
          sessionPath: s.sessionPath,
        });
        expect(resp.error).toBeUndefined();
        const status = (resp.result as { status: string }).status;
        expect(status === "started" || status === "already_running").toBe(true);

        await sendRPC(ws, "agent.stop", { sessionId: s.sessionId });
        await new Promise((r) => setTimeout(r, 200));
      }
    } finally {
      ws.close();
    }
  });
});
