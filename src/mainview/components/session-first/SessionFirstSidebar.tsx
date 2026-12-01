/**
 * 会话优先侧栏（2026-12-01 第 1 期 PR-B）：首页和聊天视图共用同一个左栏，按会话组织而不是按项目。
 *
 * 四段：最近（按时间）/ 分组（按项目）/ 筛选（运行中 · 待处理 · 置顶 · 未读 · 今天 · 子任务）/ 自动化。
 * 每行见 SessionRow；父会话下挂子任务行（SubagentRow），DelegationBadge 的「定位高亮」在这里消费 revealTarget。
 * 列表 = 服务端最近 ∪ 已打开项目的完整列表（mergeSessionLists），所以老侧栏"本项目一个会话都不丢"保住了。
 * 宽度 244px（用户定：别太宽），手机上是抽屉；聊天视图可以在底部挂档位 / 模型等控制（bottomSlot）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Folder, PanelLeft, PanelLeftClose, Plus, Search, Settings, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta } from "../../../shared/modules/project";
import { useNotificationStore } from "../../stores/use-notification-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useHomeStore } from "../../stores/use-home-store";
import { useSubagentStore } from "../../stores/use-subagent-store";
import { useUnreadStore } from "../../stores/use-unread-store";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { openSessionByMeta } from "../../lib/session-first-actions";
import {
  filterSessions,
  groupSessionsByProject,
  isSubagentSession,
  mergeSessionLists,
  type SidebarFilter,
  type SidebarSegment,
} from "../../lib/session-list";
import { useBranchLabels } from "../../hooks/useBranchLabels";
import { isSessionDeleted } from "../../hooks/useRecentSessions";
import { cx } from "../../lib/classes";
import { PanelPinButton } from "../primitives/PanelPinButton";
import { AutomationsSegment } from "./AutomationsSegment";
import { SessionRow, projectLabel } from "./SessionRow";

export const SIDEBAR_WIDTH = 244;

const SEGMENTS: Array<{ id: SidebarSegment; key: string }> = [
  { id: "recent", key: "sidebar.recent" },
  { id: "groups", key: "sidebar.groups" },
  { id: "filters", key: "sidebar.filters" },
  { id: "automations", key: "sidebar.automations" },
];

const FILTERS: Array<{ id: SidebarFilter; key: string }> = [
  { id: "all", key: "sidebar.filterAll" },
  { id: "running", key: "sidebar.filterRunning" },
  { id: "pending", key: "sidebar.filterPending" },
  { id: "pinned", key: "sidebar.filterPinned" },
  { id: "unread", key: "sidebar.filterUnread" },
  { id: "today", key: "sidebar.filterToday" },
  { id: "subtasks", key: "sidebar.filterSubtasks" },
];

const SEGMENT_CLASS = cx(
  "flex-1 inline-flex items-center justify-center rounded-md text-xs text-text-secondary",
  "h-7 max-sm:h-11 transition-colors cursor-pointer",
  "hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
);

interface SessionFirstSidebarProps {
  width: number;
  overlay: boolean;
  className?: string;
  /** 服务端的跨项目"最近"（layout 统一拉一次） */
  sessions: SessionMeta[];
  loading: boolean;
  truncated: boolean;
  /** 聊天视图：底部挂档位 / 模型等控制 */
  bottomSlot?: ReactNode;
  /** 首页：打开设置 */
  onOpenSettings?: () => void;
  /** 聊天视图：自动化段「新建」跳到状态面板的 Loop 段 */
  onCreateAutomation?: () => void;
}

