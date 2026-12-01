/**
 * 工作区面板的图标 / 名字（第 4 期 PR-H）：内置面板查 i18n 和固定图标；插件面板（`plugin:<扩展>:<id>`）
 * 查扩展给的 title / 图标名。WorkspaceTabs（页签、「+」菜单）和 WorkspacePanel（面板头）共用。
 */
import type { ComponentType } from "react";
import {
  Activity,
  Bot,
  Brain,
  Database,
  FileCode2,
  FolderTree,
  GitBranch,
  Globe,
  History,
  Layers,
  LayoutList,
  Network,
  Package,
  Plug,
  Puzzle,
  Settings2,
  ShieldCheck,
  Sparkles,
  Target,
  Terminal,
  Type,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { isPluginPanelId, parsePluginPanelId, type AnyPanelId } from "../../stores/use-workspace-tabs-store";
import type { UiPanelDescriptor } from "../../../shared/modules/ui-panels";

type Translate = (key: string) => string;

/** 插件面板能点名的图标（扩展只给名字，不给组件——面板作者在 HTML 里也不能塞 React） */
const PLUGIN_ICON_BY_NAME: Record<string, LucideIcon> = {
  activity: Activity,
  bot: Bot,
  brain: Brain,
  chart: LayoutList,
  database: Database,
  code: FileCode2,
  folder: FolderTree,
  git: GitBranch,
  globe: Globe,
  history: History,
  layers: Layers,
  list: LayoutList,
  network: Network,
  package: Package,
  plug: Plug,
  puzzle: Puzzle,
  settings: Settings2,
  shield: ShieldCheck,
  sparkles: Sparkles,
  target: Target,
  terminal: Terminal,
  text: Type,
  tool: Wrench,
  wrench: Wrench,
};

export function pluginIconByName(name: string | undefined): LucideIcon {
  const key = (name ?? "").trim().toLowerCase();
  return (key ? PLUGIN_ICON_BY_NAME[key] : undefined) ?? Puzzle;
}

export interface PanelPresentation {
  Icon: ComponentType<{ className?: string }>;
  label: string;
  description: string;
  /** 给测试 / 日志用的稳定 testid 片段：`plugin-<扩展>-<id>` */
  testKey: string;
}

export function panelPresentation(
  panel: AnyPanelId,
  pluginPanels: readonly UiPanelDescriptor[] | undefined,
  t: Translate,
  WORKSPACE_PANEL_ICONS: Partial<Record<string, ComponentType<{ className?: string }>>>,
): PanelPresentation {
  if (isPluginPanelId(panel)) {
    const parsed = parsePluginPanelId(panel);
    const descriptor = pluginPanels?.find((p) => p.id === panel);
    return {
      Icon: pluginIconByName(descriptor?.icon),
      label: descriptor?.title ?? `${parsed.extension} · ${parsed.panelId}`,
      description: parsed.extension,
      testKey: `plugin-${parsed.extension}-${parsed.panelId}`,
    };
  }
  return {
    Icon: WORKSPACE_PANEL_ICONS[panel] ?? Puzzle,
    label: t(`workspace.panel.${panel}`),
    description: t(`workspace.panelDesc.${panel}`),
    testKey: panel,
  };
}
