import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  ElectrobunTransport,
  type DesktopIpcPushChannel,
} from "../../../src/gateway/ipc-transport";

/**
 * Bun → page RPC frames take the loopback socket once the page attached one;
 * `executeJavascript` (the Electrobun bridge) is only the fallback.
 */

const makeChannel = (open = true) => {
  const sent: string[] = [];
  const channel: DesktopIpcPushChannel = {
    send: (data) => {
      if (!open) return false;
      sent.push(data);
      return true;
    },
  };
  return { channel, sent, close: () => (open = false) };
};

describe("ElectrobunTransport", () => {
  const setup = () => {
    const transport = new ElectrobunTransport();
    const executeJavascript = vi.fn();
    transport.setBrowserView({ executeJavascript });
    return { transport, executeJavascript };
  };

  it("sends through executeJavascript while the page has no socket", async () => {
    const { transport, executeJavascript } = setup();
    await transport.send({ type: "response", id: "a" });
    expect(executeJavascript).toHaveBeenCalledTimes(1);
    expect(executeJavascript).toHaveBeenCalledWith(
      'if(typeof window.__piAgentIPC==="function"){window.__piAgentIPC({"type":"response","id":"a"})}',
    );
    expect(transport.usesPushChannel()).toBe(false);
  });

  it("sends through the attached socket and leaves executeJavascript alone", async () => {
    const { transport, executeJavascript } = setup();
    const { channel, sent } = makeChannel();
    transport.attachPushChannel(channel);
    await transport.send({ type: "response", id: "a" });
    await transport.send({ type: "event", eventType: "agent.event" });
    expect(sent).toEqual([
      '{"type":"response","id":"a"}',
      '{"type":"event","eventType":"agent.event"}',
    ]);
    expect(executeJavascript).not.toHaveBeenCalled();
    expect(transport.usesPushChannel()).toBe(true);
  });

  it("falls back to executeJavascript when the attached socket dies mid-flight", async () => {
    const { transport, executeJavascript } = setup();
    const { channel, close } = makeChannel();
    transport.attachPushChannel(channel);
    close();
    await transport.send({ type: "response", id: "late" });
    expect(executeJavascript).toHaveBeenCalledTimes(1);
    expect(executeJavascript.mock.calls[0][0]).toContain(
      'window.__piAgentIPC({"type":"response","id":"late"})',
    );
    expect(transport.usesPushChannel()).toBe(false);
  });

  it("only detaches the socket that went away", () => {
    const { transport } = setup();
    const live = makeChannel();
    const old = makeChannel();
    transport.attachPushChannel(live.channel);
    transport.detachPushChannel(old.channel);
    expect(transport.usesPushChannel()).toBe(true);
    transport.detachPushChannel(live.channel);
    expect(transport.usesPushChannel()).toBe(false);
  });

  it("refuses to send once closed, or before the BrowserView exists", async () => {
    const bare = new ElectrobunTransport();
    await expect(bare.send({ type: "x" })).rejects.toThrow("BrowserView not set");

    const { transport, executeJavascript } = setup();
    const { channel } = makeChannel();
    transport.attachPushChannel(channel);
    transport.close();
    await expect(transport.send({ type: "x" })).rejects.toThrow("Transport is closed");
    expect(executeJavascript).not.toHaveBeenCalled();
    expect(transport.isConnected()).toBe(false);
  });

  it("hands frames from either road to the RPC server's message handlers", () => {
    const { transport } = setup();
    const seen: unknown[] = [];
    const off = transport.onMessage((message) => seen.push(message));
    transport.handleMessage({ type: "request", id: "q1" });
    off();
    transport.handleMessage({ type: "request", id: "q2" });
    expect(seen).toEqual([{ type: "request", id: "q1" }]);
  });
});
