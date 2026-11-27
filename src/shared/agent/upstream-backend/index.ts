/**
 * upstream 后端入口 —— PI_BACKEND=upstream 时启用。
 * 与 ion-backend 同构：app 侧只做传输适配 + 声明式映射 + 能力开关，
 * 不做业务 shim；fork-only 能力显式抛错，插件面板靠壳模式能力表隐藏。
 */

export { UpstreamRpcClient, asRpcClientAPI } from "./upstream-rpc-client";
export type { UpstreamRpcClientOptions } from "./upstream-rpc-client";
export { createUpstreamEventMapper } from "./upstream-event-map";
export {
  flattenUpstreamTree,
  mapAroundFromEntries,
  mapFullMessagesFromEntries,
  mapMessagesFromGetMessages,
  mapNavPageFromEntries,
  mapUpstreamContextUsage,
  mapUpstreamLastAssistantText,
  mapUpstreamModels,
  mapUpstreamSetModel,
  mapUpstreamState,
} from "./upstream-commands";
export { upstreamCapabilities } from "./upstream-capability";
export {
  isResponseFrame,
  type UpstreamEvent,
  type UpstreamFrame,
  type UpstreamResponse,
  type UpstreamSessionEntry,
  type UpstreamTreeNode,
  type UpstreamTreeResult,
} from "./upstream-types";

/** PI_BACKEND=upstream（大小写不敏感）即启用 upstream 后端；默认 pi */
export function isUpstreamBackendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PI_BACKEND ?? "").toLowerCase() === "upstream";
}
