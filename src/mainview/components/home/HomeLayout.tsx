/**
 * 会话优先首页的布局（第 1 期）：左栏（跨项目会话列表）+ 主区（输入框 + 胶囊）。
 * 桌面左栏固定 244px；手机 / 平板上是抽屉（85% 宽、上限 320px），主区左上角有按钮打开它。
 * 没有项目 tab 栏——首页只认会话；进入某个会话后回到 MainLayout（那里有 tab）。
 */
import { PanelLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta } from "../../../shared/modules/project";
import { useNotificationStore } from "../../stores/use-notification-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { openSessionByMeta } from "../../lib/session-first-actions";
import { useRecentSessions } from "../../hooks/useRecentSessions";
import { HomeSidebar, HOME_SIDEBAR_WIDTH } from "./HomeSidebar";
import { HomeView } from "./HomeView";

interface HomeLayoutProps {
  onOpenProjectPicker: () => void;
  onOpenSettings: () => void;
}

export function HomeLayout({ onOpenProjectPicker, onOpenSettings }: HomeLayoutProps) {
  const { t } = useTranslation("home");
  const breakpoint = useLayoutStore((s) => s.breakpoint);
  const contentWidth = useLayoutStore((s) => s.contentWidth);
  const sessionPanel = useLayoutStore((s) => s.sessionPanel);
  const sessionCollapsed = useLayoutStore((s) => s.sessionCollapsed);
  const showSession = useLayoutStore((s) => s.showSession);
  const hideSession = useLayoutStore((s) => s.hideSession);
  const push = useNotificationStore((s) => s.push);
  const { sessions, loading, truncated } = useRecentSessions();
  const statuses = useSessionStore((s) => s.sessionStatusMap);

  const isMobile = breakpoint === "mobile";
  const isTablet = breakpoint === "tablet";
  const drawerOverlay = (isMobile || isTablet) && sessionPanel === "visible";
  const sidebarVisible =
    sessionPanel !== "hidden" && !sessionCollapsed && (!isMobile || sessionPanel === "visible");

  const openRecent = (session: SessionMeta) => {
    void openSessionByMeta(session, (date) => t("tab.defaultSpace", { date })).catch(
      (err: unknown) => {
        push({ message: err instanceof Error ? err.message : String(err), level: "error" });
      },
    );
  };

  return (
    <div className="app-shell bg-bg-primary text-text-primary flex h-screen overflow-hidden">
      <div className="flex-1 min-h-0 flex relative overflow-hidden">
        {drawerOverlay && (
          <div
            className="absolute inset-0 bg-bg-overlay backdrop-blur-sm z-10 animate-in fade-in duration-150"
            onClick={hideSession}
          />
        )}
        {sidebarVisible && (
          <HomeSidebar
            width={
              isMobile || drawerOverlay
                ? Math.min(320, Math.round(contentWidth * 0.85))
                : HOME_SIDEBAR_WIDTH
            }
            overlay={drawerOverlay}
            className={drawerOverlay ? "animate-slide-in-left" : undefined}
            onOpenSettings={onOpenSettings}
            sessions={sessions}
            loading={loading}
            truncated={truncated}
          />
        )}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden relative">
          {!sidebarVisible && (
            <button
              type="button"
              onClick={showSession}
              className="absolute left-2 top-2 z-10 flex h-11 w-11 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
              title={t("sidebar.openSessionList")}
              aria-label={t("sidebar.openSessionList")}
              data-testid="home-open-sidebar"
            >
              <PanelLeft className="h-4 w-4" />
            </button>
          )}
          <HomeView
            recent={sessions}
            statuses={statuses}
            onOpenSession={openRecent}
            onOpenProjectPicker={onOpenProjectPicker}
          />
        </div>
      </div>
    </div>
  );
}
