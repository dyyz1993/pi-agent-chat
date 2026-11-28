/**
 * 扩展侧桥接传输 —— pi-agent-chat 兼容层（_compat）。
 *
 * 来源背景：fork（@dyyz1993/pi-coding-agent 0.78）的扩展用 pi.registerChannel(name)
 * 拿到 channel，宿主通过 RPC stdout 上的 channel_data 帧调用扩展。上游原装 pi
 * （@earendil-works/pi-coding-agent 1.6.1）没有 channel 系统，app 改为给 CLI
 * 子进程多开一根双工管道（stdio 第 4 根，子进程侧 fd 3），扩展侧用本模块
 * 与宿主交换 JSONL 帧。协议定义见 extensions/_compat/README.md。
 *
 * 设计约束：
 *  - 模块级单例：整个 CLI 进程只开一个 fd 3 读取器（jiti 对同一绝对路径的
 *    import 有模块缓存，多个扩展共享同一实例）；
 *  - 可用性检测：fd 3 存在且是管道/socket 才可用；不可用（例如直接在终端
 *    启动 pi，没经过 app 宿主）时所有操作降级：send 为 no-op、事件永不触发、
 *    invoke/call 以明确错误 reject，只告警一次；
 *  - 对端关闭（EPIPE / read end）后标记 closed，丢弃后续写入，不抛未捕获异常；
 *  - 所有诊断日志有上限（warn once per 类别），写入队列有长度上限，行缓冲有
 *    字节上限，避免失控日志（历史上一个无上限探针 3 分钟写过 267MB 日志）。
 *
 * fork 语义对照（src/core/extensions/channel-manager.ts / rpc-client.ts）：
 *  - raw.send(data)：data 是带 string invokeId 的对象 → reply 帧（宿主按
 *    invokeId 关联请求）；否则 → push 帧。与 fork "所有 channel_data 帧走同一条
 *    线、宿主按 invokeId 区分" 的行为一致；
 *  - 同名重复注册：按"替换处理器"处理（上游在 switch_session / reload 时可能
 *    重新执行扩展工厂），旧处理器清除、pending invoke 拒绝，然后重发 hello。
 */

import { createReadStream, fstatSync, write as fsWrite } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";

const DEFAULT_INVOKE_TIMEOUT_MS = 30_000;
/** 写队列长度上限：超过说明宿主停读了，丢弃写入并告警（防止内存/日志失控）。 */
const MAX_WRITE_QUEUE = 256;
/** 单行（一帧）的字符上限；超过视为协议错乱，直接关闭桥。 */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

/** app → 扩展 帧：调用扩展（data 是 fork 形状载荷 { __call?, invokeId, ...params }）。 */
export interface BridgeCallFrame {
  t: "call";
  /** 宿主侧关联 id（诊断用；reply 以 data.invokeId 关联） */
  id?: string;
  channel: string;
  data: unknown;
}

/** 扩展 → app 帧联合。 */
export type ExtensionOutboundFrame =
  | { t: "reply"; channel: string; data: unknown }
  | { t: "push"; channel: string; data: unknown }
  | { t: "hello"; channels: string[] };

/** 扩展 → app 入站帧联合（app 发来的）。 */
export type ExtensionInboundFrame = BridgeCallFrame;

/**
 * 可注入的 I/O 端点。生产路径由 fd 3 构造；单测用内存流（PassThrough）构造，
 * 不需要 spawn 进程。
 */
export interface BridgeEndpoints {
  /** 入站字节流（已按 utf8 解码；内部按 \n 切帧）。 */
  readStream: () => Readable;
  /** 异步写一段 utf8 文本；回调形式以串行化处理背压。 */
  writeChunk: (chunk: string, callback: (err?: Error | null) => void) => void;
}

