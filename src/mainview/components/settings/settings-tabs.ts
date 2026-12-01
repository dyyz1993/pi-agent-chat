/** 设置面板的 tab id（SettingsPanel 的导航和各 section 之间跳转共用） */
export type SettingsTabId =
  | "display"
  | "retry"
  | "notifications"
  | "models"
  | "network"
  | "usage"
  | "project"
  /** SSH 机器（第 3 期 PR-G） */
  | "machines"
  /** 扩展与资源：各面板 / 配置文件的入口与说明 */
  | "resources"
  /** 外部 Agent：MCP / 命令行配置片段 */
  | "external";
