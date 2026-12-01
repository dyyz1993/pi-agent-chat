import { createTypedClient, WebSocketTransport, IPCTransport } from "@dyyz1993/rpc-core";
import type {
  TypedClient,
  MethodParams,
  MethodResult,
  EventPayload,
  EventMetadata,
} from "@dyyz1993/rpc-core";
import type { RPCMethods, RPCEvents } from "../../shared/rpc-schema";
import { useRpcDebugStore } from "../stores/use-rpc-debug-store";
import { useAppStore } from "../stores/use-app-store";
import { createLogger } from "../../shared/lib/logger";
import { pageExpectsDesktopIpcSocket } from "../../shared/lib/desktop-ipc-socket-info";
import { createDesktopIpcLink } from "./desktop-ipc-socket";
import { raceWithAbortSignal } from "./race-with-abort-signal";

const log = createLogger("gateway");
const DEFAULT_DEV_API_PORT = 31 * 100;
const DEFAULT_RPC_CALL_TIMEOUT_MS = 30_000;
const LONG_RPC_CALL_TIMEOUT_MS = 300_000;

const LONG_RUNNING_RPC_METHODS = new Set<keyof RPCMethods>(["agent.compact"]);

/**
 * Token 来源优先级：
 * 1. URL query ?token=xxx（部署时注入）
 * 2. dev-only VITE_AUTH_TOKEN（worktree dev server 注入）
 * 3. localStorage "rpc-auth-token"
 * 4. 空字符串（连接将被服务端 401 拒绝，需通过上述方式提供有效 token）
 */
export function resolveAuthToken(): string {
  if (typeof window !== "undefined") {
    const fromQuery = new URLSearchParams(window.location.search).get("token");
    if (fromQuery) return fromQuery;
    if (import.meta.env.DEV && import.meta.env.VITE_AUTH_TOKEN) {
      return import.meta.env.VITE_AUTH_TOKEN;
    }
    const fromStorage = localStorage.getItem("rpc-auth-token");
    if (fromStorage) return fromStorage;
  }
  return "";
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (isLoopbackHost(lower)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  return false;
}

/**
 * Desktop shell pointed at a remote gateway (`rpc-websocket-url` in
 * localStorage). When set, the renderer skips the embedded IPC engine and
 * connects over WebSocket exactly like the web client, so the desktop app and
 * a phone browser are two views of the same server.
 */
export function isDesktopRemoteMode(): boolean {
  if (typeof window === "undefined") return false;
  if (!window.__electrobunBunBridge) return false;
  try {
    return !!localStorage.getItem("rpc-websocket-url");
  } catch {
    return false;
  }
}

/**
 * 桌面 app 的本地模式：渲染层经 IPC（`__electrobunBunBridge`）直连自己进程里的引擎，
 * 没有 WebSocket、没有 HTTP 网关，自然也不需要 Auth Token。只有连远程网关的桌面远程模式
 * 和浏览器端才需要 token——所以本地模式不显示 Token 输入页
 * （bundled views 没有 Vite 注入的 `VITE_AUTH_TOKEN`，以前每次首开都会卡在那一页）。
 */
export function isDesktopLocalMode(): boolean {
  if (typeof window === "undefined") return false;
  if (!window.__electrobunBunBridge) return false;
  return !isDesktopRemoteMode();
}

/** Normalize a user-entered remote server URL; returns null when invalid. */
export function normalizeRemoteWsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
    if (url.pathname === "" || url.pathname === "/") url.pathname = "/ws";
    return url.toString();
  } catch {
    return null;
  }
}

