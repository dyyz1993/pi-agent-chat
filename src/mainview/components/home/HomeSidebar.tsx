/**
 * 会话优先首页的左栏（第 1 期）：跨项目的会话列表，按会话组织而不是按项目。
 * 三段：最近（按时间）/ 分组（按项目）/ 筛选（运行中 · 置顶 · 今天）；「自动化」段第 3 期接 loop-scheduler。
 * 宽度固定 244px（用户定：别太宽），手机上是抽屉。
 */
import { useCallback, useMemo, useState } from "react";
import { Folder, PanelLeft, PanelLeftClose, Plus, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta } from "../../../shared/modules/project";
import { useNotificationStore } from "../../stores/use-notification-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useHomeStore } from "../../stores/use-home-store";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { openSessionByMeta } from "../../lib/session-first-actions";
import { cx } from "../../lib/classes";
import {
  filterRecentSessions,
  groupRecentSessions,
  type RecentSegment,
} from "../../hooks/useRecentSessions";
import { SessionRow, projectLabel } from "./SessionRow";
import { PanelPinButton } from "../primitives/PanelPinButton";

export const HOME_SIDEBAR_WIDTH = 244;

type Filter = "all" | "running" | "pinned" | "today";

const SEGMENTS: Array<{ id: RecentSegment; key: string }> = [
  { id: "recent", key: "sidebar.recent" },
  { id: "groups", key: "sidebar.groups" },
  { id: "filters", key: "sidebar.filters" },
];

const FILTERS: Array<{ id: Filter; key: string | null }> = [
  { id: "all", key: null },
  { id: "running", key: "sidebar.filterRunning" },
  { id: "pinned", key: "sidebar.filterPinned" },
  { id: "today", key: "sidebar.filterToday" },
];

const SEGMENT_CLASS = cx(
  "flex-1 inline-flex items-center justify-center rounded-md text-xs text-text-secondary",
  "h-7 max-sm:h-11 transition-colors cursor-pointer",
  "hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
);

interface HomeSidebarProps {
  width: number;
  overlay: boolean;
  className?: string;
  onOpenSettings?: () => void;
  /** 跨项目"最近"（HomeLayout 统一拉一次，主区和侧栏共用） */
  sessions: SessionMeta[];
  loading: boolean;
  truncated: boolean;
}

