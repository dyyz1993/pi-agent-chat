import type { Transport, MessageHandler, ErrorHandler } from "@dyyz1993/rpc-core";
import { createLogger } from "../shared/lib/logger";

const log = createLogger("gateway");

/**
 * How one frame reaches the page from bun over the loopback socket
 * (see desktop-ipc-socket.ts). Returns false when the socket is already gone.
 */
export interface DesktopIpcPushChannel {
  send: (data: string) => boolean;
}

/**
 * Transport that bridges between Bun and the desktop Webview:
 * - Bun → Browser: the loopback socket once the page attached one, otherwise
 *   executeJavascript calls window.__piAgentIPC()
 * - Browser → Bun: over the same loopback socket; the Electrobun bridge
 *   (`__electrobunBunBridge.postMessage`) is the fallback, see desktop-ipc-socket.ts
 */
export class ElectrobunTransport implements Transport {
  private messageHandlers: Set<MessageHandler> = new Set();
  private errorHandlers: Set<ErrorHandler> = new Set();
  private browserView: { executeJavascript: (js: string) => void } | null = null;
  private pushChannel: DesktopIpcPushChannel | null = null;
  private closed = false;

  setBrowserView(view: { executeJavascript: (js: string) => void }): void {
    this.browserView = view;
    log.info("[IPC Transport] BrowserView set");
  }

  /** The page attached a loopback socket: bun → page traffic goes there from now on. */
  attachPushChannel(channel: DesktopIpcPushChannel): void {
    this.pushChannel = channel;
  }

  /** The attached socket went away: back to executeJavascript until the page attaches again. */
  detachPushChannel(channel: DesktopIpcPushChannel): void {
    if (this.pushChannel === channel) this.pushChannel = null;
  }

  usesPushChannel(): boolean {
    return this.pushChannel !== null;
  }

  async send(message: unknown): Promise<void> {
    if (this.closed) {
      throw new Error("Transport is closed");
    }
    if (this.pushChannel) {
      if (this.pushChannel.send(JSON.stringify(message))) return;
      // The socket died between the attach and this frame: this frame and the
      // following ones go out the fallback way.
      this.detachPushChannel(this.pushChannel);
    }
    if (!this.browserView) {
      throw new Error("BrowserView not set");
    }

    // Pass JSON directly as a JS expression — JSON is valid JavaScript
    const msgJson = JSON.stringify(message);
    this.browserView.executeJavascript(
      `if(typeof window.__piAgentIPC==="function"){window.__piAgentIPC(${msgJson})}`,
    );
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onError(handler: ErrorHandler): () => void {
    this.errorHandlers.add(handler);
    return () => {
      this.errorHandlers.delete(handler);
    };
  }

  onDisconnect(): () => void {
    return () => {};
  }

  isConnected(): boolean {
    return this.browserView !== null && !this.closed;
  }

  close(): void {
    this.closed = true;
    this.messageHandlers.clear();
    this.errorHandlers.clear();
    this.browserView = null;
    this.pushChannel = null;
  }

  handleMessage(message: unknown): void {
    if (this.closed) return;
    for (const handler of this.messageHandlers) {
      handler(message);
    }
  }
}
