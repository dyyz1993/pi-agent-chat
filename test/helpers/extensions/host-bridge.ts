/**
 * 内存桥宿主（仅测试用）—— 把 fd3 桥的两端都留在进程内，单元测试借此驱动
 * 迁移后的 fork 扩展（extensions/file-*）的 channel handler，不碰真实 fd 3
 * （vitest worker 自己持有 fd 3 IPC socket，绝不能真读写）。
 *
 * 帧协议见 extensions/_compat/README.md：
 *   宿主 → 扩展：{ t: "call", id, channel, data: { __call, invokeId, ...params } }
 *   扩展 → 宿主：{ t: "reply", channel, data: { ...result, invokeId } } / push / hello
 *
 * call() 的返回值处理与 fork 测试的 mock channel `_invokeAsync` 一致：
 * 去掉 invokeId；若回包是数组包装（{ result: [...] }）则解包返回数组本身。
 */
import { PassThrough } from "node:stream";

import { ExtensionBridge, setSharedBridgeForTests } from "../../../extensions/_compat/bridge";

export interface HostBridgeHandle {
  bridge: ExtensionBridge;
  /** 宿主调用扩展 channel 方法（等待 reply 帧，按 invokeId 关联）。 */
  call<T = unknown>(
    channel: string,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  /** 宿主向扩展推送一帧（走 call 分发语义：invokeId 关联优先，否则进 onReceive）。 */
  push(channel: string, data: unknown): void;
  /** 扩展发来的 push 帧（事件推送，无 invokeId）。 */
  readonly outboundPushes: Array<{ channel: string; data: Record<string, unknown> }>;
  /** 已通告的 channel 名（hello 帧内容，最后一次为准）。 */
  announcedChannels: string[];
}

export function createHostBridge(): HostBridgeHandle {
  const inbound = new PassThrough({ encoding: "utf8" });
  const handle: HostBridgeHandle = {
    bridge: null as unknown as ExtensionBridge,
    call: async () => undefined,
    push: () => {},
    outboundPushes: [],
    announcedChannels: [],
  };
  let callCounter = 0;
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; timer: ReturnType<typeof setTimeout> }
  >();

  const bridge = new ExtensionBridge(
    {
      readStream: () => inbound,
      writeChunk: (chunk, callback) => {
        // 扩展 → 宿主：逐帧解析 reply / push / hello
        for (const line of chunk.split("\n")) {
          if (!line.trim()) continue;
          try {
            const frame = JSON.parse(line) as {
              t?: string;
              channel?: string;
              channels?: string[];
              data?: Record<string, unknown>;
            };
            if (frame.t === "hello" && Array.isArray(frame.channels)) {
              handle.announcedChannels = frame.channels;
            } else if ((frame.t === "reply" || frame.t === "push") && frame.data) {
              const invokeId = frame.data.invokeId;
              if (typeof invokeId === "string" && pending.has(invokeId)) {
                const p = pending.get(invokeId)!;
                clearTimeout(p.timer);
                pending.delete(invokeId);
                p.resolve(frame.data);
              } else if (frame.t === "push") {
                handle.outboundPushes.push({ channel: frame.channel ?? "", data: frame.data });
              }
            }
          } catch {
            // 非 JSON 行：测试宿主直接忽略
          }
        }
        callback(null);
      },
    },
    // 注入端点即 active，不需要 fd 3 探测；显式关掉探测兜底。
    { isHostPipeAvailable: () => true },
  );
  handle.bridge = bridge;

  handle.call = <T>(
    channel: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5_000,
  ) => {
    const invokeId = `host-${++callCounter}`;
    const frame = JSON.stringify({
      t: "call",
      id: invokeId,
      channel,
      data: { __call: method, invokeId, ...params },
    });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(invokeId);
        reject(new Error(`Method ${method} timeout`));
      }, timeoutMs);
      pending.set(invokeId, {
        resolve: (data) => {
          const record = data as Record<string, unknown>;
          const { invokeId: _dropped, result: arrResult, ...rest } = record;
          void _dropped;
          resolve((arrResult !== undefined ? arrResult : rest) as T);
        },
        timer,
      });
      inbound.write(`${frame}\n`);
    });
  };

  handle.push = (channel: string, data: unknown) => {
    inbound.write(`${JSON.stringify({ t: "push", channel, data })}\n`);
  };

  // 注入共享桥：迁移后的扩展工厂经 compat api.registerChannel 拿到这个实例。
  setSharedBridgeForTests(bridge);
  return handle;
}

/** afterEach 调用：断开共享桥并清掉注入。 */
export function teardownHostBridge(): void {
  setSharedBridgeForTests(null);
}