interface PendingInvoke {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ChannelEntry {
  name: string;
  handlers: Set<(data: unknown) => void>;
  pendingInvokes: Map<string, PendingInvoke>;
}

/** fork channel-types.ts 的 Channel 形状（扩展侧原始通道）。 */
export interface RawChannel {
  name: string;
  /** @deprecated 请求-响应用 call()，服务端事件用 ServerChannel.emit()。 */
  send: (data: unknown) => void;
  /** @deprecated 类型化请求-响应用 call()。raw onReceive 收到所有帧（含 reply）。 */
  onReceive: (handler: (data: unknown) => void) => () => void;
  invoke: (data: unknown, timeoutMs?: number) => Promise<unknown>;
  call: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
}

type BridgeState = "idle" | "active" | "unavailable" | "closed";
export interface ExtensionBridgeOptions {
  /**
   * 可用性探测覆盖（测试注入用）。缺省探测真实 fd 3：存在且是管道/socket。
   * 单测绝不能走真实 fd 分支（vitest worker 自己持有 fd 3 IPC socket）。
   */
  isHostPipeAvailable?: () => boolean;
}

function hasStringInvokeId(data: unknown): data is Record<string, unknown> & { invokeId: string } {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    typeof (data as Record<string, unknown>).invokeId === "string"
  );
}

/**
 * 扩展侧桥核心。生产代码用 getSharedBridge()（fd 3 单例）；单测可以直接
 * new 一个用内存端点的实例。
 */
export class ExtensionBridge {
  private state: BridgeState = "idle";
  private endpoints: BridgeEndpoints | null = null;
  private channels = new Map<string, ChannelEntry>();
  private closeListeners = new Set<() => void>();
  private writeQueue: string[] = [];
  private writing = false;
  private readBuffer = "";
  private warnedUnavailable = false;
  private warnedUnknownFrame = false;
  private warnedClosedWrite = false;
  private probeAvailability: () => boolean;

  constructor(endpoints?: BridgeEndpoints, options?: ExtensionBridgeOptions) {
    this.probeAvailability =
      options?.isHostPipeAvailable ?? (() => ExtensionBridge.isHostPipeAvailable());
    if (endpoints) {
      this.endpoints = endpoints;
      this.state = "active";
      // 注入端点（单测/内嵌宿主）同样要开读取器；真实 fd3 路径由
      // ensureEndpoints() 在首次使用时开。
      this.startReader();
    }
  }

  /** fd 3 存在且是管道/socket。 */
  static isHostPipeAvailable(fd: number = 3): boolean {
    try {
      const stat = fstatSync(fd);
      return stat.isFIFO() || stat.isSocket();
    } catch {
      return false;
    }
  }

  /** 当前状态（诊断用）。 */
  getState(): BridgeState {
    return this.state;
  }

  /** 已注册的 channel 名（诊断用）。 */
  getChannelNames(): string[] {
    return [...this.channels.keys()];
  }