export function HomeSidebar({
  width,
  overlay,
  className,
  onOpenSettings,
  sessions,
  loading,
  truncated,
}: HomeSidebarProps) {
  const { t } = useTranslation("home");
  const [segment, setSegment] = useState<RecentSegment>("recent");
  const [filter, setFilter] = useState<Filter>("all");
  const statuses = useSessionStore((s) => s.sessionStatusMap);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const hideSession = useLayoutStore((s) => s.hideSession);
  const sessionPanel = useLayoutStore((s) => s.sessionPanel);
  const isPinned = sessionPanel === "pinned";
  const openHome = useHomeStore((s) => s.openHome);
  const push = useNotificationStore((s) => s.push);

  const defaultSpaceLabel = useCallback((date: string) => t("tab.defaultSpace", { date }), [t]);
  const labelFor = useCallback(
    (projectPath: string) => projectLabel(projectPath, defaultSpaceLabel),
    [defaultSpaceLabel],
  );

  const visible = useMemo(
    () => filterRecentSessions(sessions, statuses, segment, filter, Date.now()),
    [sessions, statuses, segment, filter],
  );
  const groups = useMemo(
    () => (segment === "groups" ? groupRecentSessions(visible, labelFor) : []),
    [visible, segment, labelFor],
  );

  const openRecent = (session: SessionMeta) => {
    void openSessionByMeta(session, defaultSpaceLabel).catch((err: unknown) => {
      push({ message: err instanceof Error ? err.message : String(err), level: "error" });
    });
  };

  const projectCount = useMemo(() => new Set(sessions.map((s) => s.projectPath)).size, [sessions]);

  return (
    <div
      className={cx(
        "flex flex-col bg-bg-secondary border-r border-border-primary z-20",
        overlay &&
          "animate-slide-in-left shadow-xl shadow-black/10 dark:shadow-black/30 will-change-transform overflow-hidden",
        className,
      )}
      style={overlay ? { position: "absolute", left: 0, top: 0, bottom: 0, width } : { width }}
      onClick={(e) => e.stopPropagation()}
      data-testid="home-sidebar"
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-border-primary shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs font-semibold text-text-primary tracking-wide truncate">
            {t("sidebar.recent")}
          </span>
          <span className="text-[10px] text-text-tertiary bg-surface-dim px-1.5 py-0.5 rounded-full font-mono shrink-0">
            {sessions.length}
          </span>
          <span className="text-[10px] text-text-tertiary truncate hidden sm:inline">
            {t("sidebar.projectCount", { count: projectCount })}
          </span>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            data-testid="new-session-button"
            onClick={(e) => {
              e.stopPropagation();
              openHome({ contextSessionId: useSessionStore.getState().activeSessionId });
            }}
            className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors"
            title={t("sidebar.newChat")}
            aria-label={t("sidebar.newChat")}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSettings();
              }}
              className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors"
              aria-label={t("sidebar.settings")}
              title={t("sidebar.settings")}
            >
              <Settings className="w-3.5 h-3.5" />
            </button>
          )}
          <PanelPinButton isPinned={isPinned} onToggle={useLayoutStore.getState().toggleSession} />
          {overlay ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                hideSession();
              }}
              className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors"
              title={t("sidebar.closePanel")}
              aria-label={t("sidebar.closePanel")}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                useLayoutStore.getState().toggleSessionCollapse();
              }}
              className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors max-sm:hidden"
              title={t("sidebar.openSessionList")}
              aria-label={t("sidebar.openSessionList")}
            >
              <PanelLeftClose className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="px-2 pt-2 pb-1 shrink-0">
        <div
          role="tablist"
          aria-label={t("sidebar.recent")}
          className="flex gap-0.5 rounded-lg bg-surface-dim p-0.5"
        >
          {SEGMENTS.map((item) => {
            const selected = segment === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={cx(
                  SEGMENT_CLASS,
                  selected
                    ? "bg-bg-elevated text-text-primary shadow-sm shadow-black/5"
                    : "text-text-tertiary",
                )}
                onClick={() => setSegment(item.id)}
                data-testid={`home-segment-${item.id}`}
              >
                {t(item.key)}
              </button>
            );
          })}
        </div>
        {segment === "filters" && (
          <div className="mt-1.5 flex flex-wrap gap-1" data-testid="home-filter-chips">
            {FILTERS.map((item) => {
              const selected = filter === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  className={cx(
                    "rounded-full border px-2 py-0.5 text-[11px] transition-colors cursor-pointer max-sm:min-h-[44px] max-sm:px-3",
                    selected
                      ? "border-accent/60 bg-accent/10 text-accent"
                      : "border-border-primary text-text-secondary hover:border-border-focus hover:text-text-primary",
                  )}
                  onClick={() => setFilter(item.id)}
                >
                  {item.key ? t(item.key) : t("sidebar.recent")}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-1.5 pb-2" data-testid="home-session-list">
        {loading && sessions.length === 0 ? (
          <div className="px-2 py-3 text-xs text-text-tertiary">{t("sidebar.loading")}</div>
        ) : sessions.length === 0 ? (
          <div className="px-2 py-3 text-xs text-text-tertiary">{t("sidebar.empty")}</div>
        ) : visible.length === 0 ? (
          <div className="px-2 py-3 text-xs text-text-tertiary">{t("sidebar.noMatch")}</div>
        ) : segment === "groups" ? (
          groups.map((group) => (
            <div key={group.projectPath} className="mb-1" data-testid="home-session-group">
              <div
                className="flex items-center gap-1 px-1.5 py-1 text-[11px] font-medium text-text-secondary"
                title={group.projectPath}
              >
                <Folder className="h-3 w-3 shrink-0 text-text-tertiary" />
                <span className="truncate">{group.label}</span>
                <span className="ml-auto text-[10px] text-text-tertiary">
                  {group.sessions.length}
                </span>
              </div>
              {group.sessions.map((session) => (
                <SessionRow
                  key={session.sessionId}
                  session={session}
                  status={statuses[session.sessionId] ?? session.status}
                  active={session.sessionId === activeSessionId}
                  onClick={openRecent}
                />
              ))}
            </div>
          ))
        ) : (
          visible.map((session) => (
            <SessionRow
              key={session.sessionId}
              session={session}
              status={statuses[session.sessionId] ?? session.status}
              active={session.sessionId === activeSessionId}
              onClick={openRecent}
            />
          ))
        )}
        {truncated && sessions.length > 0 && (
          <div className="px-2 pt-2 text-[11px] text-text-tertiary">{t("sidebar.more")}</div>
        )}
      </div>
    </div>
  );
}
