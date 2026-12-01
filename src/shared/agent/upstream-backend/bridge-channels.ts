/**
 * fd 3 桥上 app ↔ 扩展的保留 channel 名（唯一来源）。
 *
 * 这些是内部通道，不是插件能力：不进能力表（getChannelCapabilities），也不进
 * 契约捕获的"已注册插件 channel"。扩展侧的同名字面量见
 * `extensions/_compat/ui.ts`（`__ui`）、`extensions/permissions/index.ts`（`__app`）、
 * `extensions/_host/index.ts`（`__host`）。
 *
 * 本文件刻意不依赖任何其它模块：`scripts/pi-contract/capture-rpc.mjs` 会在
 * Node 的 strip-only 模式下直接导入它。
 */

/** 桥上承载 UI 请求/回答的保留 channel（fork 的 askUserQuestion / respondUI）。 */
export const UI_BRIDGE_CHANNEL = "__ui";

/** 权限扩展的 fork-only 控制 RPC（get/set_permission_mode）。 */
export const APP_CONTROL_CHANNEL = "__app";

/**
 * `__host` 扩展的 fork-only 控制 RPC（设置/面板资源/树导航/快照 diff 等，
 * extensions/_host）。与 `__app` 同机制；分开注册是因为通道注册是"同名替换"
 * 语义，`__app` 的处理器属于权限扩展。
 */
export const HOST_CONTROL_CHANNEL = "__host";

/**
 * `extensions/_host` 注册的内部引导命令：app 经上游 RPC `prompt "/__host_bootstrap"`
 * 让扩展拿到 ExtensionCommandContext（navigateTree / reload 只在该上下文上）。
 * 这是实现细节，不进用户的斜杠命令列表（app 侧 getCommands 会过滤掉）。
 * 扩展侧的同名常量见 extensions/_host/index.ts 的 HOST_BOOTSTRAP_COMMAND。
 */
export const HOST_BOOTSTRAP_COMMAND = "__host_bootstrap";

/**
 * 插件 UI 面板的保留 channel（第 4 期 PR-H）：任何扩展声明了面板（`_compat` 的 `registerUiPanel`）
 * 就由它注册这一个 channel，方法 `list` / `call`，推送 `{ type:"event", panelId, data }`。
 * 不是某个插件的能力，所以不进能力表；扩展侧同名字面量见 `extensions/_compat/ui-panels.ts`。
 */
export const PANELS_BRIDGE_CHANNEL = "__panels";

/**
 * 本地 CLI 子进程里 app 自带扩展目录（`_compat` 所在）的环境变量名：用户自己的扩展靠它 import 到
 * `_compat`（比如声明插件 UI 面板）。由 UpstreamRpcClient 启动本地 CLI 时设置；远程子进程不设。
 */
export const PI_AGENT_CHAT_EXTENSIONS_DIR_ENV = "PI_AGENT_CHAT_EXTENSIONS_DIR";

/**
 * 全部保留 channel：
 *  - `__ui`：fork UI 机制（见 upstream-ui.ts）；
 *  - `__app`：权限扩展的控制通道（见 extensions/permissions/index.ts）；
 *  - `__host`：宿主面扩展的控制通道（见 extensions/_host/index.ts）；
 *  - `__panels`：插件 UI 面板（见 extensions/_compat/ui-panels.ts）；
 *  - `__bridge`：桥探针（历史保留名）。
 */
export const RESERVED_BRIDGE_CHANNELS: ReadonlySet<string> = new Set([
  UI_BRIDGE_CHANNEL,
  APP_CONTROL_CHANNEL,
  HOST_CONTROL_CHANNEL,
  PANELS_BRIDGE_CHANNEL,
  "__bridge",
]);
