/**
 * 验收 spec 共用的"隔离栈"：假模型 + 隔离 API server + 指向它们的一台 vite（零 token、不碰 ~/.pi/agent）。
 * session-first-home.spec.ts / run-resume.spec.ts 里是各自的一份拷贝；新 spec 用这个，老的等有空再迁。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { WebSocket } from "ws";

import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../test/helpers/integration-server";
import { pointAgentDirAtMock, startMockModel, type MockModel } from "../../test/helpers/mock-model";

export const repoRoot = path.resolve(__dirname, "../..");

export interface AcceptanceStack {
  token: string;
  api: TestServerResult;
  mock: MockModel;
  appUrl: string;
  connect(): Promise<WebSocket>;
  rpcCall<T>(method: string, params: Record<string, unknown>): Promise<T>;
  /** 订阅事件（返回的 socket 自己关） */
  subscribe(eventTypes: string[], onEvent: (eventType: string, payload: unknown) => void): WebSocket;
  /** 等 sessionId 的某个 agent 事件类型出现（先订阅再做事） */
  waitForAgentEvent(sessionId: string, eventType: string, timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

export async function startAcceptanceStack(options: {
  token: string;
  mock?: Parameters<typeof startMockModel>[0];
  /** 隔离 agent 目录搭好后、server 起来前跑（放测试扩展等；见 startTestServer 的 prepareAgentDir） */
  prepareAgentDir?: (agentDir: string) => Promise<void>;
}): Promise<AcceptanceStack> {
  const { token } = options;
  const mock = await startMockModel(options.mock);
  const api = await startTestServer({ authToken: token, prepareAgentDir: options.prepareAgentDir });
  pointAgentDirAtMock(api.agentDir, mock.baseUrl);

  const connect = (): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${token}`);
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });

  const rpcCall = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const ws = await connect();
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`RPC ${method} timed out`));
      }, 30_000);
      ws.on("message", (data: Buffer) => {
        const payload = JSON.parse(data.toString()) as {
          id?: string;
          error?: { message?: string };
          result?: T;
        };
        if (payload.id !== id) return;
        clearTimeout(timer);
        ws.close();
        if (payload.error) reject(new Error(payload.error.message ?? `RPC ${method} failed`));
        else resolve(payload.result as T);
      });
      ws.send(JSON.stringify({ id, type: "request", method, params }));
    });
  };

  const subscribe = (eventTypes: string[], onEvent: (eventType: string, payload: unknown) => void): WebSocket => {
    const ws = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${token}`);
    ws.on("open", () => {
      for (const eventType of eventTypes) {
        ws.send(JSON.stringify({ type: "subscribe", id: randomUUID(), eventType, filter: {} }));
      }
    });
    ws.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString()) as { type?: string; eventType?: string; payload?: unknown };
      if (frame.type === "event" && frame.eventType) onEvent(frame.eventType, frame.payload);
    });
    return ws;
  };

  const waitForAgentEvent = (sessionId: string, eventType: string, timeoutMs = 90_000): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const ws = subscribe(["agent.event"], (_type, payload) => {
        const p = payload as { sessionId?: string; event?: { type: string } };
        if (p.sessionId === sessionId && p.event?.type === eventType) {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`agent event ${eventType} for ${sessionId} timed out`));
      }, timeoutMs);
    });

  const port = await freePort();
  const vite = spawn(
    process.execPath,
    [
      path.join(repoRoot, "node_modules", "vite", "bin", "vite.js"),
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--strictPort",
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        VITE_API_TARGET: `http://127.0.0.1:${api.port}`,
        VITE_AUTH_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let viteLog = "";
  vite.stdout?.on("data", (chunk: Buffer) => {
    viteLog += chunk.toString();
  });
  vite.stderr?.on("data", (chunk: Buffer) => {
    viteLog += chunk.toString();
  });
  const appUrl = `http://127.0.0.1:${port}`;
  await waitForHttp(appUrl, 120_000, () => viteLog);

  return {
    token,
    api,
    mock,
    appUrl,
    connect,
    rpcCall,
    subscribe,
    waitForAgentEvent,
    stop: async () => {
      if (vite.exitCode === null) {
        vite.kill("SIGTERM");
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            vite.kill("SIGKILL");
            resolve(null);
          }, 5_000);
          vite.once("exit", () => {
            clearTimeout(timer);
            resolve(null);
          });
        });
      }
      await stopTestServer(api).catch(() => {});
      await mock.close().catch(() => {});
    },
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs: number, log: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      /* 还没起来 */
    }
    if (Date.now() > deadline) throw new Error(`vite did not come up at ${url}\n${log().slice(-1500)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
