/**
 * @vitest-environment node
 *
 * app 侧 TCP 桥监听（remote-agent-child）：upstream-bridge-listener.ts 的连接规则。
 * 用真实 loopback 连接验证：随机端口分配、第一个连接成为桥传输、多余连接被销毁
 * （有界）、waitForConnection 的握手等待与超时、close 的幂等。
 */
import { connect as netConnect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { startTcpBridgeListener } from "../../../src/shared/agent/upstream-backend/upstream-bridge-listener";
import { waitForCondition } from "../../../test/helpers/extensions/wait-for-condition";

const listeners: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const listener of listeners.splice(0)) {
    await listener.close();
  }
});

async function connectRaw(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", (err: Error) => reject(err));
  });
}

describe("startTcpBridgeListener", () => {
  it("assigns a loopback port and promotes the first connection to the bridge transport", async () => {
    const listener = await startTcpBridgeListener();
    listeners.push(listener);
    expect(listener.port).toBeGreaterThan(0);
    expect(listener.transport).toBeNull();

    const resolved = listener.waitForConnection(5000);
    const socket = await connectRaw(listener.port);
    const transport = await resolved;
    expect(listener.transport).toBe(transport);

    // 双工：transport.write → socket 可读；socket 写 → transport.on("data")
    const received: string[] = [];
    transport.on("data", (...args: unknown[]) => {
      const chunk = args[0];
      if (typeof chunk === "string") received.push(chunk);
      else if (Buffer.isBuffer(chunk)) received.push(chunk.toString("utf8"));
    });
    socket.write("ping\n");
    await waitForCondition(
      () => received.join("").includes("ping"),
      5000,
      "app→ext direction over accepted socket",
    );
    let got = "";
    socket.on("data", (chunk: Buffer) => {
      got += chunk.toString("utf8");
    });
    transport.write("pong\n");
    await waitForCondition(
      () => got.includes("pong"),
      5000,
      "ext→app direction over accepted socket",
    );
    socket.destroy();
  });

  it("destroys extra connections (bounded) and keeps serving the first", async () => {
    const listener = await startTcpBridgeListener();
    listeners.push(listener);
    const first = await connectRaw(listener.port);
    await listener.waitForConnection(5000);

    const second = await connectRaw(listener.port);
    // 第二个连接应被立即销毁：写不进去/很快 close
    const secondClosed = new Promise<void>((resolve) => {
      second.once("close", () => resolve());
    });
    await Promise.race([secondClosed, new Promise((resolve) => setTimeout(resolve, 2000))]);
    expect(second.destroyed || !second.writable).toBe(true);

    // 第一个连接仍是桥传输：call 帧照常可写
    expect(listener.transport).not.toBeNull();
    listener.transport?.write("still-alive\n");
    first.destroy();
  });

  it("rejects waitForConnection on timeout and is idempotent on close", async () => {
    const listener = await startTcpBridgeListener();
    listeners.push(listener);
    await expect(listener.waitForConnection(120)).rejects.toThrow(/did not arrive within/);

    await listener.close();
    await listener.close(); // 幂等
    expect(listener.transport).toBeNull();
  });
});