function appendToken(url: string, token: string): string {
  if (url.includes("token=")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

function rewriteLoopbackTargetForPageHost(url: string, pageHostname?: string): string {
  if (!pageHostname || isLoopbackHost(pageHostname)) return url;
  try {
    const target = new URL(url);
    if (isLoopbackHost(target.hostname)) {
      target.hostname = pageHostname;
    }
    return target.toString();
  } catch {
    return url;
  }
}

function getDefaultDevApiTarget(pageHostname?: string): URL {
  const target = new URL("http://localhost");
  target.hostname = pageHostname && !isLoopbackHost(pageHostname) ? pageHostname : "localhost";
  target.port = String(DEFAULT_DEV_API_PORT);
  return target;
}

export interface DevApiTargetOptions {
  dev: boolean;
  configuredTarget?: string;
  pageHostname?: string;
}

export function resolveDevApiTarget({
  dev,
  configuredTarget,
  pageHostname,
}: DevApiTargetOptions): URL | null {
  if (!dev) return null;

  if (pageHostname && !isPrivateOrLoopbackHost(pageHostname)) {
    return null;
  }

  if (!configuredTarget) {
    return getDefaultDevApiTarget(pageHostname);
  }

  try {
    const rewrittenTarget = rewriteLoopbackTargetForPageHost(configuredTarget, pageHostname);
    return new URL(rewrittenTarget);
  } catch {
    return null;
  }
}

export interface DevWebSocketTargetOptions extends DevApiTargetOptions {
  token: string;
}

export function resolveDevWebSocketTarget({
  dev,
  configuredTarget,
  pageHostname,
  token,
}: DevWebSocketTargetOptions): string | null {
  const apiTarget = resolveDevApiTarget({ dev, configuredTarget, pageHostname });
  if (!apiTarget) return null;
  const protocol = apiTarget.protocol === "https:" ? "wss:" : "ws:";
  return appendToken(`${protocol}//${apiTarget.host}/ws`, token);
}

function getDevWebSocketTarget(token: string, pageHostname?: string): string | null {
  return resolveDevWebSocketTarget({
    dev: Boolean(import.meta.env.DEV),
    configuredTarget: import.meta.env.VITE_API_TARGET,
    pageHostname,
    token,
  });
}

/**
 * 外部 Agent（MCP / 命令行）要连的 server 地址：和页面自己的 WebSocket 同一个 host，不带 token，
 * 也不带 `/ws`（CLI / MCP 自己补）。dev 下页面和 server 不同端口，所以要先走 VITE_API_TARGET；
 * 部署后就是页面地址。桌面本机 IPC 模式（页面不经 WebSocket 连 server）返回空串，由界面给占位符。
 */
export function getServerWsUrl(): string {
  if (typeof window === "undefined") return "";
  const pageHostname = window.location.hostname;
  const toWs = (url: URL): string => {
    const protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
    const pathname = url.pathname === "/" ? "" : url.pathname;
    return `${protocol}//${url.host}${pathname}`;
  };
  let customUrl: string | null = null;
  try {
    customUrl =
      new URLSearchParams(window.location.search).get("ws") ?? localStorage.getItem("rpc-websocket-url");
  } catch {
    customUrl = null;
  }
  if (customUrl) {
    try {
      return toWs(new URL(rewriteLoopbackTargetForPageHost(customUrl, pageHostname)));
    } catch {
      // 自定义地址坏了：按普通页面地址算
    }
  }
  const apiTarget = resolveDevApiTarget({
    dev: Boolean(import.meta.env.DEV),
    configuredTarget: import.meta.env.VITE_API_TARGET,
    pageHostname,
  });
  if (apiTarget) return toWs(apiTarget);
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}`;
}

class APIClientImpl {
  private client: TypedClient<RPCMethods, RPCEvents> | null = null;
  private initPromise: Promise<void> | null = null;
  private _transport: "ipc" | "websocket" = "websocket";
  private _baseUrl: string | null = null;
  private wsTransport: WebSocketTransport | null = null;
  private _reconnectCallback: (() => void) | null = null;
  private _reconnectDetected: boolean = false;
  private _connectionStatus: "connected" | "disconnected" = "connected";
  private _connectionListeners: Set<(status: "connected" | "disconnected") => void> = new Set();
  private _pendingDisconnectRejects = new Set<(error: Error) => void>();
  /**
   * 已订阅的 eventType:filter → subscriptionId。rpc-core 对同一 key 的 subscribe 是"替换处理器"而不是追加，
   * 两个模块各订一次同一事件，后一个会把前一个顶掉、unsubscribe 还会把订阅一起拆掉——撞了就在这里喊一声。
   */
  private _subscriptionKeys = new Map<string, string>();
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _reconnectAttempts: number = 0;
  private _maxReconnectAttempts: number = 10;
  private _baseReconnectDelay: number = 3000;
  private _stopped: boolean = false;
  private _reconnectCheckInterval: ReturnType<typeof setInterval> | null = null;

  private createRpcClient<TTransport extends WebSocketTransport | IPCTransport>(
    transport: TTransport,
    timeout = DEFAULT_RPC_CALL_TIMEOUT_MS,
  ): TypedClient<RPCMethods, RPCEvents> {
    return createTypedClient<RPCMethods, RPCEvents>(transport, { timeout });
  }

  private setRpcClients<TTransport extends WebSocketTransport | IPCTransport>(
    transport: TTransport,
  ): void {
    this.client = this.createRpcClient(transport);
  }

  onConnectionChange(listener: (status: "connected" | "disconnected") => void): () => void {
    this._connectionListeners.add(listener);
    return () => {
      this._connectionListeners.delete(listener);
    };
  }

  getConnectionStatus(): "connected" | "disconnected" {
    return this._connectionStatus;
  }

  private setConnectionStatus(status: "connected" | "disconnected"): void {
    if (this._connectionStatus === status) return;
    this._connectionStatus = status;
    this._connectionListeners.forEach((fn) => fn(status));
    if (status === "disconnected") {
      const error = new Error("WebSocket disconnected");
      this._pendingDisconnectRejects.forEach((reject) => reject(error));
      this._pendingDisconnectRejects.clear();
    }
  }

  /** Test-only helper to simulate connection status changes. */
  testSetConnectionStatus(status: "connected" | "disconnected"): void {
    this.setConnectionStatus(status);
  }

  initSyncForDesktop(): void {
    if (this.client) return;

    const ipcTransport = new IPCTransport();
    this._transport = "ipc";
    this._baseUrl = null;
    this.setRpcClients(ipcTransport);
    this.setupElectrobunBridge(ipcTransport);
    useAppStore.getState().addLog("[APIClient] Desktop (IPC) initialized synchronously");
  }

  onReconnect(callback: () => void): void {
    this._reconnectCallback = callback;
  }

  async initialize(): Promise<void> {
    if (this.client && (this._transport === "ipc" || this.wsTransport?.isConnected())) {
      return;
    }

    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const env = this.detectEnvironment();

        if (env === "electrobun" && !isDesktopRemoteMode()) {
          this.initSyncForDesktop();
        } else {
          this._transport = "websocket";
          const wsUrl = this.getWebSocketUrl();
          this.wsTransport = new WebSocketTransport({ url: wsUrl, reconnect: false });
          const WS_CONNECT_TIMEOUT_MS = 5_000;
          await Promise.race([
            this.wsTransport.connect(),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error("WebSocket connect timed out (5s)")),
                WS_CONNECT_TIMEOUT_MS,
              ),
            ),
          ]);
          this.setRpcClients(this.wsTransport);
          this._reconnectDetected = false;
          this._reconnectAttempts = 0;
          this.setupReconnectDetection();

          const wsUrlObj = new URL(wsUrl);
          const httpProto = wsUrlObj.protocol === "wss:" ? "https:" : "http:";
          this._baseUrl = `${httpProto}//${wsUrlObj.host}`;

          // 启动时读取持久化代理偏好，并确认服务端代理配置真实可用。
          const defaultProxyPort = wsUrlObj.protocol === "wss:" ? 443 : 80;
          import("./proxy").then(({ tryEnable }) => tryEnable(wsUrlObj.host, defaultProxyPort));
        }
      } catch (e) {
        // 连接失败后必须清掉缓存的 initPromise 并废弃半死的 transport，
        // 否则后续所有 initialize() 都会立刻返回同一个 rejection，
        // 重试逻辑形同虚设，登录重试永远失败只能刷新页面。
        this.initPromise = null;
        try {
          this.wsTransport?.close();
        } catch {
          /* transport already dead */
        }
        this.wsTransport = null;
        throw e;
      }
    })();

    return this.initPromise;
  }

  private setupReconnectDetection(): void {
    if (!this.wsTransport) return;

    const transport = this.wsTransport;
    let wasConnected = transport.isConnected();

    if (this._reconnectCheckInterval) {
      clearInterval(this._reconnectCheckInterval);
    }

    this._reconnectCheckInterval = setInterval(() => {
      if (!this.wsTransport || this.wsTransport !== transport) {
        clearInterval(this._reconnectCheckInterval as ReturnType<typeof setInterval>);
        this._reconnectCheckInterval = null;
        return;
      }

      const connected = transport.isConnected();

      if (wasConnected && !connected) {
        this._reconnectDetected = true;
        this.setConnectionStatus("disconnected");
        this._scheduleReconnect();
      }

      if (!wasConnected && connected && this._reconnectDetected) {
        this._reconnectDetected = false;
        this.setRpcClients(transport);
        this.initPromise = null;
        this._reconnectAttempts = 0;
        this.setConnectionStatus("connected");
        this._reconnectCallback?.();
      }

      wasConnected = connected;
    }, 2000);
  }

  private _scheduleReconnect(): void {
    if (this._stopped) return;
    if (this._reconnectTimer) return;

    const token = resolveAuthToken();
    if (!token && this._reconnectAttempts >= 3) {
      this.setConnectionStatus("disconnected");
      return;
    }
    if (this._reconnectAttempts >= this._maxReconnectAttempts) {
      this.setConnectionStatus("disconnected");
      return;
    }

    const delay = Math.min(this._baseReconnectDelay * Math.pow(2, this._reconnectAttempts), 30000);

    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      this._reconnectAttempts++;

      try {
        const freshUrl = this.getWebSocketUrl();
        const freshToken = resolveAuthToken();

        if (!freshToken) {
          this.setConnectionStatus("disconnected");
          return;
        }

        if (this.wsTransport) {
          try {
            this.wsTransport.close();
          } catch (e) {
            log.warn("Failed to close transport during reconnect", { error: String(e) });
          }
        }

        this.wsTransport = new WebSocketTransport({ url: freshUrl, reconnect: false });
        const WS_RECONNECT_TIMEOUT_MS = 5_000;
        await Promise.race([
          this.wsTransport.connect(),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("WebSocket reconnect timed out (5s)")),
              WS_RECONNECT_TIMEOUT_MS,
            ),
          ),
        ]);

        this._reconnectAttempts = 0;
        this.setRpcClients(this.wsTransport);
        this.initPromise = null;
        this.setConnectionStatus("connected");
        this.setupReconnectDetection();
        this._reconnectCallback?.();
      } catch (e) {
        log.warn("Reconnect attempt failed", {
          attempt: this._reconnectAttempts,
          error: String(e),
        });
        this._scheduleReconnect();
      }
    }, delay);
  }

  private detectEnvironment(): "electrobun" | "browser" {
    if (typeof window === "undefined") return "browser";
    if (window.__electrobunBunBridge) return "electrobun";
    return "browser";
  }

  private getWebSocketUrl(): string {
    const token = resolveAuthToken();

    if (typeof window === "undefined") {
      return getDevWebSocketTarget(token) ?? appendToken("ws://localhost/ws", token);
    }

    const customUrl =
      new URLSearchParams(window.location.search).get("ws") ??
      localStorage.getItem("rpc-websocket-url");
    if (customUrl) {
      return appendToken(
        rewriteLoopbackTargetForPageHost(customUrl, window.location.hostname),
        token,
      );
    }

    const devTarget = getDevWebSocketTarget(token, window.location.hostname);
    if (devTarget) {
      return devTarget;
    }

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${window.location.host}/ws?token=${token}`;
  }

  /**
   * 桌面端 IPC 桥接（RPC 走本机回环 socket，见 desktop-ipc-socket.ts）：
   * - Bun ↔ Browser: 本机回环 WebSocket（bun 在 dom-ready 时经 executeJavascript 送来端口和 token）
   * - 兜底：Bun → Browser 通过 executeJavascript 调用 window.__piAgentIPC()，
   *   Browser → Bun 通过 __electrobunBunBridge.postMessage 发送 Electrobun 消息格式
   */
  private setupElectrobunBridge(ipcTransport: IPCTransport): void {
    if (typeof window === "undefined") return;

    const win = window;
    const bridge = win.__electrobunBunBridge;

    // 1. 兜底接收函数：socket 接上之前、以及 socket 断开之后，Bun 通过 executeJavascript 调它
    win.__piAgentIPC = (msg: unknown) => {
      ipcTransport.simulateMessage(msg);
    };

    if (!bridge) return;

    // 2. 覆写 send：先等 socket（启动那一串请求不走原生桥），等不到或断了就走旧桥
    const link = createDesktopIpcLink({
      onMessage: (frame) => ipcTransport.simulateMessage(frame),
      sendOverBridge: (message) => {
        // 包装成 Electrobun message packet，bun 端 defineRPC 注册了 "rpc-message" handler
        const electrobunPacket = {
          type: "message",
          id: "rpc-message",
          payload: JSON.stringify(message),
        };
        bridge.postMessage(JSON.stringify(electrobunPacket));
      },
    });
    link.expectSocket(pageExpectsDesktopIpcSocket(win.location));
    win.__piAgentIPCConnect = (port: number, token: string) => link.connect(port, token);
    ipcTransport.send = (message: unknown) => link.send(message);
  }

  getTransport(): "ipc" | "websocket" {
    return this._transport;
  }

  /** Web 端 HTTP 基础 URL（如 http://localhost:3100），桌面端返回 null */
  getBaseUrl(): string | null {
    return this._baseUrl;
  }

  /** 获取当前 auth token（用于需要直接调 HTTP 的场景） */
  getAuthToken(): string {
    return resolveAuthToken();
  }

  async call<K extends keyof RPCMethods>(
    method: K,
    params: MethodParams<RPCMethods, K>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<MethodResult<RPCMethods, K>> {
    await this.initialize();
    if (options?.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    this.debugLog("call", method as string, params);
    try {
      if (!this.client) throw new Error("Client not initialized");
      const timeoutMs =
        options?.timeoutMs ??
        (LONG_RUNNING_RPC_METHODS.has(method) ? LONG_RPC_CALL_TIMEOUT_MS : undefined);
      const callPromise = this.client.call(
        method,
        params,
        timeoutMs !== undefined ? { timeoutMs } : undefined,
      );

      // Race the RPC call against a disconnect signal so that pending
      // calls reject immediately when the WebSocket drops, instead of
      // waiting for the 60s RPC timeout. This prevents loading spinners
      // from getting stuck for a full minute on network issues.
      let disconnectReject!: (error: Error) => void;
      const disconnectPromise = new Promise<never>((_, reject) => {
        disconnectReject = reject;
        if (this._connectionStatus === "disconnected") {
          reject(new Error("WebSocket disconnected"));
          return;
        }
        this._pendingDisconnectRejects.add(reject);
      });

      try {
        const racers: Promise<unknown>[] = [callPromise, disconnectPromise];
        if (options?.signal) {
          racers.push(raceWithAbortSignal(callPromise, options.signal));
        }
        const result = (await Promise.race(racers)) as MethodResult<RPCMethods, K>;
        this.debugLog("response", method as string, result);
        return result;
      } finally {
        this._pendingDisconnectRejects.delete(disconnectReject);
      }
    } catch (err) {
      this.debugLog("response", method as string, {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async subscribe<K extends keyof RPCEvents>(
    eventType: K,
    handler: (payload: EventPayload<RPCEvents[K]>, metadata: EventMetadata<RPCEvents[K]>) => void,
    filter?: Record<string, unknown>,
  ): Promise<string> {
    await this.initialize();
    const wrappedHandler = (
      payload: EventPayload<RPCEvents[K]>,
      metadata: EventMetadata<RPCEvents[K]>,
    ) => {
      this.debugLog("event", eventType as string, payload);
      handler(payload, metadata);
    };
    if (!this.client) throw new Error("Client not initialized");
    const key = `${String(eventType)}:${JSON.stringify(filter ?? {})}`;
    const previous = this._subscriptionKeys.get(key);
    if (previous) {
      log.warn("duplicate event subscription replaces the previous handler", {
        eventType: String(eventType),
        previousSubscriptionId: previous,
      });
    }
    const subscriptionId = await this.client.subscribe(eventType, wrappedHandler, filter);
    this._subscriptionKeys.set(key, subscriptionId);
    return subscriptionId;
  }

  private _debugEnabled = true;

  setDebugEnabled(enabled: boolean) {
    this._debugEnabled = enabled;
  }

  private debugLog(
    direction: "call" | "event" | "response",
    method: string,
    payload: unknown,
  ): void {
    if (!this._debugEnabled) return;
    try {
      useRpcDebugStore.getState().addEntry({
        direction,
        method: direction !== "event" ? method : undefined,
        eventType: direction === "event" ? method : undefined,
        payload,
      });
    } catch (err) {
      log.warn("emit failed", { error: String(err) });
    }
  }

  unsubscribe(subscriptionId: string): void {
    for (const [key, id] of this._subscriptionKeys) {
      if (id === subscriptionId) this._subscriptionKeys.delete(key);
    }
    this.client?.unsubscribe(subscriptionId);
  }

  isConnected(): boolean {
    return this.client !== null;
  }

  close(): void {
    this.client?.close();
  }

  destroy(): void {
    this._stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._reconnectCheckInterval) {
      clearInterval(this._reconnectCheckInterval);
      this._reconnectCheckInterval = null;
    }
    if (this.wsTransport) {
      try {
        this.wsTransport.close();
      } catch (e) {
        log.warn("Failed to close transport during destroy", { error: String(e) });
      }
      this.wsTransport = null;
    }
  }
}

export const apiClient = new APIClientImpl();
export type { APIClientImpl, RPCMethods, RPCEvents };
