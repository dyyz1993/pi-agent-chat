/**
 * ion 后端动态能力发现 —— 壳模式的核心。
 *
 * 用户定则：UI 是壳，插件能力"有则显示、无则消失"。能力不写死，
 * 从 channel-map（已映射的方法面）× ion 实际加载的扩展（get_extensions）
 * 两个事实推导；upstream 后端（默认）channel 全关（upstreamCapabilities）。
 */

import { ION_CHANNEL_MAP } from "./channel-map";

/** app channel → 提供它的 ion 扩展（get_extensions 里的名字，实测值）。
 * upstream 后端复用同一 channel 集合生成"全关"能力表。 */
export const CHANNEL_EXTENSION_REQUIREMENTS: Readonly<Record<string, string>> = {
  "file-review": "file-approval",
  "file-snapshot": "file_snapshot",
  "bash-ext": "bash",
  // upstream 扩展注册的真实 channel 名是 "bash"（fork 同名，见
  // extensions/bash-ext/contract.ts 的 BASH_CHANNEL_NAME）；"bash-ext" 只是
  // ion 时代的 app 侧别名，两条记录在 ion 上门控同一个扩展，语义等价。
  bash: "bash",
  "rules-engine": "rules-engine",
  hooks: "hooks",
  memory: "memory",
  learning: "learning",
  goal: "goal_supervisor",
  "loop-scheduler": "monitor",
  lsp: "lsp",
  coordinator: "coordinator",
  "remote-ssh": "remote-ssh",
};

export interface ChannelCapability {
  /** 可调用（有映射方法且所需扩展已加载） */
  available: boolean;
  /** 已映射的方法数（app channel-method → ion）。upstream 桥拿不到方法数，如实填 0 */
  mappedMethods: number;
  /** 所需 ion 扩展名 */
  requiresExtension: string;
  /** 扩展是否实际加载 */
  extensionLoaded: boolean;
  /**
   * 不可用原因（available=false 时给 UI/日志看）。
   * ion 后端的取值是 "not-mapped" | "extension-not-loaded" | null；
   * upstream 桥后端放描述性字符串（如 "registered via bridge …"），
   * UI（use-capability-store）把 reason 当透明字符串，不按值分支。
   */
  reason: "not-mapped" | "extension-not-loaded" | (string & {}) | null;
}

export interface BackendCapabilities {
  backend: "ion" | "upstream";
  channels: Record<string, ChannelCapability>;
}

/** ion 后端：channel-map 映射面 × get_extensions 实际加载列表 → 能力表 */
export function ionCapabilities(loadedExtensionNames: string[]): BackendCapabilities {
  const loaded = new Set(loadedExtensionNames);
  const channels: Record<string, ChannelCapability> = {};
  for (const [name, requiresExtension] of Object.entries(CHANNEL_EXTENSION_REQUIREMENTS)) {
    const mappedMethods = Object.keys(ION_CHANNEL_MAP[name] ?? {}).length;
    const extensionLoaded = loaded.has(requiresExtension);
    let available = false;
    let reason: ChannelCapability["reason"] = null;
    if (mappedMethods === 0) {
      reason = "not-mapped";
    } else if (!extensionLoaded) {
      reason = "extension-not-loaded";
    } else {
      available = true;
    }
    channels[name] = { available, mappedMethods, requiresExtension, extensionLoaded, reason };
  }
  return { backend: "ion", channels };
}

/** 右侧栏 PanelTabId → channel 名（未列出的 tab 属于壳能力，不门控） */
export const PANEL_TAB_CHANNEL: Readonly<Record<string, string>> = {
  changeReview: "file-review",
  goal: "goal",
  learning: "learning",
  rules: "rules-engine",
  hooks: "hooks",
  snapshot: "file-snapshot",
};
