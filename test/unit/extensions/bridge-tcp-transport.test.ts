/**
 * @vitest-environment node
 *
 * 桥的 TCP 传输（remote-agent-child）：PI_AGENT_CHAT_BRIDGE=tcp://127.0.0.1:<port>
 * 时扩展侧桥改用 TCP 连接（app 侧经 ssh -R 反向转发；单测用真实 loopback
 * net.Server 代替）。钉住：
 *  - resolveBridgeTarget 的解析规则（tcp:// 合法/非法/未设置 → fd3）；
 *  - TCP 传输上 hello / call→reply 与 fd3 路径一致（app 侧 UpstreamBridge 原样）；
 *  - 首连重试窗口内写入缓冲、连上后按序冲出（-R 惰性转发的竞态）；
 *  - 对端断开后桥 terminal closed（pending 拒绝、send 丢弃），不重连。
 */
import { createServer, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  BRIDGE_ENDPOINT_ENV,
  ExtensionBridge,
  resolveBridgeTarget,
  resetSharedBridgeForTests,
  setBridgeTcpConnectRetryForTests,
} from "../../../extensions/_compat/bridge";
import { UpstreamBridge } from "../../../src/shared/agent/upstream-backend/upstream-bridge";
import { waitForCondition } from "../../../test/helpers/extensions/wait-for-condition";

/** app 侧桥（未连入时为 null 的安全读取）。 */
type AppBridgeReader = () => UpstreamBridge | null;

interface TcpBridgeHarness {
  port: number;
  readAppBridge: AppBridgeReader;
  connections: Socket[];
  close(): Promise<void>;
}

