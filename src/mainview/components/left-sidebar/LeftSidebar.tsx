import { Plus, PanelLeft, PanelLeftClose } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useHomeStore } from "../../stores/use-home-store";
import { SessionSidebar } from "../session-sidebar/SessionSidebar";
import { SidebarBottomControls } from "./SidebarBottomControls";
import { PanelPinButton } from "../primitives/PanelPinButton";

interface LeftSidebarProps {
  width: number;
  overlay: boolean;
  className?: string;
}

export function LeftSidebar({ width, overlay, className }: LeftSidebarProps) {
  const { t } = useTranslation("sidebar");
  const sessionPanel = useLayoutStore((s) => s.sessionPanel);
  const toggleSession = useLayoutStore((s) => s.toggleSession);

  const isPinned = sessionPanel === "pinned";
  const hideSession = useLayoutStore((s) => s.hideSession);

  // 「+」= 新会话的输入框（首页），不是立刻建会话：用户打字按下发送才建，
  // 新会话默认沿用当前会话的空间和参数（会话优先首页第 1 期）
  const handleNewSession = () =>
    useHomeStore
      .getState()
      .openHome({ contextSessionId: useSessionStore.getState().activeSessionId });

  return (
    <div
      className={`flex flex-col bg-bg-secondary border-r border-border-primary z-20 ${
        overlay
          ? "animate-slide-in-left shadow-xl shadow-black/10 dark:shadow-black/30 will-change-transform overflow-hidden"
          : ""
      }${className ? ` ${className}` : ""}`}
      style={overlay ? { position: "absolute", left: 0, top: 0, bottom: 0, width } : { width }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-border-primary shrink-0">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-text-primary tracking-wide"></span>
          <span className="text-[10px] text-text-tertiary bg-surface-dim px-1.5 py-0.5 rounded-full font-mono">
            {useSessionCount()}
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            data-testid="new-session-button"
            onClick={(e) => {
              e.stopPropagation();
              handleNewSession();
            }}
            className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors"
            title={t("newSession")}
            aria-label={t("newSession")}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          <PanelPinButton isPinned={isPinned} onToggle={toggleSession} />
          {overlay ? (
            <button
              onClick={(e) => {
                e.stopPropagation();
                hideSession();
              }}
              className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors"
              title={t("closePanel")}
              aria-label={t("closePanel")}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              onClick={(e) => {
                e.stopPropagation();
                useLayoutStore.getState().toggleSessionCollapse();
              }}
              className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors max-sm:hidden"
              title={t("collapseSidebar")}
              aria-label={t("collapseSidebar")}
            >
              <PanelLeftClose className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-hidden">
        <SessionSidebar />
      </div>

      <SidebarBottomControls />
    </div>
  );
}

function useSessionCount(): number {
  const sessions = useSessionStore((s) => {
    const tab = s.projectTabs.find((t) => t.id === s.activeProjectId);
    if (!tab) return 0;
    return (s.sessionsByProject[tab.path] || []).length;
  });
  return sessions;
}
