/**
 * upstream 后端能力表 —— 壳模式 + fd3 桥。
 *
 * channel 名称集合与 ion 的 CHANNEL_EXTENSION_REQUIREMENTS 对齐（同一 UI 门控面）。
 * 没有桥（或没有任何扩展注册）时全部显式 available:false + 原因，插件面板隐藏。
 * 有桥时，以扩展侧 hello 通告的"已注册集合"为准：
 *  - 已注册 → available: true；mappedMethods 如实填 0（hello 拿不到方法数），
 *    reason 写明 "registered via bridge"（UI 不展示 mappedMethods，只按
 *    available 门控面板，见 use-capability-store.isChannelAvailable）；
 *  - 未注册 → available: false，reason 说明未由任何已加载扩展注册。
 * 客户端重建（页面刷新）时进程存活期间从桥的状态取；新进程等扩展重新注册。
 */

import { CHANNEL_EXTENSION_REQUIREMENTS } from "../ion-backend/capability";
import type { BackendCapabilities, ChannelCapability } from "../ion-backend/capability";
import { RESERVED_BRIDGE_CHANNELS } from "./upstream-ui";

/**
 * ion 的表里留着 app 侧的旧 channel 别名（ion 后端按它映射方法面）；上游的
 * 扩展按真实名字注册（extensions/bash-ext 注册 "bash"，见 contract.ts 的
 * BASH_CHANNEL_NAME）。upstream 能力表只认真实名，否则会永远挂一条
 * "未注册"的假条目。
 */
const UPSTREAM_CHANNEL_ALIASES: Readonly<Record<string, string>> = { "bash-ext": "bash" };

/** upstream 后端的 channel → 提供它的扩展（同一 UI 门控面，真实 channel 名）。 */
export const UPSTREAM_CHANNEL_REQUIREMENTS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(CHANNEL_EXTENSION_REQUIREMENTS).map(([channel, extension]) => [
    UPSTREAM_CHANNEL_ALIASES[channel] ?? channel,
    extension,
  ]),
);

/** upstream 后端无桥时的能力表：无任何 channel（extension-not-loaded 是事实描述）。 */
export function upstreamCapabilities(): BackendCapabilities {
  const channels: Record<string, ChannelCapability> = {};
  for (const name of Object.keys(UPSTREAM_CHANNEL_REQUIREMENTS)) {
    channels[name] = {
      available: false,
      mappedMethods: 0,
      requiresExtension: UPSTREAM_CHANNEL_REQUIREMENTS[name],
      extensionLoaded: false,
      reason: "extension-not-loaded",
    };
  }
  return { backend: "upstream", channels };
}

/**
 * upstream 后端 + fd3 桥的能力表：以扩展 hello 通告的已注册集合为准。
 * registeredChannels 之外的 app 已知 channel 全部不可用；桥注册了 app 静态
 * 清单之外的 channel（如探针扩展的 probe）时按 available: true 附加进表。
 */
export function upstreamBridgeCapabilities(
  registeredChannels: readonly string[],
): BackendCapabilities {
  // 保留 channel（__ui 等，见 upstream-ui.ts）是 app ↔ 兼容层的内部通道，
  // 不是插件能力：从 hello 集合里剔除，不出现在能力表。
  const registered = new Set(
    registeredChannels.filter((name) => !RESERVED_BRIDGE_CHANNELS.has(name)),
  );
  const channels: Record<string, ChannelCapability> = {};
  for (const name of Object.keys(UPSTREAM_CHANNEL_REQUIREMENTS)) {
    const isRegistered = registered.has(name);
    registered.delete(name);
    channels[name] = {
      available: isRegistered,
      mappedMethods: 0,
      requiresExtension: UPSTREAM_CHANNEL_REQUIREMENTS[name],
      extensionLoaded: isRegistered,
      reason: isRegistered
        ? "registered via bridge (method count unknown over hello)"
        : "extension-not-loaded: not registered by any loaded extension over the fd3 bridge",
    };
  }
  // 桥上有、但 app 静态清单之外的 channel（第三方/探针扩展）：如实暴露
  for (const name of registered) {
    channels[name] = {
      available: true,
      mappedMethods: 0,
      requiresExtension: name,
      extensionLoaded: true,
      reason: "registered via bridge (outside the app channel inventory; method count unknown)",
    };
  }
  return { backend: "upstream", channels };
}
