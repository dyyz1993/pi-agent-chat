/**
 * 会话优先侧栏折叠后的图标栏（56px，2026-12-01 第 1 期 PR-B）。
 * 折叠不再是"整列消失"：最近几个会话变成状态圆点（首字 + 运行中转圈 + 未读点），点一下就进去；
 * 顶部「+」新会话，底部展开回完整侧栏。
 */
import { memo } from "react";
import { Loader2, PanelLeftOpen, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta } from "../../../shared/modules/project";
import { useNotificationStore } from "../../stores/use-notification-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useHomeStore } from "../../stores/use-home-store";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { openSessionByMeta } from "../../lib/session-first-actions";
import { isSubagentSession, rowStatusOf, sortSessionsForSidebar } from "../../lib/session-list";
import { sessionRowTitle } from "./SessionRow";
import { cx } from "../../lib/classes";

export const SIDEBAR_RAIL_WIDTH = 56;
const RAIL_ITEMS = 9;

interface SessionRailProps {
  sessions: SessionMeta[];
  unread: (sessionId: string) => boolean;
}

export const SessionRail = memo(function SessionRail({ sessions, unread }: SessionRailProps) {
  const { t } = useTranslation("home");
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const statuses = useSessionStore((s) => s.sessionStatusMap);
  const openHome = useHomeStore((s) => s.openHome);
  const push = useNotificationStore((s) => s.push);

  const top = sortSessionsForSidebar(sessions.filter((s) => !isSubagentSession(s))).slice(
    0,
    RAIL_ITEMS,
  );

  return (
    <div
      className="z-20 flex w-14 shrink-0 flex-col items-center border-r border-border-primary bg-bg-secondary py-2"
      data-testid="session-rail"
    >
      <button
        type="button"
        onClick={() => openHome({ contextSessionId: useSessionStore.getState().activeSessionId })}
        className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
        title={t("sidebar.newChat")}
        aria-label={t("sidebar.newChat")}
      >
        <Plus className="h-4 w-4" />
      </button>
      <div className="flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-hidden">
        {top.map((session) => {
          const rowStatus = rowStatusOf(session, statuses ?? {});
          const title = sessionRowTitle(session, t("sidebar.emptySession"));
          const hasUnread = unread(session.sessionId) && session.sessionId !== activeSessionId;
          return (
            <button
              key={session.sessionId}
              type="button"
              onClick={() =>
                openSessionByMeta(session).catch((err: unknown) => {
                  push({
                    message: err instanceof Error ? err.message : String(err),
                    level: "error",
                  });
                })
              }
              className={cx(
                "relative flex h-8 w-8 items-center justify-center rounded-full text-[11px] font-semibold transition-colors",
                session.sessionId === activeSessionId
                  ? "bg-accent text-white"
                  : "bg-surface-dim text-text-secondary hover:bg-surface-hover hover:text-text-primary",
              )}
              title={title}
              aria-label={title}
              aria-current={session.sessionId === activeSessionId ? "true" : undefined}
              data-testid={`rail-session-${session.sessionId}`}
            >
              {rowStatus === "running" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              ) : (
                <span className="truncate">{title.slice(0, 1).toUpperCase() || "?"}</span>
              )}
              {rowStatus === "pending" && (
                <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-status-warning ring-2 ring-bg-secondary" />
              )}
              {hasUnread && (
                <span
                  className={cx(
                    "absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-bg-secondary",
                    rowStatus === "pending" && "-top-0.5 -left-0.5 right-auto",
                  )}
                  data-testid="rail-unread-dot"
                />
              )}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={() => useLayoutStore.getState().toggleSessionCollapse()}
        className="mt-2 flex h-9 w-9 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
        title={t("sidebar.expandSidebar")}
        aria-label={t("sidebar.expandSidebar")}
        data-testid="sidebar-expand"
      >
        <PanelLeftOpen className="h-4 w-4" />
      </button>
    </div>
  );
});
