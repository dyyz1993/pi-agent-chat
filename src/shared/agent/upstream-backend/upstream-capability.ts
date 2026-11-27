/**
 * upstream 后端能力表 —— 壳模式：上游原装 pi（零产品插件），没有任何
 * app channel。channel 名称集合与 ion 的 CHANNEL_EXTENSION_REQUIREMENTS
 * 对齐（同一 UI 门控面），全部显式 available:false + 原因，让已有壳模式
 * 把插件面板隐藏掉。
 */

import { CHANNEL_EXTENSION_REQUIREMENTS } from "../ion-backend/capability";
import type { BackendCapabilities, ChannelCapability } from "../ion-backend/capability";

/** upstream 后端：无任何 channel（extension-not-loaded 是事实描述）。 */
export function upstreamCapabilities(): BackendCapabilities {
  const channels: Record<string, ChannelCapability> = {};
  for (const name of Object.keys(CHANNEL_EXTENSION_REQUIREMENTS)) {
    channels[name] = {
      available: false,
      mappedMethods: 0,
      requiresExtension: CHANNEL_EXTENSION_REQUIREMENTS[name],
      extensionLoaded: false,
      reason: "extension-not-loaded",
    };
  }
  return { backend: "upstream", channels };
}
