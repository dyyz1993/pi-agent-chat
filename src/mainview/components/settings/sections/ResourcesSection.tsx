/**
 * 设置 › 扩展与资源（第 3 期 PR-G）：这些能力各有自己的面板 / 页签，设置里只放「在哪、怎么看」的入口和说明。
 * 以前界面上完全没有说明：配置分层（全局 / 项目）、插件面板、MCP 配置文件、预览域名靠什么、自动化在哪。
 */
import { ArrowRight, Boxes, Globe2, Layers, MessageSquareText, Network, Timer } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSessionStore } from "../../../stores/use-session-store";
import { useWorkspaceTabsStore, type WorkspacePanelId } from "../../../stores/use-workspace-tabs-store";
import { Button } from "../../primitives/Button";
import type { SettingsTabId } from "../settings-tabs";

interface Entry {
  key: string;
  icon: typeof Boxes;
  titleKey: string;
  titleFallback: string;
  descKey: string;
  descFallback: string;
  /** 跳到工作区里的某个面板页签（要先进会话） */
  panel?: WorkspacePanelId;
  /** 跳到设置里的别的 tab */
  tab?: SettingsTabId;
}

const ENTRIES: Entry[] = [
  {
    key: "layers",
    icon: Layers,
    titleKey: "resources.layersTitle",
    titleFallback: "配置分层：全局 / 项目",
    descKey: "resources.layersDesc",
    descFallback:
      "全局：<agent 目录>/AGENTS.md、agents/、skills/、prompts/、mcp.json、settings.json；项目：<项目>/.pi/ 下同名目录 + 项目里的 AGENTS.md（从 cwd 向上每一级）。两层都会生效，「资源」面板列出的是这个会话实际加载到的每一项和它的来源文件。",
    panel: "resources",
  },
  {
    key: "plugins",
    icon: Boxes,
    titleKey: "resources.pluginsTitle",
    titleFallback: "插件（扩展）",
    descKey: "resources.pluginsDesc",
    descFallback:
      "app 自带的扩展（权限、文件审查、自动化、续跑……）和你自己装的扩展都在「插件」面板里看开关；装新的：放 <agent 目录>/extensions/ 或 `pi install <包>`。",
    panel: "plugins",
  },
  {
    key: "mcp",
    icon: Network,
    titleKey: "resources.mcpTitle",
    titleFallback: "MCP 服务",
    descKey: "resources.mcpDesc",
    descFallback:
      "给 agent 用的 MCP server 写在 <agent 目录>/mcp.json（全局）或 <项目>/.pi/mcp.json（项目级），键是 mcpServers；连上后在「资源」面板里能看到工具清单。要把 pi 本身当工具交给别的 Agent，见「外部 Agent」。",
    panel: "resources",
  },
  {
    key: "preview",
    icon: Globe2,
    titleKey: "resources.previewTitle",
    titleFallback: "预览域名",
    descKey: "resources.previewDesc",
    descFallback:
      "聊天里的图片 / HTML / 端口预览要把 localhost 变成手机也能打开的地址，靠的是部署时配的反代（PROXY_API_URL / PROXY_PUBLIC_DOMAIN，或 shanbox 分域名）。开关在「网络」。",
    tab: "network",
  },
  {
    key: "automations",
    icon: Timer,
    titleKey: "resources.automationsTitle",
    titleFallback: "自动化（定时任务）",
    descKey: "resources.automationsDesc",
    descFallback:
      "按 cron 定时给会话发提示词（任务跑完追加 / 打断插入）。入口：页签条「+」→「自动化」，或侧栏「自动化」分段。配置存在全局 settings.json 的 loopScheduler.loops。",
    panel: "automations",
  },
  {
    key: "external",
    icon: MessageSquareText,
    titleKey: "resources.externalTitle",
    titleFallback: "外部 Agent（MCP / 命令行）",
    descKey: "resources.externalDesc",
    descFallback:
      "Claude Code、Codex、Cursor 这类 Agent 可以通过 MCP 或命令行用这个 app 的会话。配置片段在「外部 Agent」。",
    tab: "external",
  },
];

export function ResourcesSection({
  onSwitchTab,
  onClose,
}: {
  onSwitchTab: (tab: SettingsTabId) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const hostMounted = useWorkspaceTabsStore((s) => s.hostMounted);
  // 面板页签画在会话布局里；首页打开设置时没有会话布局，按钮只能先禁用
  const canOpenPanel = Boolean(sessionId) && hostMounted;

  return (
    <div className="max-w-3xl space-y-2" data-testid="settings-resources">
      <p className="text-[11px] leading-4 text-text-tertiary">
        {t("resources.intro", "这些东西不在这里改——这里只告诉你它在哪、怎么生效，一键跳过去。")}
      </p>
      <div className="flex flex-col gap-2">
        {ENTRIES.map((entry) => {
          const Icon = entry.icon;
          const needsPanel = Boolean(entry.panel);
          const disabled = needsPanel && !canOpenPanel;
          return (
            <div
              key={entry.key}
              className="flex items-start gap-3 rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5"
              data-testid={`settings-resources-${entry.key}`}
            >
              <Icon className="mt-0.5 h-4 w-4 shrink-0 text-text-tertiary" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-text-primary">{t(entry.titleKey, entry.titleFallback)}</div>
                <div className="mt-0.5 whitespace-pre-line text-[11px] leading-4 text-text-tertiary">
                  {t(entry.descKey, entry.descFallback)}
                </div>
              </div>
              <div className="shrink-0 sm:pt-0.5">
                <Button
                  variant="secondary"
                  size="sm"
                  trailingIcon={<ArrowRight className="h-3.5 w-3.5" />}
                  disabled={disabled}
                  data-testid={`settings-resources-open-${entry.key}`}
                  onClick={() => {
                    if (entry.panel) {
                      if (!sessionId) return;
                      useWorkspaceTabsStore.getState().openPanel(sessionId, entry.panel);
                      // 设置是整窗覆盖层，不关掉就看不到后面的面板页签
                      onClose();
                      return;
                    }
                    if (entry.tab) onSwitchTab(entry.tab);
                  }}
                >
                  {needsPanel && !canOpenPanel
                    ? t("resources.needsSession", "先进一个会话")
                    : t(entry.panel ? "resources.openPanel" : "resources.openTab", "打开")}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
