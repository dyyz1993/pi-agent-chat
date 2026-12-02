/**
 * 工作区页签条（会话优先第 2 期 PR-E）：聊天内容区顶上一条浏览器式页签——「对话」+ 可关闭的面板页签
 * （从「+」加，关了从「+」恢复）+ 右边「待处理 N」（有待处理的审批 / 选择时才出现，点开「审批」页签）。
 * 面板本身由 WorkspacePanel 画在内容区里；这条只管页签和状态（stores/use-workspace-tabs-store.ts）。
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, MessageSquare, Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AnchoredPopover } from "../primitives/AnchoredPopover";
import { useProjectPendingCount } from "../chat/UIPendingCenter";
import {
  ALL_PANELS,
  MORE_PANELS,
  PRIMARY_PANELS,
  isPluginPanelId,
  useWorkspaceTabsStore,
  type AnyPanelId,
} from "../../stores/use-workspace-tabs-store";
import { useUiPanelsStore } from "../../stores/use-ui-panels-store";
import { WORKSPACE_PANEL_ICONS } from "../right-sidebar/PanelContent";
import { panelPresentation } from "./panel-presentation";
import type { UiPanelDescriptor } from "../../../shared/modules/ui-panels";

const EMPTY_TABS: readonly AnyPanelId[] = [];
const EMPTY_PLUGIN_PANELS: readonly UiPanelDescriptor[] = [];

export const WorkspaceTabs = memo(function WorkspaceTabs({ sessionId }: { sessionId: string | null }) {
  const { t } = useTranslation("sidebar");
  const tabs = useWorkspaceTabsStore((s) =>
    sessionId ? (s.tabsBySession[sessionId] ?? EMPTY_TABS) : EMPTY_TABS,
  );
  const active = useWorkspaceTabsStore((s) => (sessionId ? s.activeBySession[sessionId] : undefined)) ?? "chat";
  const pendingCount = useProjectPendingCount();
  const [menuOpen, setMenuOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const pluginPanels = useUiPanelsStore((s) =>
    sessionId ? s.panelsBySession[sessionId] : undefined,
  ) ?? EMPTY_PLUGIN_PANELS;

  const openPanel = useCallback(
    (panel: AnyPanelId) => {
      if (sessionId) useWorkspaceTabsStore.getState().openPanel(sessionId, panel);
      setMenuOpen(false);
    },
    [sessionId],
  );
  const closePanel = useCallback(
    (panel: AnyPanelId) => {
      if (sessionId) useWorkspaceTabsStore.getState().closePanel(sessionId, panel);
    },
    [sessionId],
  );

  // 插件面板是扩展在 agent 起来时声明的（会话第一次发消息才起 agent）：进会话拉一次，每次打开「+」再刷一次
  useEffect(() => {
    if (sessionId) void useUiPanelsStore.getState().load(sessionId);
  }, [sessionId]);
  const toggleMenu = () => {
    if (!menuOpen && sessionId) void useUiPanelsStore.getState().load(sessionId);
    setMenuOpen((open) => !open);
  };

  const present = (panel: AnyPanelId) =>
    panelPresentation(panel, pluginPanels, t, WORKSPACE_PANEL_ICONS);

  const availablePrimary = PRIMARY_PANELS.filter((p) => !tabs.includes(p));
  const availableMore = MORE_PANELS.filter((p) => !tabs.includes(p));
  const availablePlugins = pluginPanels.filter((p) => !tabs.includes(p.id as AnyPanelId));
  const nothingToAdd =
    availablePrimary.length === 0 && availableMore.length === 0 && availablePlugins.length === 0;

  return (
    <div
      role="tablist"
      aria-label={t("workspace.tablist")}
      data-testid="workspace-tabs"
      className="flex min-h-[42px] shrink-0 items-center gap-1 overflow-x-auto border-b border-border-primary bg-bg-secondary px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <button
        type="button"
        role="tab"
        aria-selected={active === "chat"}
        data-testid="workspace-tab-chat"
        onClick={() => sessionId && useWorkspaceTabsStore.getState().activateChat(sessionId)}
        className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg pl-2.5 pr-2 text-[13px] whitespace-nowrap border transition-colors ${
          active === "chat"
            ? "border-border-primary bg-bg-elevated font-medium text-text-primary"
            : "border-transparent text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
        }`}
      >
        <MessageSquare className="h-3.5 w-3.5" />
        {t("workspace.chat")}
      </button>

      {tabs.map((panel) => {
        const { Icon, label } = present(panel);
        const selected = active === panel;
        return (
          <span key={panel} className="inline-flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`workspace-tab-${panel}`}
              title={label}
              onClick={() => openPanel(panel)}
              data-kind={isPluginPanelId(panel) ? "plugin" : "builtin"}
              className={`inline-flex min-h-8 items-center gap-1.5 rounded-lg border pl-2.5 pr-2 text-[13px] whitespace-nowrap transition-colors ${
                selected
                  ? "border-border-primary bg-bg-elevated font-medium text-text-primary"
                  : "border-transparent text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
              {panel === "approvals" && pendingCount > 0 && (
                <span className="rounded-full bg-status-warning/20 px-1.5 text-[10px] font-medium text-status-warning">
                  {pendingCount > 9 ? "9+" : pendingCount}
                </span>
              )}
            </button>
            {selected && (
              <button
                type="button"
                data-testid={`workspace-tab-close-${panel}`}
                aria-label={t("workspace.closeTab", { name: label })}
                title={t("workspace.closeTab", { name: label })}
                onClick={() => closePanel(panel)}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-text-tertiary hover:bg-bg-tertiary hover:text-text-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </span>
        );
      })}

      <button
        ref={addRef}
        type="button"
        data-testid="workspace-tab-add"
        title={t("workspace.addTitle")}
        aria-label={t("workspace.add")}
        aria-expanded={menuOpen}
        onClick={toggleMenu}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-dashed border-border-secondary text-text-secondary hover:border-accent hover:bg-bg-elevated hover:text-text-primary"
      >
        <Plus className="h-4 w-4" />
      </button>

      <span className="flex-1" />

      {pendingCount > 0 && (
        <button
          type="button"
          data-testid="workspace-pending"
          title={t("workspace.pendingTitle")}
          onClick={() => openPanel("approvals")}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-status-warning/55 bg-status-warning/10 px-2.5 text-[11px] font-medium whitespace-nowrap text-status-warning"
        >
          <AlertCircle className="h-3.5 w-3.5" />
          {t("workspace.pending", { count: pendingCount })}
        </button>
      )}

      <AnchoredPopover
        anchorRef={addRef}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        placement="bottom"
        align="start"
        offset={4}
        minWidth={300}
        maxWidth={380}
        maxHeight={600}
        className="rounded-lg border border-border-secondary bg-bg-elevated shadow-xl dark:bg-surface-dim"
        data-testid="workspace-tab-menu"
      >
        {/* 弹层本身限高（AnchoredPopover 按可用高度夹），列表在里面滚：17 个内置 + 插件组在矮窗口里会超出视口，
            超出的那部分点不到（2026-12-02 验收抓到：插件项 "outside of the viewport"）。
            背景也要自己给——AnchoredPopover 只定位，不给底色（之前「+」菜单是透明的，和聊天头部 / 输入框叠在一起） */}
        <div className="max-h-[inherit] overflow-y-auto p-1" role="listbox">
          {nothingToAdd ? (
            <div className="px-3 py-4 text-center text-xs text-text-tertiary">{t("workspace.allAdded")}</div>
          ) : (
            <>
              <div className="px-2.5 pb-1 pt-1.5 text-[11px] text-text-tertiary">
                {t("workspace.add")}
                <span className="ml-2 text-text-tertiary/80">{t("workspace.addedHint")}</span>
              </div>
              {availablePrimary.map((panel) => (
                <PanelOption key={panel} panel={panel} present={present} onPick={openPanel} />
              ))}
              {availablePlugins.length > 0 && (
                <div className="px-2.5 pb-1 pt-2 text-[11px] text-text-tertiary">
                  {t("workspace.pluginPanels")}
                  <span className="ml-2 text-text-tertiary/80">{t("workspace.pluginPanelsHint")}</span>
                </div>
              )}
              {availablePlugins.map((panel) => (
                <PanelOption
                  key={panel.id}
                  panel={panel.id as AnyPanelId}
                  present={present}
                  onPick={openPanel}
                />
              ))}
              {availableMore.length > 0 && (
                <div className="px-2.5 pb-1 pt-2 text-[11px] text-text-tertiary">{t("workspace.more")}</div>
              )}
              {availableMore.map((panel) => (
                <PanelOption key={panel} panel={panel} present={present} onPick={openPanel} />
              ))}
            </>
          )}
        </div>
      </AnchoredPopover>
    </div>
  );
});

function PanelOption({
  panel,
  present,
  onPick,
}: {
  panel: AnyPanelId;
  present: (panel: AnyPanelId) => ReturnType<typeof panelPresentation>;
  onPick: (panel: AnyPanelId) => void;
}) {
  const { Icon, label, description, testKey } = present(panel);
  return (
    <button
      type="button"
      role="option"
      aria-selected={false}
      data-testid={`workspace-tab-option-${testKey}`}
      data-kind={isPluginPanelId(panel) ? "plugin" : "builtin"}
      onClick={() => onPick(panel)}
      className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-bg-tertiary"
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
      <span className="min-w-0 flex-1">
        <span className="block text-xs text-text-primary">{label}</span>
        <span className="block text-[11px] text-text-tertiary">{description}</span>
      </span>
      <Plus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-tertiary" />
    </button>
  );
}

/** 「+」里的全部面板（给测试和别的入口用） */
export const WORKSPACE_PANELS = ALL_PANELS;
