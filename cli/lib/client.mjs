/**
 * 连接层：把 @dyyz1993/rpc-core 的 RPCClient + WebSocketTransport 包一层。
 *
 * 已实测（2026-11-30，Node 25）：rpc-core 按包名 ESM import 在 Node 下可用，transport 用全局 WebSocket
 * （Node 22+ 自带）。这里补四件事：
 *   1. 鉴权 token 只经 env（PI_CHAT_TOKEN）→ URL query；永不进日志 / 报错；
 *   2. **重连由我们管**：rpc-core 的 transport 重连后不会重发 subscribe，而 server 没有事件重放——
 *      所以关掉它的自动重连，断开后由这里退避重连 → 重新订阅 → 通知上层重拉历史；
 *   3. 订阅集中管理（同一 eventType+filter 只登记一次）：rpc-core 对同 key 的 subscribe 是替换处理器，
 *      多个监听器共享一次订阅时得自己分发；EventHandler 收到的是整个事件帧（payload 在 .payload 里）；
 *   4. 连接状态变化的通知。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_URL = "ws://127.0.0.1:3100";

/** 连接配置：显式参数 > env > 默认。 */
export function resolveConfig({ url, token } = {}) {
  const resolvedUrl = url ?? process.env.PI_CHAT_URL ?? DEFAULT_URL;
  const resolvedToken = token ?? process.env.PI_CHAT_TOKEN ?? "";
  return { url: resolvedUrl, token: resolvedToken };
}

/** ws(s)://host:port → ws(s)://host:port/ws?token=…（已带路径的不重复加 /ws）。 */
export function buildWsUrl(baseUrl, token) {
  const parsed = new URL(baseUrl);
  if (!parsed.pathname || parsed.pathname === "/" || parsed.pathname === "")
    parsed.pathname = "/ws";
  if (token) parsed.searchParams.set("token", token);
  return parsed.toString();
}

/** 给人看的 URL（脱敏：去掉 query，token 在 query 里）。 */
export function redactUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "<invalid url>";
  }
}

export class ConnectionError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message);
    this.name = "ConnectionError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

const DEFAULT_RECONNECT = {
  attempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
};

export class PiConnection {
  constructor({
    url,
    token,
    reconnect = {},
    callTimeoutMs = 120_000,
    log = () => {},
    loadRpcCore,
    /** 连接失败后探测"server 是否在跑"的函数（默认发一次 HTTP GET）；测试可注入 */
    httpProbe = probeHttpAlive,
  }) {
    this.wsUrl = buildWsUrl(url, token);
    this.reconnect = { ...DEFAULT_RECONNECT, ...reconnect };
    this.callTimeoutMs = callTimeoutMs;
    this.log = log;
    this._load = loadRpcCore ?? defaultLoadRpcCore;
    this._probe = httpProbe;
    this.client = null;
    this.status = "disconnected";
    this.statusListeners = new Set();
    /** eventType → [{ handler, filter }] */
    this.eventListeners = new Map();
    /** 调用方主动 close 后不再重连 */
    this.closed = false;
  }

  onStatus(listener) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  _setStatus(status, extra) {
    // 同状态不重复通知；带 extra（重连的第几次尝试）的照发
    if (this.status === status && extra === undefined) return;
    this.status = status;
    for (const listener of [...this.statusListeners]) {
      try {
        listener(status, extra);
      } catch {
        /* 监听器异常不影响连接 */
      }
    }
  }

  /** 监听某类 WS 事件（eventType 是 server 的 RPCEvents 名）。filter 按 payload/metadata 部分匹配。 */
  onEvent(eventType, handler, filter = {}) {
    const list = this.eventListeners.get(eventType) ?? [];
    list.push({ handler, filter });
    this.eventListeners.set(eventType, list);
    if (this.client) this._subscribeOne(eventType, filter);
    return () => {
      const current = this.eventListeners.get(eventType) ?? [];
      this.eventListeners.set(
        eventType,
        current.filter((entry) => entry.handler !== handler),
      );
    };
  }

