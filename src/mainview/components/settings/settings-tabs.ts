/**
 * 设置面板的页 id（SettingsPanel 的导航和各页之间跳转共用）。
 *
 * 第 4 期 K7 照原型 v7 改成**单级导航**，顺序照原型：模型 / 档位 / MCP / 机器 / 默认空间 / 通知 /
 * 配置层级 / 插件 / 预览域名 / 外部 Agent / 关于；我们比原型多出来的四页插在归属最近的位置：
 * 显示（默认空间之后）、重试（模型下面一节）、网络（预览域名下面）、用量（关于之前）。
 * 旧的 id（display / retry / network / usage / project / resources）全部保留，调用方不用改。
 */
export type SettingsTabId =
  /** 模型：全局默认 + 可用模型表 + 认证 */
  | "models"
  /** 档位 Fast / Pro / Max */
  | "tiers"
  /** MCP server 表 */
  | "mcp"
  /** SSH 机器（第 3 期 PR-G） */
  | "machines"
  /** 默认空间 + 默认项目目录 */
  | "space"
  /** 显示：外观 / 聊天显示 */
  | "display"
  /** 通知（推送） */
  | "notifications"
  /** 配置层级：每个配置项在哪一层 */
  | "config"
  /** 插件（扩展）开关 */
  | "resources"
  /** 预览域名 + 网络代理 */
  | "network"
  /** 外部 Agent：MCP / 命令行配置片段 */
  | "external"
  /** 用量 / 战绩 */
  | "usage"
  /** 关于 */
  | "about"
  /** 旧 id：项目（现在并进默认空间页） */
  | "project"
  /** 旧 id：重试（现在并进模型页） */
  | "retry";

/** 导航里实际列出的页（`project` / `retry` 是旧 id 的别名，不单列） */
export const SETTINGS_NAV: readonly SettingsTabId[] = [
  "models",
  "tiers",
  "mcp",
  "machines",
  "space",
  "display",
  "notifications",
  "config",
  "resources",
  "network",
  "external",
  "usage",
  "about",
] as const;

/** 旧 id → 现在所在的页 */
export const SETTINGS_ALIASES: Partial<Record<SettingsTabId, SettingsTabId>> = {
  project: "space",
  retry: "models",
};

export function resolveSettingsTab(tab: SettingsTabId): SettingsTabId {
  return SETTINGS_ALIASES[tab] ?? tab;
}