export function SessionFirstSidebar({
  width,
  overlay,
  className,
  sessions,
  loading,
  truncated,
  bottomSlot,
  onOpenSettings,
  onCreateAutomation,
}: SessionFirstSidebarProps) {
  const { t } = useTranslation("home");
  const [segment, setSegment] = useState<SidebarSegment>("recent");
  const [filter, setFilter] = useState<SidebarFilter>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [flashSubsessionId, setFlashSubsessionId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const statuses = useSessionStore((s) => s.sessionStatusMap);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const subsessionsByParent = useSubagentStore((s) => s.subsessionsByParent);
  const revealTarget = useSubagentStore((s) => s.revealTarget);
  const unread = useUnreadStore((s) => s.unread);
  const hideSession = useLayoutStore((s) => s.hideSession);
  const sessionPanel = useLayoutStore((s) => s.sessionPanel);
  const openHome = useHomeStore((s) => s.openHome);
  const push = useNotificationStore((s) => s.push);
  const isPinned = sessionPanel === "pinned";

  const defaultSpaceLabel = useCallback((date: string) => t("tab.defaultSpace", { date }), [t]);
  const labelFor = useCallback(
    (projectPath: string) => projectLabel(projectPath, defaultSpaceLabel),
    [defaultSpaceLabel],
  );

  // 服务端最近 ∪ 已打开项目的完整列表（本地刚删的先挡掉，不等扫描）
  const all = useMemo(
    () =>
      mergeSessionLists(
        sessions.filter((s) => !isSessionDeleted(s.sessionId)),
        Object.values(sessionsByProject ?? {}).flat(),
      ),
    [sessions, sessionsByProject],
  );
  const isUnread = useCallback((id: string) => unread[id] !== undefined, [unread]);
  const visible = useMemo(
    () =>
      filterSessions(all, {
        segment,
        filter,
        search,
        statuses: statuses ?? {},
        isUnread,
        now: Date.now(),
      }),
    [all, segment, filter, search, statuses, isUnread],
  );
  const groups = useMemo(
    () => (segment === "groups" ? groupSessionsByProject(visible, labelFor) : []),
    [visible, segment, labelFor],
  );
  const branches = useBranchLabels(visible.map((s) => s.projectPath));

  const mainCount = useMemo(() => all.filter((s) => !isSubagentSession(s)).length, [all]);
  const projectCount = useMemo(() => new Set(all.map((s) => s.projectPath)).size, [all]);

  const openRecent = useCallback(
    (session: SessionMeta) => {
      void openSessionByMeta(session, defaultSpaceLabel).catch((err: unknown) => {
        push({ message: err instanceof Error ? err.message : String(err), level: "error" });
      });
      const layout = useLayoutStore.getState();
      if (layout.breakpoint === "mobile" && layout.sessionPanel === "visible") layout.hideSession();
    },
    [defaultSpaceLabel, push],
  );

  const toggleSubagents = useCallback((session: SessionMeta) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(session.sessionId)) next.delete(session.sessionId);
      else next.add(session.sessionId);
      return next;
    });
    void useSubagentStore.getState().loadSubsessions(session.sessionPath);
  }, []);

  // DelegationBadge「定位高亮」：展开父行 → 等子任务行渲染出来 → 滚到中间 → 闪一下
  useEffect(() => {
    if (!revealTarget) return;
    const { parentSessionPath, subsessionId } = revealTarget;
    const parent = all.find((s) => s.sessionPath === parentSessionPath);
    if (parent) {
      setExpandedIds((prev) => new Set(prev).add(parent.sessionId));
      void useSubagentStore.getState().loadSubsessions(parent.sessionPath);
    }
    // 目标行可能被筛掉 / 在别的段里：切回"最近 · 全部"并清掉搜索，保证它渲染出来
    setSegment("recent");
    setFilter("all");
    setSearch("");
    let raf = 0;
    let attempts = 0;
    let flashTimer = 0;
    const locate = () => {
      const el = document.querySelector<HTMLElement>(
        `[data-testid="subagent-item-${subsessionId}"]`,
      );
      const rootRow =
        el ?? document.querySelector<HTMLElement>(`[data-testid="recent-session-${subsessionId}"]`);
      if (!rootRow) {
        if (attempts++ < 90) raf = requestAnimationFrame(locate);
        return;
      }
      rootRow.scrollIntoView({ block: "center", behavior: "smooth" });
      if (el) setFlashSubsessionId(subsessionId);
      flashTimer = window.setTimeout(() => setFlashSubsessionId(null), 2000);
    };
    raf = requestAnimationFrame(locate);
    return () => {
      cancelAnimationFrame(raf);
      if (flashTimer) window.clearTimeout(flashTimer);
    };
  }, [revealTarget, all]);

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  // 自动化段用哪个会话跑 channel：当前会话，没有就最近的一个非子任务会话
  const carrierSessionId =
    activeSessionId ?? all.find((s) => !isSubagentSession(s))?.sessionId ?? null;

  const renderRow = (session: SessionMeta) => {
    const subs = subsessionsByParent?.[session.sessionPath];
    const expanded = expandedIds.has(session.sessionId);
    return (
      <SessionRow
        key={session.sessionId}
        session={session}
        status={statuses?.[session.sessionId] ?? session.status}
        active={session.sessionId === activeSessionId}
        unread={isUnread(session.sessionId)}
        branch={branches[session.projectPath]}
        subagents={subs}
        subagentsExpanded={expanded}
        flashSubsessionId={flashSubsessionId}
        actions={{ onOpen: openRecent, onToggleSubagents: toggleSubagents }}
      />
    );
  };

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
      data-testid="session-sidebar"
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-border-primary shrink-0">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-semibold tracking-wide text-text-primary">
            {t("sidebar.sessions")}
          </span>
          <span className="shrink-0 rounded-full bg-surface-dim px-1.5 py-0.5 font-mono text-[10px] text-text-tertiary">
            {mainCount}
          </span>
          <span className="hidden truncate text-[10px] text-text-tertiary sm:inline">
            {t("sidebar.projectCount", { count: projectCount })}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid="new-session-button"
            onClick={(e) => {
              e.stopPropagation();
              openHome({ contextSessionId: useSessionStore.getState().activeSessionId });
            }}
            className="rounded-md p-1.5 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
            title={t("sidebar.newChat")}
            aria-label={t("sidebar.newChat")}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="session-search-toggle"
            onClick={(e) => {
              e.stopPropagation();
              setSearchOpen((v) => !v);
              if (searchOpen) setSearch("");
            }}
            className={cx(
              "rounded-md p-1.5 transition-colors hover:bg-surface-hover",
              searchOpen ? "text-text-primary" : "text-text-tertiary hover:text-text-primary",
            )}
            title={t("sidebar.search")}
            aria-label={t("sidebar.search")}
            aria-expanded={searchOpen}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              data-testid="settings-open-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSettings();
              }}
              className="rounded-md p-1.5 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
              aria-label={t("sidebar.settings")}
              title={t("sidebar.settings")}
            >
              <Settings className="h-3.5 w-3.5" />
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
              className="rounded-md p-1.5 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
              title={t("sidebar.closePanel")}
              aria-label={t("sidebar.closePanel")}
            >
              <PanelLeft className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                useLayoutStore.getState().toggleSessionCollapse();
              }}
              className="rounded-md p-1.5 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary max-sm:hidden"
              title={t("sidebar.collapseSidebar")}
              aria-label={t("sidebar.collapseSidebar")}
              data-testid="sidebar-collapse"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="shrink-0 px-2 pb-1 pt-2">
        <div
          role="tablist"
          aria-label={t("sidebar.segments")}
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
                data-testid={`sidebar-segment-${item.id}`}
              >
                {t(item.key)}
              </button>
            );
          })}
        </div>
        {searchOpen && (
          <div className="relative mt-1.5">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-text-tertiary" />
            <input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearch("");
                  setSearchOpen(false);
                }
              }}
              placeholder={t("sidebar.searchPlaceholder")}
              className="h-8 w-full rounded-md border border-border-primary bg-bg-elevated pl-7 pr-7 text-xs text-text-primary outline-none placeholder:text-text-tertiary focus:border-border-focus max-sm:h-11"
              data-testid="session-search"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-text-tertiary hover:text-text-primary"
                aria-label={t("sidebar.clearSearch")}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
        {segment === "filters" && (
          <div className="mt-1.5 flex flex-wrap gap-1" data-testid="sidebar-filter-chips">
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
                  data-testid={`sidebar-filter-${item.id}`}
                >
                  {t(item.key)}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {segment === "automations" ? (
        <div className="flex-1 overflow-y-auto">
          <AutomationsSegment carrierSessionId={carrierSessionId} onCreate={onCreateAutomation} />
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto px-1.5 pb-2" data-testid="session-list">
          {loading && all.length === 0 ? (
            <div className="px-2 py-3 text-xs text-text-tertiary">{t("sidebar.loading")}</div>
          ) : all.length === 0 ? (
            <div className="px-2 py-3 text-xs text-text-tertiary">{t("sidebar.empty")}</div>
          ) : visible.length === 0 ? (
            <div className="px-2 py-3 text-xs text-text-tertiary">{t("sidebar.noMatch")}</div>
          ) : segment === "groups" ? (
            groups.map((group) => (
              <div key={group.projectPath} className="mb-1" data-testid="sidebar-session-group">
                <div
                  className="flex items-center gap-1 px-1.5 py-1 text-[11px] font-medium text-text-secondary"
                  title={group.projectPath}
                >
                  <Folder className="h-3 w-3 shrink-0 text-text-tertiary" />
                  <span className="truncate">{group.label}</span>
                  {branches[group.projectPath] && (
                    <span className="inline-flex min-w-0 items-center gap-0.5 font-normal text-text-tertiary">
                      <span aria-hidden>·</span>
                      <span className="truncate">{branches[group.projectPath]}</span>
                    </span>
                  )}
                  <span className="ml-auto text-[10px] text-text-tertiary">
                    {group.sessions.length}
                  </span>
                </div>
                {group.sessions.map(renderRow)}
              </div>
            ))
          ) : (
            visible.map(renderRow)
          )}
          {truncated && all.length > 0 && (
            <div className="px-2 pt-2 text-[11px] text-text-tertiary">{t("sidebar.more")}</div>
          )}
        </div>
      )}

      {bottomSlot}
    </div>
  );
}
