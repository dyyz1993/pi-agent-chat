/**
 * Page side of the desktop loopback IPC socket (bun side: src/gateway/desktop-ipc-socket.ts).
 *
 * The page sends every RPC frame through this link. Frames wait for the socket
 * while it is expected and not open yet, so the startup burst does not go out
 * over the Electrobun bridge; once the wait runs out, or the socket goes away,
 * frames fall back to the bridge (bun answers on whichever road is live).
 */
import { WebSocketTransport } from "@dyyz1993/rpc-core";
import { createLogger } from "../../shared/lib/logger";

const log = createLogger("gateway");

/** Only stops a runaway loop from queueing without bound; normal startup queues a few dozen frames. */
const MAX_QUEUED_FRAMES = 10_000;

export type DesktopIpcLinkMode = "bridge" | "waiting" | "socket";

/** What the link needs from a socket, so tests can pass a fake. */
export interface DesktopIpcSocketLike {
  connect(): Promise<void>;
  send(message: unknown): Promise<void>;
  onMessage(handler: (message: unknown) => void): () => void;
  onDisconnect(handler: () => void): () => void;
  close(): void;
}

export interface DesktopIpcLinkOptions {
  /** Delivers one bun → renderer RPC frame. */
  onMessage: (message: unknown) => void;
  /** Sends one renderer → bun frame over the Electrobun bridge. */
  sendOverBridge: (message: unknown) => void;
  /** How long frames wait for the socket before taking the bridge. */
  socketWaitMs?: number;
  createSocket?: (url: string) => DesktopIpcSocketLike;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface DesktopIpcLink {
  /** Whether the page should hold frames for the socket (bundled page, or dev page flagged by bun). */
  expectSocket(expected: boolean): void;
  /** bun handed over the port and token of its loopback socket. */
  connect(port: number, token: string): void;
  send(message: unknown): Promise<void>;
  mode(): DesktopIpcLinkMode;
  dispose(): void;
}

export function desktopIpcSocketUrl(port: number, token: string): string {
  return `ws://127.0.0.1:${port}/ipc?token=${encodeURIComponent(token)}`;
}

export function createDesktopIpcLink(options: DesktopIpcLinkOptions): DesktopIpcLink {
  const socketWaitMs = options.socketWaitMs ?? 3000;
  const setTimer = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer =
    options.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const createSocket =
    options.createSocket ?? ((url: string) => new WebSocketTransport({ url, reconnect: false }));

  let mode: DesktopIpcLinkMode = "bridge";
  let socketExpected = false;
  let socket: DesktopIpcSocketLike | null = null;
  let connecting = false;
  let flushing = false;
  const queue: unknown[] = [];
  let waitTimer: unknown = null;
  let disposed = false;

  // Every road to the bridge means "stop waiting for a socket": the deadline
  // passed, the socket went away, or the queue overflowed. bun only hands over
  // a socket on page load, so from here on a new connect() is what re-enables it.
  const flushOverBridge = () => {
    if (waitTimer !== null) {
      cancelTimer(waitTimer);
      waitTimer = null;
    }
    socketExpected = false;
    mode = "bridge";
    const pending = queue.splice(0, queue.length);
    for (const frame of pending) options.sendOverBridge(frame);
  };

  // Sends queued frames one at a time, in order. A frame whose send fails goes
  // back to the front and leaves over the bridge with the rest.
  const flushOverSocket = async () => {
    if (waitTimer !== null) {
      cancelTimer(waitTimer);
      waitTimer = null;
    }
    mode = "socket";
    if (flushing) return;
    flushing = true;
    try {
      while (queue.length > 0 && socket) {
        const target = socket;
        const frame = queue.shift() as unknown;
        try {
          await target.send(frame);
        } catch (error) {
          queue.unshift(frame);
          if (socket === target) onSocketGone(String(error));
          return;
        }
      }
    } finally {
      flushing = false;
    }
  };

  const onSocketGone = (reason: string) => {
    const wasLive = mode === "socket";
    if (socket) socket.close();
    socket = null;
    connecting = false;
    if (wasLive) {
      log.warn("Desktop IPC socket closed, back to the Electrobun bridge", { reason });
    }
    // Whatever is still queued goes out the bridge right away.
    flushOverBridge();
  };

  return {
    expectSocket(expected) {
      if (disposed || !expected) return;
      socketExpected = true;
    },

    connect(port, token) {
      if (disposed || connecting || socket) return;
      connecting = true;
      let transport: DesktopIpcSocketLike;
      try {
        transport = createSocket(desktopIpcSocketUrl(port, token));
      } catch (error) {
        connecting = false;
        flushOverBridge();
        log.warn("Desktop IPC socket could not be created", { error: String(error) });
        return;
      }
      socket = transport;
      transport.onMessage((frame) => options.onMessage(frame));
      // Covers both a handshake that never completes and a live socket going away.
      transport.onDisconnect(() => {
        if (socket === transport) onSocketGone("closed");
      });
      void transport.connect().then(
        () => {
          if (socket !== transport) return;
          connecting = false;
          // Tells bun to send its frames here from now on (see desktop-ipc-socket.ts).
          void transport.send({ __piIpc: "attach" }).catch((error: unknown) => {
            if (socket === transport) onSocketGone(String(error));
          });
          log.info("Desktop IPC socket attached");
          void flushOverSocket();
        },
        (error: unknown) => {
          if (socket === transport) onSocketGone(String(error));
        },
      );
    },

    async send(message) {
      if (disposed) return;
      if (mode === "socket" && socket) {
        queue.push(message);
        void flushOverSocket();
        return;
      }
      if (!socketExpected) {
        options.sendOverBridge(message);
        return;
      }
      // The socket is expected but not open yet: hold the frame so the startup
      // burst stays off the bridge, unless it has already waited long enough.
      if (mode !== "waiting") {
        mode = "waiting";
        waitTimer = setTimer(() => flushOverBridge(), socketWaitMs);
      }
      queue.push(message);
      if (queue.length > MAX_QUEUED_FRAMES) flushOverBridge();
    },

    mode() {
      return mode;
    },

    dispose() {
      disposed = true;
      if (waitTimer !== null) cancelTimer(waitTimer);
      waitTimer = null;
      queue.length = 0;
      socketExpected = false;
      if (socket) {
        socket.close();
        socket = null;
      }
      connecting = false;
    },
  };
}