  private ensureEndpoints(): boolean {
    if (this.state === "active") return true;
    if (this.state !== "idle") return false;
    if (!this.probeAvailability()) {
      this.state = "unavailable";
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        // 只告警一次：TUI 直接启动 pi、没经过 app 宿主时就是这种情况
        console.error(
          "[pi-agent-chat-compat] bridge unavailable (fd 3 is not a host pipe); " +
            "channel/invoke operations degrade to no-ops",
        );
      }
      return false;
    }
    this.endpoints = fdEndpoints(3);
    this.state = "active";
    this.startReader();
    return true;
  }

  private startReader(): void {
    const endpoints = this.endpoints;
    if (!endpoints) return;
    const stream = endpoints.readStream();
    stream.on("data", (chunk: string) => {
      if (this.state !== "active") return;
      this.readBuffer += chunk;
      if (this.readBuffer.length > MAX_LINE_CHARS && !this.readBuffer.includes("\n")) {
        // 单帧超限：协议错乱（宿主不会发这么大的帧），关闭桥自保
        this.markClosed(new Error("bridge frame exceeded size limit"));
        stream.destroy();
        return;
      }
      let newline = this.readBuffer.indexOf("\n");
      while (newline !== -1) {
        let line = this.readBuffer.slice(0, newline);
        this.readBuffer = this.readBuffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line.trim().length > 0) this.handleLine(line);
        newline = this.readBuffer.indexOf("\n");
      }
    });
    stream.on("end", () => this.markClosed(new Error("bridge read stream ended")));
    stream.on("error", (err: Error) => this.markClosed(err));
  }

  private handleLine(line: string): void {
    let frame: ExtensionInboundFrame;
    try {
      frame = JSON.parse(line) as ExtensionInboundFrame;
    } catch {
      if (!this.warnedUnknownFrame) {
        this.warnedUnknownFrame = true;
        console.error("[pi-agent-chat-compat] bridge dropped a non-JSON line (warn once)");
      }
      return;
    }
    // fork handleInbound 语义：宿主发来的所有数据帧（call 调用、push 推送、
    // 以及"宿主对扩展 invoke 的回包"——桥上是 push 帧带 invokeId）都走同一条
    // 分发：先按 invokeId 关联 pendingInvokes，否则交给 onReceive 处理器。
    if (frame && (frame.t === "call" || frame.t === "push") && typeof frame.channel === "string") {
      this.dispatchCall(frame.channel, frame.data);
      return;
    }
    if (!this.warnedUnknownFrame) {
      this.warnedUnknownFrame = true;
      console.error("[pi-agent-chat-compat] bridge received an unknown frame type (warn once)");
    }
  }

  /** fork channel-manager.handleInbound 的语义：pending invoke 先按 invokeId 关联，否则分发到 onReceive 处理器。 */
  private dispatchCall(channel: string, data: unknown): void {
    const entry = this.channels.get(channel);
    if (!entry) return;
    if (hasStringInvokeId(data)) {
      const pending = entry.pendingInvokes.get(data.invokeId);
      if (pending) {
        clearTimeout(pending.timer);
        entry.pendingInvokes.delete(data.invokeId);
        pending.resolve(data);
        return;
      }
    }
    for (const handler of [...entry.handlers]) {
      try {
        handler(data);
      } catch (err: unknown) {
        // fork：一个订阅者的错误不能中断分发
        console.error(
          `[pi-agent-chat-compat] handler error for "${channel}":`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  /** 串行化写入：上一块写完（回调触发）才发下一块，形成天然背压。 */
  private writeFrame(frame: ExtensionOutboundFrame): void {
    if (this.state === "active" && !this.ensureEndpoints()) return;
    if (this.state !== "active") {
      // 不可用/已关闭：丢弃写入，不抛异常
      return;
    }
    if (this.writeQueue.length >= MAX_WRITE_QUEUE) {
      if (!this.warnedClosedWrite) {
        this.warnedClosedWrite = true;
        console.error(
          "[pi-agent-chat-compat] bridge write queue overflow; dropping frames (warn once)",
        );
      }
      return;
    }
    this.writeQueue.push(`${JSON.stringify(frame)}\n`);
    this.flushWriteQueue();
  }

  private flushWriteQueue(): void {
    if (this.writing) return;
    const endpoints = this.endpoints;
    if (!endpoints) return;
    const line = this.writeQueue.shift();
    if (line === undefined) return;
    this.writing = true;
    endpoints.writeChunk(line, (err) => {
      this.writing = false;
      if (err) {
        this.markClosed(err);
        return;
      }
      if (this.writeQueue.length > 0 && this.state === "active") this.flushWriteQueue();
    });
  }

  private markClosed(reason: Error): void {
    if (this.state !== "active") return;
    this.state = "closed";
    console.error(
      `[pi-agent-chat-compat] bridge closed (${reason instanceof Error ? reason.message : String(reason)})`,
    );
    for (const entry of this.channels.values()) {
      for (const [, pending] of entry.pendingInvokes) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`bridge closed: ${reason.message}`));
      }
      entry.pendingInvokes.clear();
    }
    this.writeQueue.length = 0;
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch (err: unknown) {
        console.error(
          "[pi-agent-chat-compat] bridge close listener error:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  /**
   * 桥从 active 关闭（对端关闭 / 协议错乱）时回调一次。UI hub 等状态跟随者用
   * 它把未决请求落定，避免悬挂到超时。仅在 active 后注册才收得到（idle 期间
   * 注册的监听器不会补发）。
   */
  onClosed(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /**
   * fork ChannelManager.registerOrReplace 的语义：同名重复注册替换处理器
   * （上游在 switch_session / reload 时可能重新执行扩展工厂），每次注册后发
   * hello 能力通告。
   */
  registerChannel(name: string): RawChannel {
    let entry = this.channels.get(name);
    if (entry) {
      // 替换：清掉旧处理器（旧 ServerChannel 的 onReceive 随之失效），拒绝旧 pending
      entry.handlers.clear();
      for (const [, pending] of entry.pendingInvokes) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`Channel "${name}" was re-registered`));
      }
      entry.pendingInvokes.clear();
    } else {
      entry = { name, handlers: new Set(), pendingInvokes: new Map() };
      this.channels.set(name, entry);
    }
    this.ensureEndpoints();
    this.writeFrame({ t: "hello", channels: this.getChannelNames() });
    return this.createHandle(entry);
  }

  private createHandle(entry: ChannelEntry): RawChannel {
    const { name } = entry;
    const invokeImpl = (
      data: unknown,
      timeoutMs: number = DEFAULT_INVOKE_TIMEOUT_MS,
    ): Promise<unknown> => {
      if (this.state !== "active" && !this.ensureEndpoints()) {
        return Promise.reject(
          new Error(
            "compat bridge unavailable (fd 3): channel invoke requires the pi-agent-chat app host",
          ),
        );
      }
      return new Promise((resolve, reject) => {
        const invokeId = `inv_${randomUUID().slice(0, 8)}`;
        const timer = setTimeout(() => {
          entry.pendingInvokes.delete(invokeId);
          reject(new Error(`Channel invoke "${name}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        entry.pendingInvokes.set(invokeId, { resolve, reject, timer });
        // 扩展 → 宿主的 invoke：fork 里是带 invokeId 的 channel_data 帧；
        // 桥上以 push 帧承载（宿主的 onReceive 处理器可见，fork 语义一致）。
        this.writeFrame({
          t: "push",
          channel: name,
          data: { ...((data as Record<string, unknown>) ?? {}), invokeId },
        });
      });
    };

    return {
      name,
      send: (data: unknown) => {
        // fork 语义：带 string invokeId 的对象是请求回包（reply），否则是事件推送（push）
        if (hasStringInvokeId(data)) {
          this.writeFrame({ t: "reply", channel: name, data });
        } else {
          this.writeFrame({ t: "push", channel: name, data });
        }
      },
      onReceive: (handler: (data: unknown) => void) => {
        entry.handlers.add(handler);
        return () => {
          entry.handlers.delete(handler);
        };
      },
      invoke: invokeImpl,
      call: (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        const payload = { ...params, __call: method };
        return invokeImpl(payload, timeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS);
      },
    };
  }
}

/** fd 3 的生产端点。 */
function fdEndpoints(fd: number): BridgeEndpoints {
  return {
    readStream: () => createReadStream("", { fd, encoding: "utf8", autoClose: false }),
    writeChunk: (chunk, callback) => {
      fsWrite(fd, chunk, (err) => callback(err ?? null));
    },
  };
}

/** 模块级单例：整个 CLI 进程只开一个 fd 3 读取器。 */
let sharedBridge: ExtensionBridge | null = null;

/**
 * 跨 jiti 实例的共享槽：上游 CLI 对每个 `-e` 入口用独立 jiti 实例加载扩展，
 * 本模块会被复制成多份，模块级变量不共享 —— fd3 读取器和 channel 注册表必须
 * 全进程唯一（每个 hello 是全量替换 app 侧已注册集合，两个实例各自通告会造成
 * 集合只剩最后一个 channel；两个 fd3 读流互相抢帧会丢 reply）。同一进程内
 * globalThis 是唯一可靠的跨实例共享点。
 */
const SHARED_BRIDGE_GLOBAL_KEY = "__pi_agent_chat_compat_shared_bridge__";
const globalBridgeStore = globalThis as typeof globalThis & {
  [SHARED_BRIDGE_GLOBAL_KEY]?: ExtensionBridge | null;
};

function loadSharedBridgeGlobal(): ExtensionBridge | null {
  return globalBridgeStore[SHARED_BRIDGE_GLOBAL_KEY] ?? null;
}

function saveSharedBridgeGlobal(bridge: ExtensionBridge | null): void {
  globalBridgeStore[SHARED_BRIDGE_GLOBAL_KEY] = bridge;
}

export function getSharedBridge(): ExtensionBridge {
  const shared = sharedBridge ?? loadSharedBridgeGlobal();
  if (shared) {
    sharedBridge = shared;
    return shared;
  }
  const created = new ExtensionBridge();
  sharedBridge = created;
  saveSharedBridgeGlobal(created);
  return created;
}

/** 测试用：重置单例。 */
export function resetSharedBridgeForTests(): void {
  sharedBridge = null;
  saveSharedBridgeGlobal(null);
}

/** 测试用：注入内存端点的共享单例（vitest worker 自己也有 fd，不能真碰 fd 3）。 */
export function setSharedBridgeForTests(bridge: ExtensionBridge | null): void {
  sharedBridge = bridge;
  saveSharedBridgeGlobal(bridge);
}
