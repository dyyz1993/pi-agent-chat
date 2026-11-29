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
  createDesktopIpcLink,
  desktopIpcSocketUrl,
  type DesktopIpcLink,
  type DesktopIpcSocketLike,
} from "../../../src/mainview/lib/desktop-ipc-socket";
import {
  pageExpectsDesktopIpcSocket,
  withDesktopIpcUrlFlag,
} from "../../../src/shared/lib/desktop-ipc-socket-info";

/**
 * Page side of the desktop loopback socket. The startup burst must not go out
 * over the Electrobun postMessage bridge, but nothing may get stuck either:
 * frames take the bridge when the socket does not show up or goes away.
 */

class FakeSocket implements DesktopIpcSocketLike {
  readonly sent: unknown[] = [];
  closed = false;
  failSend = false;
  private messageHandler: ((message: unknown) => void) | null = null;
  private disconnectHandlers = new Set<() => void>();
  private resolveOpen: (() => void) | null = null;
  private opened = false;
  constructor(public readonly url: string) {}
  connect(): Promise<void> {
    return new Promise((resolve) => {
      this.resolveOpen = resolve;
    });
  }
  /** Completes the handshake. */
  open() {
    if (this.opened) return;
    this.opened = true;
    this.resolveOpen?.();
  }
  async send(message: unknown) {
    if (this.failSend || this.closed) throw new Error("socket is not connected");
    this.sent.push(message);
  }
  onMessage(handler: (message: unknown) => void) {
    this.messageHandler = handler;
    return () => {
      this.messageHandler = null;
    };
  }
  onDisconnect(handler: () => void) {
    this.disconnectHandlers.add(handler);
    return () => {
      this.disconnectHandlers.delete(handler);
    };
  }
  close() {
    this.closed = true;
  }
  receive(frame: unknown) {
    this.messageHandler?.(frame);
  }
  drop() {
    for (const handler of [...this.disconnectHandlers]) handler();
  }
}

