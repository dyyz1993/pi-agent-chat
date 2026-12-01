/**
 * 工作区页签条（会话优先第 2 期 PR-E）：聊天内容区顶上一条浏览器式页签——「对话」+ 可关闭的面板页签
 * （从「+」加，关了从「+」恢复）+ 右边「待处理 N」（有待处理的审批 / 选择时才出现，点开「审批」页签）。
 * 面板本身由 WorkspacePanel 画在内容区里；这条只管页签和状态（stores/use-workspace-tabs-store.ts）。
 */
import { memo, useCallback, useRef, useState } from "react";
import { AlertCircle, MessageSquare, Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AnchoredPopover } from "../primitives/AnchoredPopover";
import { useProjectPendingCount } from "../chat/UIPendingCenter";
import {
  ALL_PANELS,
  MORE_PANELS,
  PRIMARY_PANELS,
  useWorkspaceTabsStore,
  type WorkspacePanelId,
} from "../../stores/use-workspace-tabs-store";
import { WORKSPACE_PANEL_ICONS } from "../right-sidebar/PanelContent";

const EMPTY_TABS: readonly WorkspacePanelId[] = [];

export const WorkspaceTabs = memo(function WorkspaceTabs({ sessionId }: { sessionId: string | null }) {
  const { t } = useTranslation("sidebar");
  const tabs = useWorkspaceTabsStore((s) =>
    sessionId ? (s.tabsBySession[sessionId] ?? EMPTY_TABS) : EMPTY_TABS,
  );
  const active = useWorkspaceTabsStore((s) => (sessionId ? s.activeBySession[sessionId] : undefined)) ?? "chat";
  const pendingCount = useProjectPendingCount();
  const [menuOpen, setMenuOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);

  const openPanel = useCallback(
    (panel: WorkspacePanelId) => {
      if (sessionId) useWorkspaceTabsStore.getState().openPanel(sessionId, panel);
      setMenuOpen(false);
    },
    [sessionId],
  );
  const closePanel = useCallback(
    (panel: WorkspacePanelId) => {
      if (sessionId) useWorkspaceTabsStore.getState().closePanel(sessionId, panel);
    },
    [sessionId],
  );

  const availablePrimary = PRIMARY_PANELS.filter((p) => !tabs.includes(p));
  const availableMore = MORE_PANELS.filter((p) => !tabs.includes(p));
  const label = (panel: WorkspacePanelId) => t(`workspace.panel.${panel}`);

  return (
    <div
      role="tablist"
      aria-label={t("workspace.tablist")}
      data-testid="workspace-tabs"
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border-primary bg-bg-secondary px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <button
        type="button"
        role="tab"
        aria-selected={active === "chat"}
        data-testid="workspace-tab-chat"
        onClick={() => sessionId && useWorkspaceTabsStore.getState().activateChat(sessionId)}
        className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] whitespace-nowrap border transition-colors ${
          active === "chat"
            ? "border-border-primary bg-bg-elevated font-medium text-text-primary"
            : "border-transparent text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
        }`}
      >
        <MessageSquare className="h-3.5 w-3.5" />
        {t("workspace.chat")}
      </button>

      {tabs.map((panel) => {
        const Icon = WORKSPACE_PANEL_ICONS[panel];
        const selected = active === panel;
        return (
          <span key={panel} className="inline-flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`workspace-tab-${panel}`}
              title={label(panel)}
              onClick={() => openPanel(panel)}
              className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-[13px] whitespace-nowrap transition-colors ${
                selected
                  ? "border-border-primary bg-bg-elevated font-medium text-text-primary"
                  : "border-transparent text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label(panel)}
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
                aria-label={t("workspace.closeTab", { name: label(panel) })}
                title={t("workspace.closeTab", { name: label(panel) })}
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
        onClick={() => setMenuOpen((open) => !open)}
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
        data-testid="workspace-tab-menu"
      >
        <div className="p-1" role="listbox">
          {availablePrimary.length === 0 && availableMore.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-text-tertiary">{t("workspace.allAdded")}</div>
          ) : (
            <>
              <div className="px-2.5 pb-1 pt-1.5 text-[11px] text-text-tertiary">
                {t("workspace.add")}
                <span className="ml-2 text-text-tertiary/80">{t("workspace.addedHint")}</span>
              </div>
              {availablePrimary.map((panel) => (
                <PanelOption key={panel} panel={panel} onPick={openPanel} />
              ))}
              {availableMore.length > 0 && (
                <div className="px-2.5 pb-1 pt-2 text-[11px] text-text-tertiary">{t("workspace.more")}</div>
              )}
              {availableMore.map((panel) => (
                <PanelOption key={panel} panel={panel} onPick={openPanel} />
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
  onPick,
}: {
  panel: WorkspacePanelId;
  onPick: (panel: WorkspacePanelId) => void;
}) {
  const { t } = useTranslation("sidebar");
  const Icon = WORKSPACE_PANEL_ICONS[panel];
  return (
    <button
      type="button"
      role="option"
      aria-selected={false}
      data-testid={`workspace-tab-option-${panel}`}
      onClick={() => onPick(panel)}
      className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-bg-tertiary"
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
      <span className="min-w-0 flex-1">
        <span className="block text-xs text-text-primary">{t(`workspace.panel.${panel}`)}</span>
        <span className="block text-[11px] text-text-tertiary">{t(`workspace.panelDesc.${panel}`)}</span>
      </span>
      <Plus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-tertiary" />
    </button>
  );
}

/** 「+」里的全部面板（给测试和别的入口用） */
export const WORKSPACE_PANELS = ALL_PANELS;