  /** 便捷：只监听某个会话的 agent.event。handler 收到 (agentEvent, payload)。 */
  onAgentEvent(sessionId, handler) {
    return this.onEvent(
      "agent.event",
      (payload, metadata) => handler(payload?.event ?? payload, payload, metadata),
      sessionId ? { sessionId } : {},
    );
  }

  _subscribeOne(eventType, filter) {
    const key = subscriptionKey(eventType, filter);
    if (this._subscriptions?.some((s) => s.key === key)) return;
    // rpc-core 的 EventHandler 收到的是**整个事件帧** { type:"event", eventType, payload, metadata }；
    // 同一 eventType+filter 再 subscribe 是"替换处理器"——所以这里每个 key 只订阅一次，自己分发。
    this._subscriptions.push({
      key,
      id: this.client.subscribe(
        eventType,
        (rpcEvent) => {
          const payload = rpcEvent?.payload;
          const metadata = rpcEvent?.metadata;
          const list = this.eventListeners.get(eventType) ?? [];
          for (const { handler, filter: entryFilter } of list) {
            if (!matchesFilter(payload, metadata, entryFilter)) continue;
            try {
              handler(payload, metadata);
            } catch (error) {
              this.log("event handler error:", error?.message ?? String(error));
            }
          }
        },
        filter,
      ),
    });
  }

  /** 连接（含断线后的自动重连）。首次失败抛 ConnectionError；重连失败按 attempts 退避。 */
  async connect() {
    if (this.client) return this.client;
    this.closed = false;
    try {
      await this._connectOnce();
    } catch (error) {
      this._setStatus("disconnected");
      throw error;
    }
    this._armAutoReconnect();
    return this.client;
  }

  async _connectOnce() {
    let core;
    try {
      core = await this._load();
    } catch (error) {
      throw new ConnectionError(
        `加载 @dyyz1993/rpc-core 失败（CLI 要在仓库 checkout 里跑，且 Node ≥ 22）：${describeError(error)}`,
        { code: "rpc_core_unavailable", cause: error },
      );
    }
    const transport = new core.WebSocketTransport({ url: this.wsUrl, reconnect: false });
    const client = new core.RPCClient({ transport, timeout: this.callTimeoutMs });
    try {
      await transport.connect();
    } catch (error) {
      const message = describeError(error);
      // Node 自带的 WebSocket 对非 101 的升级只报 "Received network error or non-101 status code"，
      // 看不出 401：探一次 HTTP——server 应答了（任何状态码）却连不上 WS，就是 token 不对
      let alive = false;
      try {
        alive = await this._probe(this.wsUrl);
      } catch {
        alive = false;
      }
      const unauthorized = alive || /401|unauthorized|forbidden/i.test(message);
      throw new ConnectionError(
        unauthorized
          ? "app server 拒绝了连接：PI_CHAT_TOKEN 与 server 的 AUTH_TOKEN（或 TOKEN_USERS 里的一项）不一致。"
          : `连不上 app server（${redactUrl(this.wsUrl)}）：server 没起来？用 bun run dev:web 启动，或用 --url / PI_CHAT_URL 指向别处。`,
        { code: unauthorized ? "unauthorized" : "refused", cause: error },
      );
    }
    this._core = core;
    this._transport = transport;
    this.client = client;
    this._subscriptions = [];
    transport.onDisconnect(() => {
      if (this.client !== client) return; // 旧的连接对象
      this.client = null;
      this._subscriptions = [];
      this._setStatus("disconnected");
      if (!this.closed) this._armAutoReconnect();
    });
    this._resubscribeAll();
    this._setStatus("connected");
    return client;
  }

  _resubscribeAll() {
    for (const [eventType, list] of this.eventListeners) {
      for (const { filter } of list) this._subscribeOne(eventType, filter);
    }
  }

