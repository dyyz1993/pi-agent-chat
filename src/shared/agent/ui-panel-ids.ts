/**
 * 插件 UI 面板的三种 id（第 4 期 PR-H）——纯函数，别依赖任何重模块（handler / event-handler 共用）：
 *   扩展侧注册表的键  `<extension>:<id>`        （`_compat/ui-panels.ts` 的 panelKey；扩展 emit 时用的也是它）
 *   app 侧完整 id      `plugin:<extension>:<id>` （工作区页签 id、`ui-panels.call` 的 panelId、`ui-panels.event` 的 panelId）
 */
import type { UiPanelDescriptor } from "../modules/ui-panels";

export const PLUGIN_PANEL_PREFIX = "plugin:";

type ExtensionPanel = {
  extension: string;
  id: string;
  title: string;
  icon?: string;
  html: string;
};

/** 扩展侧的面板声明 → app 侧完整 id（工作区页签 id） */
export function toUiPanelDescriptor(panel: ExtensionPanel): UiPanelDescriptor {
  const extension = String(panel.extension ?? "");
  const panelId = String(panel.id ?? "");
  const title = String(panel.title ?? "").trim();
  return {
    id: `${PLUGIN_PANEL_PREFIX}${extension}:${panelId}`,
    extension,
    panelId,
    // 空标题回退到面板 id（页签上总得有个名字）
    title: title.length > 0 ? title : panelId,
    ...(panel.icon ? { icon: String(panel.icon) } : {}),
    html: String(panel.html ?? ""),
  };
}

/** app 侧 `plugin:<ext>:<id>` → 扩展侧注册表的键 `<ext>:<id>`（已经没有前缀的原样返回） */
export function toExtensionPanelId(appPanelId: string): string {
  return appPanelId.startsWith(PLUGIN_PANEL_PREFIX) ? appPanelId.slice(PLUGIN_PANEL_PREFIX.length) : appPanelId;
}

/** 扩展侧的键 → app 侧 `plugin:<ext>:<id>`（已经带前缀的原样返回） */
export function toAppPanelId(extensionPanelId: string): string {
  return extensionPanelId.startsWith(PLUGIN_PANEL_PREFIX)
    ? extensionPanelId
    : `${PLUGIN_PANEL_PREFIX}${extensionPanelId}`;
}
