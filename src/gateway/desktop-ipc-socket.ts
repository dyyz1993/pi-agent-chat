import { randomBytes, timingSafeEqual } from "crypto";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { WebSocket, WebSocketServer } from "ws";
import { createLogger } from "../shared/lib/logger";
import type { DesktopIpcPushChannel } from "./ipc-transport";

const log = createLogger("gateway");

/**
 * Loopback WebSocket carrying the desktop app's RPC between the page and this
 * process (the same road electrobun's own RPC takes).
 *
 * Why the Electrobun bridge is only the fallback here (electrobun 1.13.1):
 * - page → bun (`__electrobunBunBridge.postMessage`): the native side hands the
 *   message to a threadsafe FFI callback and frees the buffer on a fixed
 *   one-second timer, without waiting for the JS thread (`OnProcessMessageReceived`
 *   in nativeWrapper.mm). Under CPU load the JS thread reads freed memory
 *   (electrobun issue #174).
 * - bun → page (`executeJavascript`): crashes when the browser does not exist
 *   yet, and runs a cross-thread CEF call from the JS thread.
 */
export const DESKTOP_IPC_SOCKET_PATH = "/ipc";

/** Largest frame the page may send (file writes, prompts with attachments). */
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const CLOSE_GRACE_MS = 2000;

export interface DesktopIpcSocketDeps {
  /** A renderer → bun RPC frame. */
  onMessage: (message: unknown) => void;
  /** The renderer asked to move bun → renderer traffic onto its socket. */
  onAttach: (channel: DesktopIpcPushChannel) => void;
  /** The socket that carried bun → renderer traffic is gone (page reload, renderer crash). */
  onDetach: (channel: DesktopIpcPushChannel) => void;
}

export interface DesktopIpcSocket {
  readonly port: number;
  /** One-time secret for this process; the page gets it through `__piAgentIPCConnect`. */
  readonly token: string;
  close: () => Promise<void>;
}

/** First frame the page sends once its socket is open. */
export const DESKTOP_IPC_ATTACH_FRAME = { __piIpc: "attach" } as const;

const isAttachFrame = (frame: unknown): boolean =>
  typeof frame === "object" &&
  frame !== null &&
  (frame as { __piIpc?: unknown }).__piIpc === "attach";

function frameToText(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function tokensMatch(presented: string | null, expected: string): boolean {
  if (presented === null || presented.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"));
}

export async function createDesktopIpcSocket(
  deps: DesktopIpcSocketDeps,
): Promise<DesktopIpcSocket> {
  const token = randomBytes(32).toString("hex");

  // Anything that is not a socket upgrade gets a 404: there is no HTTP surface here.
  const server: Server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_FRAME_BYTES,
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (
      url.pathname !== DESKTOP_IPC_SOCKET_PATH ||
      !tokensMatch(url.searchParams.get("token"), token)
    ) {
      log.warn("Desktop IPC socket: rejected an upgrade without the token");
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket) => {
    // RPC frames received from the page / frames pushed to the page through this socket.
    const stats = { framesIn: 0, framesOut: 0 };
    const channel: DesktopIpcPushChannel = {
      send: (data: string) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(data);
        stats.framesOut += 1;
        if (stats.framesOut === 1) log.info("Desktop IPC socket: first bun → renderer frame pushed");
        return true;
      },
    };
    let attached = false;
    let loggedFirstFrame = false;

    ws.on("message", (data) => {
      stats.framesIn += 1;
      let frame: unknown;
      try {
        frame = JSON.parse(frameToText(data));
      } catch (error) {
        log.warn("Desktop IPC socket: dropped a frame that is not JSON", { error: String(error) });
        return;
      }
      if (isAttachFrame(frame)) {
        attached = true;
        log.info("Desktop IPC socket: renderer attached");
        deps.onAttach(channel);
        return;
      }
      if (!loggedFirstFrame) {
        loggedFirstFrame = true;
        log.info("Desktop IPC socket: first renderer → bun frame received");
      }
      deps.onMessage(frame);
    });

    // An unhandled "error" would take the process down; the close path already covers it.
    ws.on("error", (error) => {
      log.warn("Desktop IPC socket: connection error", { error: String(error) });
    });

    ws.on("close", () => {
      log.info("Desktop IPC socket: renderer disconnected", {
        attached,
        framesIn: stats.framesIn,
        framesOut: stats.framesOut,
      });
      if (attached) deps.onDetach(channel);
    });
  });

  // Same reason as above, for server-side errors.
  wss.on("error", (error) => {
    log.warn("Desktop IPC socket: server error", { error: String(error) });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Loopback only: the token is the only guard and must not be reachable from the network.
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  log.info("Desktop IPC socket: listening", { port });

  return {
    port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.close(1001);
        // A client that ignores the close frame must not hold the process open.
        const force = setTimeout(() => {
          for (const client of wss.clients) client.terminate();
        }, CLOSE_GRACE_MS);
        force.unref();
        wss.close(() => {
          clearTimeout(force);
          server.close(() => resolve());
        });
      }),
  };
}