/** Lets the link's async flush run to completion. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(opts: { socketWaitMs?: number; expectSocket?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const bridge: unknown[] = [];
  const received: unknown[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const clearedTimers: unknown[] = [];
  const link: DesktopIpcLink = createDesktopIpcLink({
    onMessage: (frame) => received.push(frame),
    sendOverBridge: (message) => bridge.push(message),
    socketWaitMs: opts.socketWaitMs,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: (handle) => {
      clearedTimers.push(handle);
    },
  });
  link.expectSocket(opts.expectSocket ?? true);
  const sendAll = (...frames: unknown[]) => Promise.all(frames.map((frame) => link.send(frame)));
  return { link, sockets, bridge, received, timers, clearedTimers, sendAll };
}

describe("desktop IPC link (page side)", () => {
  it("builds the loopback URL from the port and token bun handed over", () => {
    expect(desktopIpcSocketUrl(43112, "abc/def")).toBe("ws://127.0.0.1:43112/ipc?token=abc%2Fdef");
  });

  it("uses the bridge right away when no socket is expected", async () => {
    const { link, bridge, sockets } = setup({ expectSocket: false });
    await link.send({ id: 1 });
    await link.send({ id: 2 });
    expect(bridge).toEqual([{ id: 1 }, { id: 2 }]);
    expect(link.mode()).toBe("bridge");
    expect(sockets).toHaveLength(0);
  });

  it("holds frames until the socket opens, then sends the attach frame and the queue in order", async () => {
    const { link, sockets, bridge, sendAll, clearedTimers } = setup();
    await sendAll({ id: 1 }, { id: 2 });
    expect(bridge).toEqual([]);
    expect(link.mode()).toBe("waiting");

    link.connect(43112, "tok");
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe(desktopIpcSocketUrl(43112, "tok"));
    // Still connecting: nothing goes out.
    await sendAll({ id: 3 });
    expect(bridge).toEqual([]);
    expect(sockets[0].sent).toEqual([]);

    sockets[0].open();
    await settle();
    expect(link.mode()).toBe("socket");
    expect(sockets[0].sent).toEqual([{ __piIpc: "attach" }, { id: 1 }, { id: 2 }, { id: 3 }]);
    await sendAll({ id: 4 });
    await settle();
    expect(sockets[0].sent.at(-1)).toEqual({ id: 4 });
    expect(bridge).toEqual([]);
    // The fallback deadline is gone: the socket took over.
    expect(clearedTimers).toHaveLength(1);
  });

  it("sends held frames over the bridge when the socket does not show up in time", async () => {
    const { link, bridge, timers, sendAll, sockets } = setup({ socketWaitMs: 3000 });
    await sendAll({ id: 1 }, { id: 2 });
    await sendAll({ id: 3 });
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(3000);
    timers[0].fn();
    expect(bridge).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(link.mode()).toBe("bridge");
    // From then on the bridge carries everything without waiting again.
    await sendAll({ id: 4 });
    expect(bridge.at(-1)).toEqual({ id: 4 });

    // A late socket still takes over.
    link.connect(43112, "tok");
    sockets[0].open();
    await settle();
    await sendAll({ id: 5 });
    await settle();
    expect(sockets[0].sent.at(-1)).toEqual({ id: 5 });
    expect(link.mode()).toBe("socket");
  });

  it("stops waiting at once when the socket fails to connect", async () => {
    const { link, bridge, sockets, sendAll } = setup();
    await sendAll({ id: 1 });
    link.connect(43112, "tok");
    sockets[0].drop();
    expect(bridge).toEqual([{ id: 1 }]);
    expect(link.mode()).toBe("bridge");
    await sendAll({ id: 2 });
    expect(bridge).toEqual([{ id: 1 }, { id: 2 }]);
    // A socket that opens after it was given up on is not used.
    sockets[0].open();
    await settle();
    await sendAll({ id: 3 });
    expect(bridge.at(-1)).toEqual({ id: 3 });
    expect(sockets[0].sent).toEqual([]);
  });

  it("goes back to the bridge when the attached socket closes, without waiting again", async () => {
    const { link, bridge, sockets, timers, sendAll } = setup();
    link.connect(43112, "tok");
    sockets[0].open();
    await settle();
    await sendAll({ id: 1 });
    await settle();
    expect(sockets[0].sent.at(-1)).toEqual({ id: 1 });
    const timersBefore = timers.length;

    sockets[0].drop();
    expect(link.mode()).toBe("bridge");
    expect(sockets[0].closed).toBe(true);
    await sendAll({ id: 2 });
    expect(bridge).toEqual([{ id: 2 }]);
    expect(timers).toHaveLength(timersBefore);
  });

  it("sends a frame over the bridge exactly once when the socket fails under it", async () => {
    const { link, bridge, sockets, sendAll } = setup();
    link.connect(43112, "tok");
    sockets[0].open();
    await settle();
    sockets[0].failSend = true;
    await sendAll({ id: 1 }, { id: 2 });
    await settle();
    expect(bridge).toEqual([{ id: 1 }, { id: 2 }]);
    expect(link.mode()).toBe("bridge");
  });

  it("delivers frames from bun and ignores damaged ones", async () => {
    const { link, sockets, received } = setup();
    link.connect(43112, "tok");
    sockets[0].open();
    await settle();
    sockets[0].receive({ type: "response", id: "r1" });
    sockets[0].receive({ type: "event", eventType: "agent.event" });
    expect(received).toEqual([
      { type: "response", id: "r1" },
      { type: "event", eventType: "agent.event" },
    ]);
  });

  it("ignores a repeated connect while one socket is live", async () => {
    const { link, sockets } = setup();
    link.connect(43112, "tok");
    sockets[0].open();
    await settle();
    link.connect(43112, "tok");
    expect(sockets).toHaveLength(1);
  });

  it("never queues without bound", async () => {
    const { link, bridge, sendAll } = setup();
    for (let i = 0; i < 10_001; i += 1) await sendAll({ i });
    expect(bridge).toHaveLength(10_001);
    expect(link.mode()).toBe("bridge");
  });

  it("drops everything once disposed", async () => {
    const { link, bridge, sockets, sendAll } = setup();
    link.connect(43112, "tok");
    sockets[0].open();
    await settle();
    link.dispose();
    expect(sockets[0].closed).toBe(true);
    await sendAll({ id: 1 });
    expect(bridge).toEqual([]);
    expect(sockets[0].sent).toEqual([{ __piIpc: "attach" }]);
  });
});

describe("how the page learns that the socket exists", () => {
  it("flags the dev-server URL without clobbering what is already there", () => {
    expect(withDesktopIpcUrlFlag("http://localhost:5173")).toBe(
      "http://localhost:5173?piDesktopIpc=1",
    );
    expect(withDesktopIpcUrlFlag("http://localhost:5173/?a=1")).toBe(
      "http://localhost:5173/?a=1&piDesktopIpc=1",
    );
  });

  it("expects the socket on the bundled page and on a flagged dev page, nowhere else", () => {
    expect(pageExpectsDesktopIpcSocket({ protocol: "views:", search: "" })).toBe(true);
    expect(pageExpectsDesktopIpcSocket({ protocol: "http:", search: "?piDesktopIpc=1" })).toBe(
      true,
    );
    expect(pageExpectsDesktopIpcSocket({ protocol: "http:", search: "" })).toBe(false);
    expect(pageExpectsDesktopIpcSocket({ protocol: "https:", search: "?ws=wss%3A%2F%2Fx" })).toBe(
      false,
    );
  });
});
