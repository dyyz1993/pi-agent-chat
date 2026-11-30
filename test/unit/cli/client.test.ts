/**
 * @vitest-environment node
 *
 * 连接层（cli/lib/client.mjs）：rpc-core 的 RPCClient + WebSocketTransport 之上的一层。
 * 这里用一个内存版 rpc-core（形状照 rpc-core 的 d.ts：transport.connect/send/onMessage/
 * onDisconnect；client.call/subscribe/unsubscribe/close）验证我们加的四件事：
 * 鉴权错误的分类、按 id 配对、重连后重新订阅、重连耗尽报 failed。
 * 真 rpc-core 的线协议由 test/integration/cli 覆盖。
 */
import { beforeEach, describe, expect, it } from "vitest";

import { PiConnection, buildWsUrl, redactUrl, resolveConfig } from "../../../cli/lib/client.mjs";

// ── 内存版 rpc-core ──────────────────────────────────────────────────

type Handler = (message: unknown) => void;

class FakeTransport {
  /** 下一次 connect 抛这个文案（用一次清一次） */
  static nextConnectError: string | null = null;
  /** 置 true：之后每次 connect 都抛（模拟 server 一直没起来） */
  static failConnects = false;
  static instances: FakeTransport[] = [];

  url: string;
  connected = false;
  sent: Array<Record<string, unknown>> = [];
  messageHandlers = new Set<Handler>();
  disconnectHandlers = new Set<() => void>();

  constructor(options: { url: string }) {
    this.url = options.url;
  }

  async connect(): Promise<void> {
    if (FakeTransport.failConnects || FakeTransport.nextConnectError) {
      const message = FakeTransport.nextConnectError ?? "connect ECONNREFUSED";
      FakeTransport.nextConnectError = null;
      throw new Error(message);
    }
    this.connected = true;
    FakeTransport.instances.push(this);
  }

  async send(message: Record<string, unknown>): Promise<void> {
    this.sent.push(message);
  }

  onMessage(handler: Handler): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onError(): () => void {
    return () => {};
  }

  onDisconnect(handler: () => void): () => void {
    this.disconnectHandlers.add(handler);
    return () => {
      this.disconnectHandlers.delete(handler);
    };
  }

  isConnected(): boolean {
    return this.connected;
  }

  close(): void {
    this.connected = false;
  }

  /** 测试侧：server 推一帧 */
  deliver(message: unknown): void {
    for (const handler of [...this.messageHandlers]) handler(message);
  }

  /** 测试侧：连接断开 */
  drop(): void {
    if (!this.connected) return;
    this.connected = false;
    for (const handler of [...this.disconnectHandlers]) handler();
  }
}

class FakeRpcClient {
  static nextId = 0;
  pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  subscriptions: Array<{
    id: string;
    eventType: string;
    filter?: Record<string, unknown>;
    handler: (payload: unknown, metadata: unknown) => void;
  }> = [];

  private transport: FakeTransport;
  private timeout: number;

  constructor(options: { transport: FakeTransport; timeout?: number }) {
    this.transport = options.transport;
    this.timeout = options.timeout ?? 30_000;
    this.transport.onMessage((message) =>
      this.handleMessage(
        message as {
          id?: string;
          type?: string;
          result?: unknown;
          error?: { message?: string };
          payload?: unknown;
          metadata?: unknown;
        },
      ),
    );
  }

