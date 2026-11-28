/**
 * fork 的类型化 channel —— 原样搬运。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78）
 *   src/core/extensions/channel-types.ts   （Channel 形状 → 见 ../bridge 的 RawChannel）
 *   src/core/extensions/server-channel.ts  （ChannelContract / ServerChannel）
 *   src/core/extensions/client-channel.ts  （ClientChannel）
 *   src/core/extensions/channel-factory.ts （defineChannel / createTypedChannel）
 *
 * 它们只依赖原始 Channel（本包从 bridge.registerChannel() 获得，同形），
 * 因此 fork 扩展里 `createTypedChannel(api.registerChannel("x"))`、
 * `.server.handle(...)`、`.server.emit(...)` 的写法不变。
 *
 * 行为钉住（fork server-channel.ts）：
 *  - handle 的处理器抛错：只打日志、不回包 —— 宿主侧 call 按超时结束；
 *  - 回包形状：{ ...result, invokeId }（result 是数组时包成 { result: [...] }）；
 *  - ClientChannel.on 跳过带 __call / invokeId 的帧。
 */

import type { RawChannel } from "./bridge";

export interface ChannelContract {
  methods?: Record<string, { params: unknown; return: unknown }>;
  events?: Record<string, unknown>;
}

type MethodKeys<T extends ChannelContract> = keyof NonNullable<T["methods"]> & string;

type MethodParams<T extends ChannelContract, K extends MethodKeys<T>> = NonNullable<
  T["methods"]
>[K] extends {
  params: infer P;
}
  ? P
  : unknown;

type MethodReturn<T extends ChannelContract, K extends MethodKeys<T>> = NonNullable<
  T["methods"]
>[K] extends {
  return: infer R;
}
  ? R
  : unknown;

type EventKeys<T extends ChannelContract> = keyof NonNullable<T["events"]> & string;

type EventData<T extends ChannelContract, K extends EventKeys<T>> = NonNullable<T["events"]>[K];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class ServerChannel<T extends ChannelContract = ChannelContract> {
  private raw: RawChannel;
  private methodHandlers = new Map<string, (params: unknown) => unknown>();

  constructor(raw: RawChannel) {
    this.raw = raw;

    this.raw.onReceive((data: unknown) => {
      if (!isRecord(data) || !("__call" in data)) return;

      const method = data.__call as string;
      const handler = this.methodHandlers.get(method);
      if (!handler) {
        console.error(
          `[server-channel] no handler for method "${method}" on channel "${this.raw.name}"`,
        );
        return;
      }

      const { invokeId, ...paramsWithCall } = data;
      delete paramsWithCall.__call;
      let result: unknown;
      try {
        result = handler(paramsWithCall);
      } catch (err: unknown) {
        // fork 行为：同步抛错只打日志、不回包 —— 宿主 call 按超时结束
        console.error(
          `[server-channel] handler error for "${method}":`,
          err instanceof Error ? err.message : String(err),
        );
        return;
      }

      const sendResponse = (res: unknown) => {
        if (!invokeId) return;
        if (Array.isArray(res)) {
          this.raw.send({ result: res, invokeId });
        } else {
          this.raw.send({ ...(isRecord(res) ? res : {}), invokeId });
        }
      };

      if (result instanceof Promise) {
        result.then(sendResponse).catch((err: unknown) => {
          // fork 行为：异步抛错同样只打日志、不回包
          console.error(
            `[server-channel] async handler error for "${method}":`,
            err instanceof Error ? err.message : String(err),
          );
        });
      } else {
        sendResponse(result);
      }
    });
  }

  handle<K extends MethodKeys<T>>(
    method: K,
    fn: (params: MethodParams<T, K>) => MethodReturn<T, K> | Promise<MethodReturn<T, K>>,
  ): void {
    this.methodHandlers.set(method, fn as (params: unknown) => unknown);
  }

  emit<K extends EventKeys<T>>(_event: K, data: EventData<T, K>): void {
    this.raw.send(data);
  }

  get raw_(): RawChannel {
    return this.raw;
  }
}

export type { MethodKeys, MethodParams, MethodReturn, EventKeys, EventData };

const DEFAULT_CALL_TIMEOUT = 30_000;

export class ClientChannel<T extends ChannelContract = ChannelContract> {
  private raw: RawChannel;

  constructor(raw: RawChannel) {
    this.raw = raw;
  }

  call<K extends MethodKeys<T>>(
    method: K,
    params: MethodParams<T, K>,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT,
  ): Promise<MethodReturn<T, K>> {
    return this.raw.call(method, isRecord(params) ? params : {}, timeoutMs) as Promise<
      MethodReturn<T, K>
    >;
  }

  on<K extends EventKeys<T>>(_event: K, handler: (data: EventData<T, K>) => void): () => void {
    return this.raw.onReceive((data: unknown) => {
      const msg = isRecord(data) ? data : undefined;
      // RPC requests have __call, RPC responses have invokeId — skip both
      if (msg && ("__call" in msg || "invokeId" in msg)) return;
      handler(data as EventData<T, K>);
    });
  }

  get raw_(): RawChannel {
    return this.raw;
  }
}

export interface TypedChannel<T extends ChannelContract = ChannelContract> {
  server: ServerChannel<T>;
  client: ClientChannel<T>;
}

export function defineChannel<T extends ChannelContract>(): {
  create(raw: RawChannel): TypedChannel<T>;
} {
  return {
    create(raw: RawChannel): TypedChannel<T> {
      return {
        server: new ServerChannel<T>(raw),
        client: new ClientChannel<T>(raw),
      };
    },
  };
}

export function createTypedChannel<T extends ChannelContract>(raw: RawChannel): TypedChannel<T> {
  return {
    server: new ServerChannel<T>(raw),
    client: new ClientChannel<T>(raw),
  };
}
