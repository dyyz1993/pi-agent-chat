/**
 * 跨扩展共享的权限提供方注册表（进程级单例，globalThis）。
 *
 * fork 里扩展经 `pi.permissions.registerProvider(provider)` 注册，agent-session
 * 组装提供方链时按 providerId 取用（`runner.getPermissionProvider(providerId)`）。
 * 上游没有 permissions API；本注册表经 globalThis 的 Symbol 容器在**所有 jiti
 * 模块副本之间共享**（上游 CLI 对每个 -e 入口用独立 jiti 实例、moduleCache:
 * false，_compat 是多份模块副本——模块级 Map 不共享，写法与 bridge.ts / ui.ts
 * 的共享单例一致）。
 *
 * 用途：
 *  - auto-approver 扩展注册 "auto-approver" 提供方；用户在设置里禁用该扩展时
 *    它不会被加载、注册表里没有它，权限扩展按档位链装配时跳过该环节；
 *  - pi-hooks 扩展（待迁移）注册 "pi-hooks" 提供方，迁移时调用
 *    `registerPermissionProvider("pi-hooks", createPiHooksProvider({ emitToolCall }))`；
 *  - 其它扩展可以注册自定义 providerId（fork 的 default case 语义）。
 *
 * 重复注册同名 providerId：按"替换"处理（fork runner 的 registerProvider 是
 * 追加，但 agent-session 按 providerId 取一个；这里按 id 覆盖，语义与 fork 的
 * getPermissionProvider(providerId) 单值查找一致）。
 *
 * 测试注入/重置：`resetPermissionProviderRegistryForTests()`（工具包 cleanup
 * 不动这个注册表——它是进程级语义；需要隔离时在测试里显式重置）。
 */

import type { PermissionProviderId } from "./profiles";
import type { PermissionProvider } from "./provider";

const SHARED_PROVIDER_REGISTRY_GLOBAL_KEY = "__pi_agent_chat_compat_shared_permission_providers__";

type ProviderRegistry = Map<PermissionProviderId, PermissionProvider>;

const globalProviderStore = globalThis as typeof globalThis & {
  [SHARED_PROVIDER_REGISTRY_GLOBAL_KEY]?: ProviderRegistry | null;
};

let localRegistry: ProviderRegistry | null = null;

function getRegistry(): ProviderRegistry {
  const shared = localRegistry ?? globalProviderStore[SHARED_PROVIDER_REGISTRY_GLOBAL_KEY] ?? null;
  if (shared) {
    localRegistry = shared;
    return shared;
  }
  const created = new Map<PermissionProviderId, PermissionProvider>();
  localRegistry = created;
  globalProviderStore[SHARED_PROVIDER_REGISTRY_GLOBAL_KEY] = created;
  return created;
}

/** 注册（或替换）一个跨扩展可用的权限提供方。返回退订函数。 */
export function registerPermissionProvider(
  providerId: PermissionProviderId,
  provider: PermissionProvider,
): () => void {
  getRegistry().set(providerId, provider);
  return () => {
    const registry = getRegistry();
    if (registry.get(providerId) === provider) registry.delete(providerId);
  };
}

/** 按 providerId 取提供方（fork runner.getPermissionProvider 语义）；不存在返回 undefined。 */
export function getPermissionProviderById(
  providerId: PermissionProviderId,
): PermissionProvider | undefined {
  return getRegistry().get(providerId);
}

/** 诊断/测试用：当前注册表快照。 */
export function listRegisteredPermissionProviders(): Array<
  [PermissionProviderId, PermissionProvider]
> {
  return [...getRegistry().entries()];
}

/** 测试用：清空注册表（单元测试隔离用；生产代码不要调用）。 */
export function resetPermissionProviderRegistryForTests(): void {
  localRegistry = null;
  globalProviderStore[SHARED_PROVIDER_REGISTRY_GLOBAL_KEY] = null;
}