  call(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<unknown> {
    const id = `req-${++FakeRpcClient.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, options?.timeoutMs ?? this.timeout);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      void this.transport.send({ id, type: "request", method, params });
    });
  }

  subscribe(
    eventType: string,
    handler: (payload: unknown, metadata: unknown) => void,
    filter?: Record<string, unknown>,
  ): string {
    const id = `sub-${this.subscriptions.length + 1}`;
    this.subscriptions.push({ id, eventType, filter, handler });
    void this.transport.send({ id, type: "subscribe", eventType, filter });
    return id;
  }

  unsubscribe(subscriptionId: string): void {
    this.subscriptions = this.subscriptions.filter((s) => s.id !== subscriptionId);
    void this.transport.send({ id: subscriptionId, type: "unsubscribe" });
  }

  close(): void {
    for (const { reject } of this.pending.values()) reject(new Error("closed"));
    this.pending.clear();
  }

  private handleMessage(message: {
    id?: string;
    type?: string;
    result?: unknown;
    error?: { message?: string };
    payload?: unknown;
    metadata?: unknown;
  }): void {
    if (message.type === "response" && message.id) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message ?? "rpc error"));
      else entry.resolve(message.result);
      return;
    }
    if (message.type === "event") {
      // 真 rpc-core：EventHandler 收到的是整个事件帧
      for (const subscription of this.subscriptions) subscription.handler(message, undefined);
    }
  }
}

const fakeRpcCore = {
  WebSocketTransport: FakeTransport,
  RPCClient: FakeRpcClient,
};

/** 最新一条连接的 server 侧手柄 */
function server() {
  const transport = FakeTransport.instances.at(-1)!;
  return {
    transport,
    /** 回一个 RPC 响应 */
    respond(id: string, result: unknown) {
      transport.deliver({ id, type: "response", result });
    },
    reject(id: string, message: string) {
      transport.deliver({ id, type: "response", error: { code: -32000, message } });
    },
    /** 推一个事件（server 侧 broadcast） */
    event(eventType: string, payload: unknown, metadata?: unknown) {
      transport.deliver({ type: "event", eventType, payload, metadata });
    },
    drop: () => transport.drop(),
  };
}

function makeConnection(options: Record<string, unknown> = {}) {
  return new PiConnection({
    url: "ws://127.0.0.1:3100",
    token: "secret-token",
    reconnect: { attempts: 3, baseDelayMs: 5, maxDelayMs: 20 },
    loadRpcCore: async () => fakeRpcCore,
    // 单测不发真网络请求：server 是否活着由测试说了算
    httpProbe: async () => false,
    ...options,
  });
}

beforeEach(() => {
  FakeTransport.instances = [];
  FakeTransport.nextConnectError = null;
  FakeTransport.failConnects = false;
  FakeRpcClient.nextId = 0;
});

// ── 纯函数 ──────────────────────────────────────────────────────────

describe("buildWsUrl / redactUrl / resolveConfig", () => {
  it("adds /ws and the token as a query param; keeps an existing path", () => {
    expect(buildWsUrl("ws://127.0.0.1:3100", "abc")).toBe("ws://127.0.0.1:3100/ws?token=abc");
    expect(buildWsUrl("wss://example.com", "")).toBe("wss://example.com/ws");
    expect(buildWsUrl("wss://example.com/prefix", "a b")).toBe(
      "wss://example.com/prefix?token=a+b",
    );
    expect(buildWsUrl("http://localhost:3100/", "t")).toBe("http://localhost:3100/ws?token=t");
  });

  it("redactUrl drops the query so the token never shows in messages", () => {
    expect(redactUrl("ws://127.0.0.1:3100/ws?token=secret")).toBe("ws://127.0.0.1:3100/ws");
    expect(redactUrl("not a url")).toBe("<invalid url>");
  });

  it("resolveConfig: explicit > env > default; token only from arg or env", () => {
    const saved = { url: process.env.PI_CHAT_URL, token: process.env.PI_CHAT_TOKEN };
    delete process.env.PI_CHAT_URL;
    delete process.env.PI_CHAT_TOKEN;
    try {
      expect(resolveConfig()).toEqual({ url: "ws://127.0.0.1:3100", token: "" });
      process.env.PI_CHAT_URL = "ws://env:1";
      process.env.PI_CHAT_TOKEN = "env-token";
      expect(resolveConfig()).toEqual({ url: "ws://env:1", token: "env-token" });
      expect(resolveConfig({ url: "ws://arg:2", token: "arg" })).toEqual({
        url: "ws://arg:2",
        token: "arg",
      });
    } finally {
      if (saved.url === undefined) delete process.env.PI_CHAT_URL;
      else process.env.PI_CHAT_URL = saved.url;
      if (saved.token === undefined) delete process.env.PI_CHAT_TOKEN;
      else process.env.PI_CHAT_TOKEN = saved.token;
    }
  });
});

// ── 连接 ────────────────────────────────────────────────────────────

describe("PiConnection.connect", () => {
  it("refused vs unauthorized are distinct ConnectionErrors and never leak the token", async () => {
    FakeTransport.failConnects = true;
    const refused = makeConnection();
    const error: Error & { code?: string } = await refused.connect().then(
      () => {
        throw new Error("should have failed");
      },
      (e: Error) => e,
    );
    expect(error).toMatchObject({ name: "ConnectionError", code: "refused" });
    expect(error.message).not.toContain("secret-token");
    expect(error.message).toContain("ws://127.0.0.1:3100/ws");

    // Node 自带 WebSocket 的 401 文案看不出状态码："server 活着但 WS 连不上"才算鉴权失败
    FakeTransport.failConnects = false;
    FakeTransport.nextConnectError = "Received network error or non-101 status code.";
    const unauthorized = makeConnection({ httpProbe: async () => true });
    await expect(unauthorized.connect()).rejects.toMatchObject({
      code: "unauthorized",
      message: expect.stringContaining("PI_CHAT_TOKEN"),
    });

    // 同样的文案、但探测说 server 没起 → 仍是 refused
    FakeTransport.nextConnectError = "Received network error or non-101 status code.";
    await expect(makeConnection().connect()).rejects.toMatchObject({ code: "refused" });
  });

  it("a failing rpc-core load becomes ConnectionError(rpc_core_unavailable)", async () => {
    const connection = new PiConnection({
      url: "ws://127.0.0.1:3100",
      token: "t",
      loadRpcCore: async () => {
        throw new Error("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING");
      },
    });
    await expect(connection.connect()).rejects.toMatchObject({
      code: "rpc_core_unavailable",
      message: expect.stringContaining("Node"),
    });
  });

  it("connect is idempotent while the socket lives", async () => {
    const connection = makeConnection();
    const first = await connection.connect();
    expect(await connection.connect()).toBe(first);
    expect(FakeTransport.instances).toHaveLength(1);
    expect(FakeTransport.instances[0].url).toBe("ws://127.0.0.1:3100/ws?token=secret-token");
    connection.close();
  });

  it("a call before connect rejects with not_connected", async () => {
    const connection = makeConnection();
    await expect(connection.call("agent.getState", { sessionId: "s" })).rejects.toMatchObject({
      code: "not_connected",
    });
  });
});

describe("PiConnection.call", () => {
  it("pairs responses by id and sends the request over the transport", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    const pending = connection.call("agent.getState", { sessionId: "s1" }, { timeoutMs: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const frame = srv.transport.sent.find((m) => m.type === "request")!;
    expect(frame.method).toBe("agent.getState");
    expect(frame.params).toEqual({ sessionId: "s1" });
    srv.respond(frame.id as string, { isStreaming: false });
    await expect(pending).resolves.toEqual({ isStreaming: false });
    connection.close();
  });

  it("server errors surface as rejections with the server's message; the ownership gate's 403 gets its code back", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    const pending = connection.call("agent.send", { sessionId: "s1" });
    const assertion = expect(pending).rejects.toThrow("Session not found");
    await new Promise((resolve) => setTimeout(resolve, 0));
    srv.reject(
      srv.transport.sent.find((m) => m.type === "request")!.id as string,
      "Session not found",
    );
    await assertion;

    // rpc-core 只保留 message："Forbidden: …" 按文案补回 code = 403（归属闸门的拒绝），别的错误不动
    const forbidden = connection.call("agent.getState", { sessionId: "s1" }).then(
      () => {
        throw new Error("should have failed");
      },
      (e: Error & { code?: number }) => e,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const frames = srv.transport.sent.filter((m) => m.type === "request");
    srv.reject(frames.at(-1)!.id as string, "Forbidden: session belongs to another user");
    const error = await forbidden;
    expect(error.message).toBe("Forbidden: session belongs to another user");
    expect(error.code).toBe(403);
    connection.close();
  });
});

describe("PiConnection events", () => {
  it("onAgentEvent only delivers that session's events and unwraps payload.event", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    const seen: Array<[unknown, unknown]> = [];
    const off = connection.onAgentEvent("s1", (event, payload) => seen.push([event, payload]));
    srv.event(
      "agent.event",
      { sessionId: "s1", event: { type: "agent_start" } },
      { sessionId: "s1" },
    );
    srv.event(
      "agent.event",
      { sessionId: "s2", event: { type: "agent_start" } },
      { sessionId: "s2" },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toEqual({ type: "agent_start" });
    expect(seen[0][1]).toMatchObject({ sessionId: "s1" });
    // 退订后不再收到
    off();
    srv.event(
      "agent.event",
      { sessionId: "s1", event: { type: "agent_settled" } },
      { sessionId: "s1" },
    );
    expect(seen).toHaveLength(1);
    connection.close();
  });

  it("a thrown handler does not break the others", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    const seen: unknown[] = [];
    connection.onAgentEvent("s1", () => {
      throw new Error("boom");
    });
    connection.onAgentEvent("s1", (event) => seen.push(event));
    srv.event(
      "agent.event",
      { sessionId: "s1", event: { type: "agent_start" } },
      { sessionId: "s1" },
    );
    expect(seen).toHaveLength(1);
    connection.close();
  });
});

describe("PiConnection reconnect", () => {
  it("re-subscribes after the socket drops and keeps delivering events", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    const seen: unknown[] = [];
    connection.onAgentEvent("s1", (event) => seen.push(event));
    const subBefore = srv.transport.sent.filter((m) => m.type === "subscribe");
    expect(subBefore).toHaveLength(1);
    expect(subBefore[0].filter).toEqual({ sessionId: "s1" });

    const statuses: string[] = [];
    connection.onStatus((status) => statuses.push(status));
    srv.drop();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(connection.status).toBe("connected");
    // 新连接先报 connected，再额外报一次 reconnected（上层据此重拉历史）
    expect(statuses).toEqual(["disconnected", "reconnecting", "connected", "reconnected"]);
    // 新连接上订阅被重发
    const srv2 = server();
    expect(srv2.transport).not.toBe(srv.transport);
    const subAfter = srv2.transport.sent.filter((m) => m.type === "subscribe");
    expect(subAfter).toHaveLength(1);
    expect(subAfter[0]).toMatchObject({ eventType: "agent.event", filter: { sessionId: "s1" } });
    srv2.event(
      "agent.event",
      { sessionId: "s1", event: { type: "agent_settled" } },
      { sessionId: "s1" },
    );
    expect(seen).toEqual([{ type: "agent_settled" }]);
    connection.close();
  });

  it("the same eventType+filter is subscribed once per connection; different filters are separate", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    connection.onAgentEvent("s1", () => {});
    connection.onAgentEvent("s1", () => {});
    connection.onAgentEvent("s2", () => {});
    const subs = srv.transport.sent.filter((m) => m.type === "subscribe");
    expect(subs.map((s) => s.filter)).toEqual([{ sessionId: "s1" }, { sessionId: "s2" }]);
    connection.close();
  });

  it("calls made while disconnected reject or wait: whenConnected resolves after reconnect", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    srv.drop();
    await expect(connection.call("agent.getState", {})).rejects.toMatchObject({
      code: "not_connected",
    });
    await connection.whenConnected(1000);
    expect(connection.status).toBe("connected");
    connection.close();
  });

  it("gives up after the configured attempts with status failed", async () => {
    const connection = makeConnection({
      reconnect: { attempts: 2, baseDelayMs: 5, maxDelayMs: 10 },
    });
    await connection.connect();
    const statuses: string[] = [];
    connection.onStatus((status) => statuses.push(status));
    const srv = server();
    FakeTransport.failConnects = true;
    srv.drop();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(connection.status).toBe("failed");
    expect(statuses.filter((s) => s === "reconnecting")).toHaveLength(2);
    expect(statuses.at(-1)).toBe("failed");
    await expect(connection.whenConnected(50)).rejects.toMatchObject({ code: "not_connected" });
    connection.close();
  });

  it("close() stops reconnecting and drops listeners", async () => {
    const connection = makeConnection();
    await connection.connect();
    const srv = server();
    const statuses: string[] = [];
    connection.onStatus((status) => statuses.push(status));
    connection.close();
    srv.drop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(FakeTransport.instances).toHaveLength(1);
    expect(statuses).toEqual(["disconnected"]);
    expect(connection.status).toBe("disconnected");
  });
});
