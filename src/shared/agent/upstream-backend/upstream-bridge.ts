/**
 * app 侧桥接 —— UpstreamRpcClient 与扩展侧 `_compat/bridge.ts` 之间的帧层。
 *
 * 协议（与 extensions/_compat/README.md 一致，JSONL over fd 3 双工管道）：
 *  - app → 扩展：`{ t: "call", id, channel, data }`，data 是 fork 形状载荷
 *    `{ __call?, invokeId, ...params }`；
 *  - 扩展 → app：`{ t: "reply", channel, data }`（data 带 invokeId）、
 *    `{ t: "push", channel, data }`、`{ t: "hello", channels }`。
 *
 * 关联规则（fork 语义，src/modes/rpc/rpc-client.ts 的 channel 实现）：
 *  - call/invoke 以 data.invokeId 关联；reply 帧与"带匹配 invokeId 的 push 帧"
 *    都能命中 pending（扩展发起的 invoke 回包走 push）；
 *  - onReceive 处理器收到该 channel 的所有 reply+push 帧（fork 一致）；
 *  - 处理器抛错只打日志，不中断分发。
 *
 * I/O 通过注入：writeLine 由持有管道的一侧提供；入站行用 handleLine/handleData
 * 喂进来，纯逻辑可单测（内存流对接，不 spawn 进程）。
 */

import { randomUUID } from "node:crypto";
import { createLogger } from "../../lib/logger";

const log = createLogger("upstream-client");

const DEFAULT_CALL_TIMEOUT_MS = 30_000;

/** 扩展 → app 的帧。 */
export type BridgeDownstreamFrame =
  | { t: "reply"; channel: string; data: unknown }
  | { t: "push"; channel: string; data: unknown }
  | { t: "hello"; channels: string[] };

export function isBridgeDownstreamFrame(value: unknown): value is BridgeDownstreamFrame {
  if (typeof value !== "object" || value === null) return false;
  const t = (value as { t?: unknown }).t;
  if (t === "hello") return Array.isArray((value as { channels?: unknown }).channels);
  if (t === "reply" || t === "push") {
    return typeof (value as { channel?: unknown }).channel === "string";
  }
  return false;
}

