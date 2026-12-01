/**
 * @vitest-environment node
 *
 * UpstreamBridge.waitForChannel：进程冷起时扩展还没 hello，channel 是异步长出来的——
 * 等它注册上来再调（agent.start 刚回就切智能体的场景，CI 慢机上实测会撞上）。
 */
import { describe, expect, it } from "vitest";

import { UpstreamBridge } from "../../../src/shared/agent/upstream-backend/upstream-bridge";

/** 最小假传输：记下 data / close 监听器，测试里手动喂行。 */
function fakeTransport() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    write: () => true,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
}

describe("UpstreamBridge.waitForChannel", () => {
  it("resolves true immediately when the channel is already registered", async () => {
    const transport = fakeTransport();
    const bridge = new UpstreamBridge(transport);
    transport.emit("data", JSON.stringify({ t: "hello", channels: ["__host", "__ui"] }) + "\n");
    expect(bridge.hasChannel("__host")).toBe(true);
    await expect(bridge.waitForChannel("__host", 1000)).resolves.toBe(true);
  });

  it("waits until a later hello registers the channel", async () => {
    const transport = fakeTransport();
    const bridge = new UpstreamBridge(transport);
    const waiting = bridge.waitForChannel("__host", 5000);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    // 第一轮 hello 没有它：继续等
    transport.emit("data", JSON.stringify({ t: "hello", channels: ["__ui"] }) + "\n");
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    // 第二轮 hello 带上了它
    transport.emit("data", JSON.stringify({ t: "hello", channels: ["__ui", "__host"] }) + "\n");
    await expect(waiting).resolves.toBe(true);
  });

  it("resolves false on timeout and when the bridge closes first", async () => {
    const transport = fakeTransport();
    const bridge = new UpstreamBridge(transport);
    await expect(bridge.waitForChannel("__host", 30)).resolves.toBe(false);

    const transport2 = fakeTransport();
    const bridge2 = new UpstreamBridge(transport2);
    const waiting = bridge2.waitForChannel("__host", 5000);
    transport2.emit("close");
    await expect(waiting).resolves.toBe(false);
    // 关了之后不再等
    await expect(bridge2.waitForChannel("__host", 5000)).resolves.toBe(false);
  });
});