  _armAutoReconnect() {
    if (this.closed || this._reconnectTimer || this.client) return;
    const { attempts, baseDelayMs, maxDelayMs } = this.reconnect;
    let attempt = 0;
    const tick = async () => {
      this._reconnectTimer = null;
      if (this.closed || this.client) return;
      attempt += 1;
      this._setStatus("reconnecting", { attempt, attempts });
      try {
        await this._connectOnce();
        // 新连接：订阅已在 _connectOnce 里重发；通知上层重拉历史（server 无事件重放）
        for (const listener of [...this.statusListeners]) {
          try {
            listener("reconnected", { attempt });
          } catch {
            /* ignore */
          }
        }
        return;
      } catch (error) {
        this.log("reconnect failed:", describeError(error));
      }
      if (attempt >= attempts) {
        this._setStatus("failed", { attempts });
        return;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      this._reconnectTimer = setTimeout(tick, delay);
    };
    this._reconnectTimer = setTimeout(tick, baseDelayMs);
  }

  call(method, params, options) {
    if (!this.client) {
      return Promise.reject(
        new ConnectionError("未连接到 app server（正在重连？稍后再试）", { code: "not_connected" }),
      );
    }
    return this.client.call(method, params, options).catch((error) => {
      // rpc-core 把 server 回的错误码丢了（只留 message）。归属闸门的拒绝文案是固定的
      // "Forbidden: …"（ws-handler 回 403）：按文案把 code 补回去，调用方能区分"无权"和普通失败
      if (error instanceof Error && error.code === undefined && /^Forbidden:/i.test(error.message))
        error.code = 403;
      throw error;
    });
  }

  /** 等到已连接（重连期间调用会挂起直到连上或失败）。 */
  async whenConnected(timeoutMs = 15_000) {
    if (this.client) return;
    const deadline = Date.now() + timeoutMs;
    while (!this.client && Date.now() < deadline && this.status !== "failed") {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!this.client) throw new ConnectionError("等待重连超时", { code: "not_connected" });
  }

  close() {
    this.closed = true;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    try {
      this.client?.close();
    } catch {
      /* ignore */
    }
    this.client = null;
    this._subscriptions = [];
    this._setStatus("disconnected");
  }
}

function subscriptionKey(eventType, filter) {
  return `${eventType}:${stableStringify(filter ?? {})}`;
}

function stableStringify(value) {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function matchesFilter(payload, metadata, filter) {
  if (!filter || Object.keys(filter).length === 0) return true;
  const source = { ...(metadata ?? {}), ...(payload ?? {}) };
  return Object.entries(filter).every(([key, value]) => source[key] === value);
}

function describeError(error) {
  return error?.message ?? String(error);
}

/** 对 ws(s):// 地址对应的 http(s):// 根路径发一次 GET：有任何响应就算 server 活着。 */
export async function probeHttpAlive(wsUrl) {
  const parsed = new URL(wsUrl);
  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  parsed.pathname = "/";
  parsed.search = "";
  parsed.hash = "";
  await fetch(parsed.toString(), { signal: AbortSignal.timeout(2_000) });
  return true;
}

/**
 * 加载 rpc-core（app 的依赖）。必须按**包名**动态 import：走 exports 的 `import` 条件落到 dist/index.js。
 * 别用 createRequire().resolve() 再 import 路径——require 条件解析到 src/index.ts，
 * Node 20~25 都拒绝对 node_modules 下的 .ts 做类型剥离（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING /
 * ERR_UNKNOWN_FILE_EXTENSION，2026-11-30 实测）。transport 用全局 WebSocket，所以要 Node ≥ 22。
 */
export function defaultLoadRpcCore() {
  return import("@dyyz1993/rpc-core");
}

/** 从 CLI 文件位置向上找仓库根（有 package.json 且 name 是 pi-agent-chat）。 */
export function findRepoRoot(start = import.meta.url) {
  let dir = dirname(fileURLToPath(start));
  for (let i = 0; i < 12; i += 1) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (pkg.name === "pi-agent-chat") return dir;
      } catch {
        /* 不是合法 package.json，继续向上 */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

/** app 的版本号（仓库根 package.json 的 version）；拿不到给 "unknown"。 */
export function readAppVersion(start = import.meta.url) {
  try {
    const pkg = JSON.parse(readFileSync(join(findRepoRoot(start), "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}
