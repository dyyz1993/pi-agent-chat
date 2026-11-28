/**
 * fd 3 桥上 app ↔ 扩展的保留 channel 名（唯一来源）。
 *
 * 这些是内部通道，不是插件能力：不进能力表（getChannelCapabilities），也不进
 * 契约捕获的"已注册插件 channel"。扩展侧的同名字面量见
 * `extensions/_compat/ui.ts`（`__ui`）、`extensions/permissions/index.ts`（`__app`）。
 *
 * 本文件刻意不依赖任何其它模块：`scripts/pi-contract/capture-rpc.mjs` 会在
 * Node 的 strip-only 模式下直接导入它。
 */

/** 桥上承载 UI 请求/回答的保留 channel（fork 的 askUserQuestion / respondUI）。 */
export const UI_BRIDGE_CHANNEL = "__ui";

/** 权限扩展的 fork-only 控制 RPC（get/set_permission_mode）。 */
export const APP_CONTROL_CHANNEL = "__app";

/**
 * 全部保留 channel：
 *  - `__ui`：fork UI 机制（见 upstream-ui.ts）；
 *  - `__app`：权限扩展的控制通道（见 extensions/permissions/index.ts）；
 *  - `__bridge`：桥探针（历史保留名）。
 */
export const RESERVED_BRIDGE_CHANNELS: ReadonlySet<string> = new Set([
  UI_BRIDGE_CHANNEL,
  APP_CONTROL_CHANNEL,
  "__bridge",
]);