/** 起一个 loopback server：每个连入 socket 同时作为 app 侧桥的传输（duplex）。 */
async function startTcpBridgeHarness(): Promise<TcpBridgeHarness> {
  const server: Server = createServer();
  const connections: Socket[] = [];
  let appBridge: UpstreamBridge | null = null;
  server.on("connection", (socket: Socket) => {
    connections.push(socket);
    socket.setEncoding("utf8");
    appBridge = new UpstreamBridge({
      write: (chunk: string) => socket.write(chunk),
      on: (event: string, listener: (...args: unknown[]) => void) => {
        socket.on(event, listener as (...args: never[]) => void);
      },
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", (err: Error) => reject(err));
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    readAppBridge: () => appBridge,
    connections,
    close: () =>
      new Promise((resolve) => {
        for (const socket of connections.splice(0)) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

async function waitForRegisteredChannel(
  readAppBridge: AppBridgeReader,
  channel: string,
  timeoutMs = 5000,
): Promise<void> {
  await waitForCondition(
    () => {
      const bridge = readAppBridge();
      return bridge ? bridge.getRegisteredChannels().includes(channel) : false;
    },
    timeoutMs,
    `hello for channel "${channel}"`,
  );
}

/**
 * 测试专用的桥构造：注入"fd3 恒不可用"探测。TCP 环境变量正确时走 TCP 分支
 * （探测不参与）；传输选择坏掉（"坏样本变红"的注入点）时快速落到 unavailable、
 * 用例快速红——绝不碰真实 fd 3（vitest worker 自己持有它，碰了会挂死）。
 */
function makeTcpTestBridge(): ExtensionBridge {
  return new ExtensionBridge(undefined, { isHostPipeAvailable: () => false });
}

describe("resolveBridgeTarget", () => {
  it("unset env falls back to fd3", () => {
    expect(resolveBridgeTarget({})).toEqual({ kind: "fd3" });
  });

  it("parses tcp://host:port", () => {
    expect(resolveBridgeTarget({ [BRIDGE_ENDPOINT_ENV]: "tcp://127.0.0.1:39001" })).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 39001,
    });
  });

  it("invalid values fall back to fd3 (not silently switch away)", () => {
    expect(resolveBridgeTarget({ [BRIDGE_ENDPOINT_ENV]: "not-a-url" })).toEqual({ kind: "fd3" });
    expect(resolveBridgeTarget({ [BRIDGE_ENDPOINT_ENV]: "http://127.0.0.1:1234" })).toEqual({
      kind: "fd3",
    });
    expect(resolveBridgeTarget({ [BRIDGE_ENDPOINT_ENV]: "tcp://127.0.0.1" })).toEqual({
      kind: "fd3",
    });
    expect(resolveBridgeTarget({ [BRIDGE_ENDPOINT_ENV]: "tcp://127.0.0.1:0" })).toEqual({
      kind: "fd3",
    });
    expect(resolveBridgeTarget({ [BRIDGE_ENDPOINT_ENV]: "tcp://127.0.0.1:99999" })).toEqual({
      kind: "fd3",
    });
  });
});

describe("bridge TCP transport", () => {
  let harness: TcpBridgeHarness | null = null;

  beforeEach(() => {
    resetSharedBridgeForTests();
    delete process.env[BRIDGE_ENDPOINT_ENV];
    setBridgeTcpConnectRetryForTests({ maxAttempts: 6, retryDelayMs: 100 });
  });

  afterEach(async () => {
    delete process.env[BRIDGE_ENDPOINT_ENV];
    setBridgeTcpConnectRetryForTests({ maxAttempts: undefined, retryDelayMs: undefined });
    resetSharedBridgeForTests();
    await harness?.close();
    harness = null;
  });

  it("carries hello and call→reply over TCP with the app-side UpstreamBridge unchanged", async () => {
    harness = await startTcpBridgeHarness();
    process.env[BRIDGE_ENDPOINT_ENV] = `tcp://127.0.0.1:${harness.port}`;
    const extBridge = makeTcpTestBridge();
    const raw = extBridge.registerChannel("echo");
    raw.onReceive((data) => {
      const payload = data as { __call?: string; invokeId?: string; value?: unknown };
      if (payload.__call === "ping" && typeof payload.invokeId === "string") {
        raw.send({ ...payload, pong: payload.value });
      }
    });

    await waitForRegisteredChannel(harness.readAppBridge, "echo");
    const appBridge = harness.readAppBridge();
    expect(appBridge).not.toBeNull();
    expect(appBridge?.hasChannel("echo")).toBe(true);

    const reply = (await appBridge?.call("echo", "ping", { value: "over-tcp" })) as {
      pong?: unknown;
    };
    expect(reply.pong).toBe("over-tcp");
  });

  it("buffers writes during the bounded connect-retry window and flushes after connect", async () => {
    // 拿一个已释放的端口：前几次连接被拒绝，模拟 `ssh -R` 转发尚未就绪
    const server: Server = createServer();
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", (err: Error) => reject(err));
      server.once("listening", () => {
        const address = server.address();
        const resolved = typeof address === "object" && address !== null ? address.port : 0;
        server.close(() => resolve(resolved));
      });
      server.listen(0, "127.0.0.1");
    });

    process.env[BRIDGE_ENDPOINT_ENV] = `tcp://127.0.0.1:${port}`;
    const extBridge = makeTcpTestBridge();
    // 首连被拒 → 进入有界重试窗口；hello 写入端点层缓冲
    extBridge.registerChannel("buffered");
    expect(extBridge.getState()).toBe("active");

    // 250ms 后才真正开始监听（> 2 个 100ms 重试间隔）
    await new Promise((resolve) => setTimeout(resolve, 250));
    const received: string[] = [];
    let appSocket: Socket | null = null;
    server.removeAllListeners("error");
    server.on("connection", (socket: Socket) => {
      appSocket = socket;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => received.push(chunk));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("listening", () => resolve());
      server.once("error", (err: Error) => reject(err));
      server.listen(port, "127.0.0.1");
    });

    await waitForCondition(
      () => received.join("").includes('"hello"') && received.join("").includes("buffered"),
      5000,
      "buffered hello flushed after connect",
    );
    expect(appSocket).not.toBeNull();
    server.close();
  });

  it("marks the bridge closed when the peer disconnects (terminal, no reconnect)", async () => {
    harness = await startTcpBridgeHarness();
    process.env[BRIDGE_ENDPOINT_ENV] = `tcp://127.0.0.1:${harness.port}`;
    const extBridge = makeTcpTestBridge();
    const raw = extBridge.registerChannel("drop");

    await waitForCondition(
      () => (harness?.connections.length ?? 0) > 0,
      5000,
      "extension bridge connected",
    );
    expect(extBridge.getState()).toBe("active");

    let closeListenerFired = 0;
    extBridge.onClosed(() => {
      closeListenerFired += 1;
    });

    const firstConnection = harness?.connections[0];
    firstConnection?.destroy();
    await waitForCondition(
      () => extBridge.getState() === "closed",
      5000,
      "bridge terminal closed",
    );
    expect(closeListenerFired).toBe(1);

    await expect(raw.invoke({ value: 1 }, 250)).rejects.toThrow(
      /compat bridge unavailable|closed/i,
    );
    // send 为 no-op，不抛异常
    expect(() => raw.send({ after: "close" })).not.toThrow();
  });
});
