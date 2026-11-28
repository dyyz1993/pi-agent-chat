/**
 * fork runner 的 idempotent registerChannel 的进程级等价物。
 *
 * 来源（fork 语义）：pi-momo-fork packages/coding-agent
 *   src/core/extensions/runner.ts  createIdempotentRegisterChannel() —— 同一
 *   runner 内同名 registerChannel 返回同一个 channel（resolvedChannels 缓存）。
 *
 * 为什么需要：上游兼容层按 jiti 副本加载扩展（每份扩展一个 jiti 实例、
 * moduleCache: false），_compat 的桥是进程级单例，但 `registerChannel` 的
 * "同名替换处理器"语义意味着第二个调用者会清掉第一个调用者刚注册的
 * ServerChannel 处理器。coordinator 与 subagent-v2 两个扩展共享名为
 * "coordinator" 的 channel（fork 里靠 resolvedChannels 拿到同一个 channel），
 * 模块级缓存在 jiti 副本间不共享，所以挂在 globalThis（进程级单例，与
 * bridge.ts / ui.ts 的共享槽同一模式）。
 *
 * 两个入口：
 *  - registerPrimaryChannel(name)：channel 的"服务端属主"（coordinator 扩展
 *    之于 coordinator channel）。每次工厂执行都走 bridge.registerChannel
 *    （替换处理器 + 拒绝 pending + 重发 hello）——reload / switch_session 重新
 *    执行工厂时旧处理器被替换，与 fork 整个 runner（连同 ChannelManager）替换
 *    等价；缓存更新为新 handle。
 *  - attachChannel(name)：共用方（subagent-v2 之于 coordinator channel，只用
 *    client 侧）。已存在时原样复用、绝不清属主的处理器；不存在时（该扩展单独
 *    加载，fork 语义同样是首次注册）自建并登记。
 *
 * 两种装载顺序都成立：handle 替换后，旧 handle 与新 handle 背后是同一个
 * bridge entry（registerChannel 只清 handlers，entry 与 pendingInvokes 表
 * 不变），因此 attach 持有的旧 handle 的 invoke/send/onReceive 仍然工作。
 */

import { getSharedBridge, type RawChannel } from "../_compat/index.ts";

const REGISTRY_GLOBAL_KEY = "__pi_agent_chat_compat_shared_channels__";

interface SharedChannelEntry {
  name: string;
  handle: RawChannel;
}

type SharedChannelRegistry = Map<string, SharedChannelEntry>;

const globalStore = globalThis as typeof globalThis & {
  [REGISTRY_GLOBAL_KEY]?: SharedChannelRegistry;
};

function getRegistry(): SharedChannelRegistry {
  const existing = globalStore[REGISTRY_GLOBAL_KEY];
  if (existing) return existing;
  const created: SharedChannelRegistry = new Map();
  globalStore[REGISTRY_GLOBAL_KEY] = created;
  return created;
}

/** channel 的服务端属主注册：每次都替换处理器（reload 语义），缓存指向新 handle。 */
export function registerPrimaryChannel(name: string): RawChannel {
  const handle = getSharedBridge().registerChannel(name);
  getRegistry().set(name, { name, handle });
  return handle;
}

/** channel 的共用方注册：已存在则原样复用（fork resolvedChannels 命中语义）。 */
export function attachChannel(name: string): RawChannel {
  const registry = getRegistry();
  const existing = registry.get(name);
  if (existing) return existing.handle;
  const handle = getSharedBridge().registerChannel(name);
  registry.set(name, { name, handle });
  return handle;
}

/** 测试用：重置进程级注册表（与桥/UI hub 的 reset 配套）。 */
export function resetSharedChannelsForTests(): void {
  globalStore[REGISTRY_GLOBAL_KEY] = undefined;
}
