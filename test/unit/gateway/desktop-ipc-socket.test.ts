// @vitest-environment node
import { createServer } from "http";
import { WebSocket as ClientSocket } from "ws";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  createDesktopIpcSocket,
  DESKTOP_IPC_ATTACH_FRAME,
  DESKTOP_IPC_SOCKET_PATH,
  type DesktopIpcPushChannel,
} from "../../../src/gateway/desktop-ipc-socket";

/**
 * The desktop app's RPC between the page and bun goes over this loopback
 * socket instead of the Electrobun postMessage bridge, whose native buffer
 * electrobun 1.13.1 frees on a fixed one-second timer.
 */

const STEP_TIMEOUT_MS = 3000;

function waitFor<T>(
  subscribe: (settle: (value: T) => void) => void,
  label: string,
  ms = STEP_TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
    subscribe((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

const nextCall = (fn: ReturnType<typeof vi.fn>, label: string) =>
  waitFor<unknown[]>((settle) => {
    if (fn.mock.calls.length > 0) settle(fn.mock.calls[0]);
    else fn.mockImplementationOnce((...args: unknown[]) => settle(args));
  }, label);

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("desktop IPC loopback socket", () => {
  let socket: Awaited<ReturnType<typeof createDesktopIpcSocket>>;
  let deps: {
    onMessage: ReturnType<typeof vi.fn>;
    onAttach: ReturnType<typeof vi.fn>;
    onDetach: ReturnType<typeof vi.fn>;
  };
  let clients: ClientSocket[];

  beforeAll(async () => {
    deps = { onMessage: vi.fn(), onAttach: vi.fn(), onDetach: vi.fn() };
    socket = await createDesktopIpcSocket(deps);
    clients = [];
  });

  afterAll(async () => {
    for (const client of clients) {
      // A client that never completed its handshake (the rejected upgrades) throws on terminate().
      if (client.readyState === ClientSocket.OPEN) client.terminate();
    }
    await socket.close();
  });

  beforeEach(() => {
    deps.onMessage.mockReset();
    deps.onAttach.mockReset();
    deps.onDetach.mockReset();
  });

  const urlFor = (port: number, token = socket.token) =>
    `ws://127.0.0.1:${port}${DESKTOP_IPC_SOCKET_PATH}?token=${token}`;

  const dial = (url: string): ClientSocket => {
    const client = new ClientSocket(url, { handshakeTimeout: STEP_TIMEOUT_MS });
    // Rejected upgrades surface as an "error" on the client; the assertions below
    // are about what the server reports, so the error itself is expected.
    client.on("error", () => {});
    clients.push(client);
    return client;
  };

  const openClient = async (token?: string) => {
    const client = dial(urlFor(socket.port, token));
    await waitFor((settle) => client.once("open", () => settle(undefined)), "client open");
    return client;
  };

  const nextFrame = (client: ClientSocket, label: string) =>
    waitFor<Buffer>((settle) => client.once("message", (data: Buffer) => settle(data)), label);

  it("listens on loopback only and answers plain HTTP with 404", async () => {
    const res = await fetch(`http://127.0.0.1:${socket.port}/`);
    expect(res.status).toBe(404);
  });

  it("rejects an upgrade without the token and never reports a connection", async () => {
    const client = dial(`ws://127.0.0.1:${socket.port}${DESKTOP_IPC_SOCKET_PATH}`);
    // `ws` surfaces the 403 as unexpected-response, then closes.
    await waitFor(
      (settle) =>
        client
          .once("unexpected-response", () => settle(undefined))
          .once("close", () => settle(undefined)),
      "rejection of a tokenless upgrade",
    );
    await delay(100);
    expect(deps.onAttach).not.toHaveBeenCalled();
    expect(deps.onMessage).not.toHaveBeenCalled();
  });

  it("rejects a wrong token and a wrong path even with the right token", async () => {
    const wrongToken = dial(urlFor(socket.port, "0".repeat(64)));
    await expect(
      waitFor(
        (settle) => wrongToken.once("open", () => settle(undefined)),
        "wrong token opened",
        800,
      ),
    ).rejects.toThrow(/timed out/);

    const wrongPath = dial(`ws://127.0.0.1:${socket.port}/other?token=${socket.token}`);
    await expect(
      waitFor(
        (settle) => wrongPath.once("open", () => settle(undefined)),
        "wrong path opened",
        800,
      ),
    ).rejects.toThrow(/timed out/);
  });

  it("carries RPC frames both ways once the page attached", async () => {
    const client = await openClient();
    client.send(JSON.stringify(DESKTOP_IPC_ATTACH_FRAME));
    const [channel] = (await nextCall(deps.onAttach, "onAttach")) as [DesktopIpcPushChannel];

    const pushed = nextFrame(client, "frame pushed to the page");
    expect(channel.send(JSON.stringify({ type: "response", id: "r1" }))).toBe(true);
    expect(JSON.parse((await pushed).toString())).toEqual({ type: "response", id: "r1" });

    client.send(JSON.stringify({ type: "request", id: "q1", method: "session.list" }));
    const [frame] = (await nextCall(deps.onMessage, "onMessage")) as [unknown];
    expect(frame).toEqual({ type: "request", id: "q1", method: "session.list" });

    // Multi-megabyte frames (get_full_messages results) go through whole.
    const big = { type: "response", id: "big", result: "x".repeat(3 * 1024 * 1024) };
    const bigText = JSON.stringify(big);
    const bigArrived = nextFrame(client, "big frame");
    expect(channel.send(bigText)).toBe(true);
    expect((await bigArrived).toString()).toBe(bigText);

    client.terminate();
    const [detached] = (await nextCall(deps.onDetach, "onDetach")) as [DesktopIpcPushChannel];
    expect(detached).toBe(channel);
    expect(channel.send("late")).toBe(false);
  });

  it("drops frames that are not JSON and delivers frames sent before the attach", async () => {
    const client = await openClient();
    client.send("this is not json");
    client.send(JSON.stringify({ type: "request", id: "early" }));
    const [frame] = (await nextCall(deps.onMessage, "early frame")) as [unknown];
    expect(frame).toEqual({ type: "request", id: "early" });
    await delay(100);
    expect(deps.onMessage).toHaveBeenCalledTimes(1);
  });

  it("does not report a detach when the page never attached", async () => {
    const client = await openClient();
    client.terminate();
    await delay(150);
    expect(deps.onAttach).not.toHaveBeenCalled();
    expect(deps.onDetach).not.toHaveBeenCalled();
  });

  it("lets a reloaded page attach again while the old socket is still open", async () => {
    const first = await openClient();
    first.send(JSON.stringify(DESKTOP_IPC_ATTACH_FRAME));
    const [firstChannel] = (await nextCall(deps.onAttach, "first attach")) as [
      DesktopIpcPushChannel,
    ];

    const second = await openClient();
    second.send(JSON.stringify(DESKTOP_IPC_ATTACH_FRAME));
    await waitFor((settle) => {
      if (deps.onAttach.mock.calls.length > 1) settle(undefined);
      else deps.onAttach.mockImplementationOnce(() => settle(undefined));
    }, "second attach");
    const [secondChannel] = deps.onAttach.mock.calls[1] as [DesktopIpcPushChannel];
    expect(secondChannel).not.toBe(firstChannel);
    expect(firstChannel.send("still open")).toBe(true);
  });

  it("gives every process its own port and token, and close() releases the port", async () => {
    const other = await createDesktopIpcSocket({
      onMessage: vi.fn(),
      onAttach: vi.fn(),
      onDetach: vi.fn(),
    });
    try {
      expect(other.port).not.toBe(socket.port);
      expect(other.token).not.toBe(socket.token);
      expect(other.token).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await other.close();
    }
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(other.port, "127.0.0.1", () => resolve());
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  });
});