interface PendingBridgeCall {
  channel: string;
  invokeId: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 桥的传输面：宿主侧管道（可写 + 可挂 data/close 监听）。 */
export interface BridgeTransport {
  write(chunk: string): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface UpstreamBridgeOptions {
  /** 调用超时缺省（fork DEFAULT_CALL_TIMEOUT 同值）。 */
  defaultTimeoutMs?: number;
  /** 桥关闭（CLI 退出 / 传输 close）时回调一次（UI 来源记账清理等）。 */
  onClose?: (reason: string) => void;
}

export class UpstreamBridge {
  private seq = 0;
  private closed = false;
  private registered = new Set<string>();
  private pending = new Map<string, PendingBridgeCall>();
  private pushHandlers = new Map<string, Set<(data: unknown) => void>>();
  /** 等某个 channel 的 hello（进程冷起时扩展还在加载，channel 是异步长出来的） */
  private channelWaiters: Array<{
    name: string;
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private readonly defaultTimeoutMs: number;
  private readonly onCloseCallback: ((reason: string) => void) | null;
  private write: (line: string) => void;
  private lineBuffer = "";

  constructor(transport: BridgeTransport | null, options?: UpstreamBridgeOptions) {
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.onCloseCallback = options?.onClose ?? null;
    if (transport) {
      transport.on("data", (...args: unknown[]) => {
        const chunk = args[0];
        if (typeof chunk === "string") {
          this.handleData(chunk);
        } else if (Buffer.isBuffer(chunk)) {
          this.handleData(chunk.toString("utf8"));
        }
      });
      transport.on("close", () => this.close("bridge transport closed"));
      transport.on("error", () => {
        // 写入错误由底层 write 的 try/catch 上报；这里防止未处理 error 事件
      });
      this.write = (line: string) => {
        transport.write(line);
      };
    } else {
      this.write = () => {};
    }
  }

  /** 喂一段（可能多行、可能截断的）入站文本。 */
  handleData(chunk: string): void {
    this.lineBuffer += chunk;
    let newline = this.lineBuffer.indexOf("\n");
    while (newline !== -1) {
      let line = this.lineBuffer.slice(0, newline);
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length > 0) this.handleLine(line);
      newline = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line: string): void {
    let frame: BridgeDownstreamFrame;
    try {
      frame = JSON.parse(line) as BridgeDownstreamFrame;
    } catch {
      log.debug("bridge dropped a non-JSON line", { line: line.slice(0, 120) });
      return;
    }
    if (!isBridgeDownstreamFrame(frame)) {
      log.debug("bridge dropped an unknown frame", { t: (frame as { t?: unknown }).t });
      return;
    }
    if (frame.t === "hello") {
      this.registered = new Set(frame.channels.filter((name) => typeof name === "string"));
      log.info("bridge hello", { channels: [...this.registered] });
      // 等这个 channel 的人现在可以走了；别的继续等下一轮 hello（扩展可能分批通告）
      if (this.channelWaiters.length > 0) {
        const stillWaiting = this.channelWaiters.filter((waiter) => {
          if (!this.registered.has(waiter.name)) return true;
          clearTimeout(waiter.timer);
          waiter.resolve(true);
          return false;
        });
        this.channelWaiters = stillWaiting;
      }
      return;
    }
    this.dispatchData(frame.channel, frame.data);
  }

  /** fork 语义：reply/push 都先尝试关联 pending invoke，再全量分发 onReceive。 */
  private dispatchData(channel: string, data: unknown): void {
    if (
      typeof data === "object" &&
      data !== null &&
      typeof (data as { invokeId?: unknown }).invokeId === "string"
    ) {
      const invokeId = (data as { invokeId: string }).invokeId;
      const entry = this.pending.get(invokeId);
      if (entry && entry.channel === channel) {
        clearTimeout(entry.timer);
        this.pending.delete(invokeId);
        entry.resolve(data);
        // fork：回包同时进 onReceive 分发（ClientChannel 自己过滤 invokeId）
      }
    }
    const handlers = this.pushHandlers.get(channel);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try {
        handler(data);
      } catch (err: unknown) {
        log.warn("bridge push handler error", {
          channel,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  /** hello 通告的已注册 channel 集合（页面刷新后进程存活期间可恢复读取）。 */
  getRegisteredChannels(): string[] {
    return [...this.registered];
  }

  hasChannel(name: string): boolean {
    return this.registered.has(name);
  }

  /**
   * 等某个 channel 经 hello 注册上来（进程冷起时 `_host` 等扩展还在加载）。
   * 已注册立即 true；桥先关了或超时 → false。调用方据此决定是"还没好"还是"没这个扩展"。
   */
  waitForChannel(name: string, timeoutMs = 15_000): Promise<boolean> {
    if (this.registered.has(name)) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const waiter = {
        name,
        resolve: (ok: boolean) => resolve(ok),
        timer: setTimeout(() => {
          this.channelWaiters = this.channelWaiters.filter((w) => w !== waiter);
          resolve(this.registered.has(name));
        }, timeoutMs),
      };
      this.channelWaiters.push(waiter);
    });
  }

  private invokeRaw(
    channel: string,
    data: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closed) {
      throw new Error(`upstream backend: channel ${channel} not available (bridge closed)`);
    }
    const invokeId = `inv_${randomUUID().slice(0, 8)}`;
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;
    this.seq += 1;
    const frame = {
      t: "call",
      id: `bridge-${this.seq}:${channel}`,
      channel,
      data: { ...data, invokeId },
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(invokeId);
        reject(new Error(`Channel invoke "${channel}" timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      this.pending.set(invokeId, { channel, invokeId, resolve, reject, timer });
      try {
        this.write(`${JSON.stringify(frame)}\n`);
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pending.delete(invokeId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * 宿主调用扩展方法（fork channel.call 语义）。channel 未经 hello 注册时以
   * 明确错误拒绝（文案含 `channel <name> not available`）。
   */
  call(
    channel: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!this.registered.has(channel)) {
      return Promise.reject(
        new Error(
          `upstream backend: channel ${channel} not available (channel ${channel} not registered by any loaded extension)`,
        ),
      );
    }
    return this.invokeRaw(channel, { ...params, __call: method }, timeoutMs);
  }

  /** 宿主向扩展发 invoke（fork channel.invoke 语义；不带 __call）。 */
  invoke(channel: string, data: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.registered.has(channel)) {
      return Promise.reject(
        new Error(
          `upstream backend: channel ${channel} not available (channel ${channel} not registered by any loaded extension)`,
        ),
      );
    }
    const record =
      typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : { value: data };
    return this.invokeRaw(channel, record, timeoutMs);
  }

  /** 宿主 → 扩展单向推送（fork channel.send 语义；不校验注册）。 */
  send(channel: string, data: unknown): void {
    if (this.closed) return;
    const frame = { t: "push", channel, data };
    try {
      this.write(`${JSON.stringify(frame)}\n`);
    } catch (err: unknown) {
      log.debug("bridge send failed", {
        channel,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 注册 push 处理器（收到该 channel 的所有 reply+push 帧），返回退订函数。 */
  onReceive(channel: string, handler: (data: unknown) => void): () => void {
    let handlers = this.pushHandlers.get(channel);
    if (!handlers) {
      handlers = new Set();
      this.pushHandlers.set(channel, handlers);
    }
    handlers.add(handler);
    return () => {
      const current = this.pushHandlers.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.pushHandlers.delete(channel);
    };
  }

  /** CLI 退出 / 桥关闭：拒绝所有 pending、清空处理器与注册集合。 */
  close(reason = "bridge closed"): void {
    if (this.closed) return;
    this.closed = true;
    const error = new Error(`upstream backend: ${reason}`);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.pushHandlers.clear();
    this.registered.clear();
    for (const waiter of this.channelWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.channelWaiters = [];
    try {
      this.onCloseCallback?.(reason);
    } catch {
      // 关闭回调不影响关闭流程
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}
