/**
 * @vitest-environment node
 *
 * Wiring of the desktop IPC in api-client: RPC frames leave through the link
 * (loopback socket, Electrobun bridge as the fallback) in the shape bun's
 * `rpc-message` handler and the loopback socket expect.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.unmock("../../../src/mainview/lib/api-client");

// Referenced from inside the hoisted mock factory below.
const sockets = vi.hoisted((): FakeSocketTransport[] => []);

vi.mock("@dyyz1993/rpc-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dyyz1993/rpc-core")>();
  return {
    ...actual,
    WebSocketTransport: class FakeSocketTransport {
      readonly sent: unknown[] = [];
      closed = false;
      private messageHandler: ((message: unknown) => void) | null = null;
      private disconnectHandlers = new Set<() => void>();
      private resolveOpen: (() => void) | null = null;
      constructor(public readonly options: { url?: string; reconnect?: boolean }) {
        sockets.push(this);
      }
      connect(): Promise<void> {
        return new Promise((resolve) => {
          this.resolveOpen = resolve;
        });
      }
      open() {
        this.resolveOpen?.();
      }
      async send(message: unknown) {
        if (this.closed) throw new Error("socket is not connected");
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
    },
  };
});

type FakeSocketTransport = {
  options: { url?: string; reconnect?: boolean };
  sent: unknown[];
  closed: boolean;
  connect(): Promise<void>;
  send(message: unknown): Promise<void>;
  onMessage(handler: (message: unknown) => void): () => void;
  onDisconnect(handler: () => void): () => void;
  close(): void;
  open(): void;
  receive(frame: unknown): void;
  drop(): void;
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface FakeWindow {
  __electrobunBunBridge: { postMessage: ReturnType<typeof vi.fn> };
  __piAgentIPC?: (msg: unknown) => void;
  __piAgentIPCConnect?: (port: number, token: string) => void;
  location: { protocol: string; search: string };
}

const originalWindow = globalThis.window;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

function installWindow(page: { protocol: string; search: string }): FakeWindow {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  const fake: FakeWindow = {
    __electrobunBunBridge: { postMessage: vi.fn() },
    location: page,
  };
  const globals = globalThis as unknown as { window: unknown; localStorage: unknown };
  globals.window = fake;
  globals.localStorage = localStorage;
  return fake;
}

/** Waits for the next frame to leave over the Electrobun bridge and returns it parsed. */
const nextBridgeFrame = (win: FakeWindow) =>
  new Promise<{ id: string; method: string; params: unknown }>((resolve) => {
    if (win.__electrobunBunBridge.postMessage.mock.calls.length > 0) {
      const [raw] = win.__electrobunBunBridge.postMessage.mock.calls.at(-1) as [string];
      resolve(JSON.parse(JSON.parse(raw).payload));
      return;
    }
    win.__electrobunBunBridge.postMessage.mockImplementationOnce((raw: string) => {
      resolve(JSON.parse(JSON.parse(raw).payload));
    });
  });

describe("desktop IPC wiring in api-client", () => {
  let apiClient: import("../../../src/mainview/lib/api-client").ApiClient;

  beforeEach(async () => {
    vi.resetModules();
    sockets.length = 0;
    ({ apiClient } = await import("../../../src/mainview/lib/api-client"));
  });

  afterEach(() => {
    const globals = globalThis as unknown as { window: unknown; localStorage?: unknown };
    globals.window = originalWindow;
    if (originalLocalStorage === undefined) delete globals.localStorage;
    else globals.localStorage = originalLocalStorage;
  });

  it("an unflagged page (older bun) uses the bridge at once, in the Electrobun packet format", async () => {
    const win = installWindow({ protocol: "http:", search: "" });
    apiClient.initSyncForDesktop();
    expect(typeof win.__piAgentIPC).toBe("function");
    expect(typeof win.__piAgentIPCConnect).toBe("function");

    const call = apiClient.call("session.list" as never, {} as never);
    const request = await nextBridgeFrame(win);
    expect(request).toMatchObject({ type: "request", method: "session.list" });

    const [raw] = win.__electrobunBunBridge.postMessage.mock.calls[0] as [string];
    expect(JSON.parse(raw)).toMatchObject({ type: "message", id: "rpc-message" });

    // bun answers over executeJavascript → window.__piAgentIPC
    win.__piAgentIPC?.({ id: request.id, type: "response", result: { sessions: [] } });
    await expect(call).resolves.toEqual({ sessions: [] });
  });

  it("the bundled page holds its first frames until bun hands over the socket", async () => {
    const win = installWindow({ protocol: "views:", search: "" });
    apiClient.initSyncForDesktop();
    void apiClient.call("session.list" as never, {} as never);
    await settle();
    expect(win.__electrobunBunBridge.postMessage).not.toHaveBeenCalled();

    win.__piAgentIPCConnect?.(43112, "tok");
    expect(sockets).toHaveLength(1);
    expect(sockets[0].options).toMatchObject({
      url: "ws://127.0.0.1:43112/ipc?token=tok",
      reconnect: false,
    });
    expect(sockets[0].sent).toEqual([]);

    sockets[0].open();
    await settle();
    expect(sockets[0].sent[0]).toEqual({ __piIpc: "attach" });
    const request = sockets[0].sent[1] as { id: string; type: string; method: string };
    expect(request).toMatchObject({ type: "request", method: "session.list" });

    // bun now answers over the socket
    sockets[0].receive({ id: request.id, type: "response", result: { sessions: [1] } });
    await settle();
    expect(win.__electrobunBunBridge.postMessage).not.toHaveBeenCalled();
  });

  it("a dev page flagged by bun does the same as the bundled page", async () => {
    const win = installWindow({ protocol: "http:", search: "?piDesktopIpc=1" });
    apiClient.initSyncForDesktop();
    void apiClient.call("session.list" as never, {} as never);
    await settle();
    expect(win.__electrobunBunBridge.postMessage).not.toHaveBeenCalled();
  });

  it("falls back to the bridge when the socket drops, and keeps answering either road", async () => {
    const win = installWindow({ protocol: "views:", search: "" });
    apiClient.initSyncForDesktop();
    win.__piAgentIPCConnect?.(43112, "tok");
    sockets[0].open();
    await settle();

    const overSocket = apiClient.call("session.list" as never, {} as never);
    await settle();
    const socketRequest = sockets[0].sent.at(-1) as { id: string };
    sockets[0].drop();
    sockets[0].receive({ id: socketRequest.id, type: "response", result: "via-socket" });
    await expect(overSocket).resolves.toBe("via-socket");

    const overBridge = apiClient.call("project.list" as never, {} as never);
    const bridgeRequest = await nextBridgeFrame(win);
    expect(bridgeRequest.method).toBe("project.list");
    win.__piAgentIPC?.({ id: bridgeRequest.id, type: "response", result: "via-bridge" });
    await expect(overBridge).resolves.toBe("via-bridge");
  });
});
