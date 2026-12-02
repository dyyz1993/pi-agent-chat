/**
 * 会话优先侧栏（2026-12-01 第 1 期 PR-B）：首页和聊天视图共用同一个左栏，按会话组织而不是按项目。
 *
 * 四段：最近（按时间）/ 分组（按项目）/ 筛选（运行中 · 待处理 · 置顶 · 未读 · 今天 · 子任务）/ 自动化。
 * 每行见 SessionRow；父会话下挂子任务行（SubagentRow），DelegationBadge 的「定位高亮」在这里消费 revealTarget。
 * 列表 = 服务端最近 ∪ 已打开项目的完整列表（mergeSessionLists），所以老侧栏"本项目一个会话都不丢"保住了。
 * 宽度 244px（用户定：别太宽），手机上是抽屉。
 * 外观照原型 v7 的 renderSidebar（第 4 期 K1）：品牌头（π pi · 收起 · ＋ 新会话）/ 搜索框常驻 / 分段切换
 * （最近 · 分组 · 筛选 · 自动化）/ 底部一行（机器在线状态 · 设置）。老的底部控制那坨不在侧栏里了——
 * 智能体 / 模型 / 档位 / 权限 / 思考在会话头的胶囊上，主题在设置里。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, Plus, Search, Settings, X } from "lucide-react";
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
import { AutomationsSegment } from "./AutomationsSegment";
import { SessionRow, projectLabel } from "./SessionRow";
import { useLoopStore } from "../../stores/use-loop-store";
import { useRemoteProjectsStore } from "../../stores/use-remote-projects-store";
import { useStatusStore } from "../../stores/use-status-store";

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
  // 原型 .seg button：分段切换里的一个格子
  "flex-1 inline-flex min-h-8 min-w-0 items-center justify-center gap-1 rounded-md text-[13.5px] tracking-[.02em] whitespace-nowrap text-text-secondary",
  "max-sm:min-h-11 transition-colors cursor-pointer",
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
  onOpenSettings,
  onCreateAutomation,
}: SessionFirstSidebarProps) {
  const { t } = useTranslation("home");
  const [segment, setSegment] = useState<SidebarSegment>("recent");
  const [filter, setFilter] = useState<SidebarFilter>("all");
  const [search, setSearch] = useState("");
  const [groupBy, setGroupBy] = useState<"project" | "machine">("project");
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
  const openHome = useHomeStore((s) => s.openHome);
  const push = useNotificationStore((s) => s.push);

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
  // 分组：按项目（labelFor 给名字）或按机器（SSH 机器名，其余「本机」）——原型「分组」页签右上角那个小分段
  const remoteByLocalPath = useRemoteProjectsStore((s) => s.byLocalPath);
  const localMachine = t("sidebar.local");
  const groups = useMemo(() => {
    if (segment !== "groups") return [];
    if (groupBy === "project") return groupSessionsByProject(visible, labelFor);
    const machineOf = (session: SessionMeta) => remoteByLocalPath[session.projectPath]?.host ?? localMachine;
    const map = new Map<string, SessionMeta[]>();
    for (const session of visible) {
      const key = machineOf(session);
      const list = map.get(key);
      if (list) list.push(session);
      else map.set(key, [session]);
    }
    return [...map.entries()].map(([label, sessions]) => ({
      projectPath: label,
      label,
      sessions,
    }));
  }, [visible, segment, groupBy, labelFor, remoteByLocalPath, localMachine]);
  const branches = useBranchLabels(visible.map((s) => s.projectPath));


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

  // 自动化页签上的蓝点：有任务正在跑
  const liveAutomations = useLoopStore((s) =>
    Object.values(s.statusBySession).reduce(
      (n, loops) => n + (Array.isArray(loops) ? loops.filter((l) => l.isRunning).length : 0),
      0,
    ),
  );
  // 底部那行「N 台在线 · M 台离线」：本机永远在线；SSH 机器按它上面的会话有没有连着的算
  const remoteRuntimeBySession = useStatusStore((s) => s.remoteRuntimeBySession);
  const machineStatus = useMemo(() => {
    const hosts = new Map<string, boolean>();
    for (const remote of Object.values(remoteByLocalPath)) {
      if (!remote) continue;
      if (!hosts.has(remote.host)) hosts.set(remote.host, false);
    }
    for (const session of all) {
      const host = remoteByLocalPath[session.projectPath]?.host;
      if (!host) continue;
      if (remoteRuntimeBySession[session.sessionId]?.status === "connected") hosts.set(host, true);
    }
    const online = [...hosts.values()].filter(Boolean).length;
    return { online: online + 1, offline: hosts.size - online };
  }, [all, remoteByLocalPath, remoteRuntimeBySession]);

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
      {/* 品牌头：π pi · 收起成图标栏 · ＋ 新会话（原型 .sb-head / .brand / .btn-new） */}
      <div className="flex shrink-0 items-center gap-2 px-2.5 pb-1.5 pt-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pl-0.5 text-sm font-semibold text-text-primary">
          <span className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-[7px] bg-accent-strong text-xs font-bold text-white">
            π
          </span>
          pi
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            useLayoutStore.getState().toggleSessionCollapse();
          }}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary max-sm:hidden"
          title={t("sidebar.collapseSidebar")}
          aria-label={t("sidebar.collapseSidebar")}
          data-testid="sidebar-collapse"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          data-testid="new-session-button"
          onClick={(e) => {
            e.stopPropagation();
            openHome({ contextSessionId: useSessionStore.getState().activeSessionId });
          }}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-accent-strong px-3 text-[13.5px] font-medium tracking-[.02em] text-white shadow-sm transition-colors hover:bg-accent-hover max-sm:min-h-11"
          title={t("sidebar.newChat")}
        >
          <Plus className="h-4 w-4" />
          {t("sidebar.newChat")}
        </button>
      </div>

      {/* 搜索框常驻（原型 .sb-search / .search-box） */}
      <div className="shrink-0 px-2.5 pb-2 pt-1">
        <label className="flex min-h-9 items-center gap-2 rounded-lg border border-border-primary bg-bg-primary px-2.5 text-text-tertiary max-sm:min-h-11">
          <Search className="h-4 w-4 shrink-0" />
          <input
            ref={searchRef}
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setSearch("");
            }}
            placeholder={t("sidebar.searchPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-text-primary outline-none placeholder:text-text-secondary"
            aria-label={t("sidebar.search")}
            data-testid="session-search"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-tertiary hover:text-text-primary"
              aria-label={t("sidebar.clearSearch")}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </label>
      </div>

      {/* 分段切换（原型 .seg） */}
      <div
        role="tablist"
        aria-label={t("sidebar.segments")}
        className="mx-2.5 mb-1.5 flex shrink-0 rounded-lg border border-border-primary bg-bg-primary p-[3px]"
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
                selected && "bg-bg-elevated font-medium text-text-primary shadow-sm",
              )}
              onClick={() => setSegment(item.id)}
              data-testid={`sidebar-segment-${item.id}`}
              title={t(`sidebar.${item.key.split(".")[1]}`)}
            >
              {/* 英文标签比中文长（Automations / Filters）：格子放不下时省略，不挤成一团 */}
              <span className="min-w-0 truncate">{t(`sidebar.${item.key.split(".")[1]}`)}</span>
              {item.id === "automations" && liveAutomations > 0 && (
                <span
                  className="inline-block h-1.5 w-1.5 rounded-full bg-status-info"
                  title={`${liveAutomations} ${t("sidebar.liveAutomations")}`}
                  data-testid="sidebar-automations-live"
                />
              )}
            </button>
          );
        })}
      </div>

      {segment === "groups" && (
        <div className="flex shrink-0 justify-end px-2.5 pb-1" data-testid="sidebar-group-by">
          <div className="flex w-[150px] rounded-lg border border-border-primary bg-bg-primary p-[3px]">
            {(["project", "machine"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={groupBy === mode}
                className={cx(
                  "flex-1 rounded-md py-1 text-xs text-text-secondary hover:text-text-primary",
                  groupBy === mode && "bg-bg-elevated text-text-primary shadow-sm",
                )}
                onClick={() => setGroupBy(mode)}
                data-testid={`sidebar-group-by-${mode}`}
              >
                {mode === "project" ? t("sidebar.groupByProject") : t("sidebar.groupByMachine")}
              </button>
            ))}
          </div>
        </div>
      )}
      {segment === "filters" && (
        <div className="flex shrink-0 flex-wrap gap-1 px-2.5 pb-1" data-testid="sidebar-filter-chips">
          {FILTERS.map((item) => {
            const selected = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={selected}
                className={cx(
                  "rounded-full border px-2 py-0.5 text-xs transition-colors cursor-pointer max-sm:min-h-[44px] max-sm:px-3",
                  selected
                    ? "border-accent/60 bg-accent-muted text-accent-text"
                    : "border-border-primary text-text-secondary hover:border-border-focus hover:text-text-primary",
                )}
                onClick={() => setFilter(item.id)}
                data-testid={`sidebar-filter-${item.id}`}
              >
                {t(`sidebar.${item.key.split(".")[1]}`)}
              </button>
            );
          })}
        </div>
      )}

      {segment === "automations" ? (
        <div className="flex-1 overflow-y-auto">
          <AutomationsSegment carrierSessionId={carrierSessionId} onCreate={onCreateAutomation} />
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto overflow-x-hidden px-1.5 pb-2" data-testid="session-list">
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
                  className="flex items-center gap-1.5 px-2 pb-1 pt-2 text-xs font-medium text-text-tertiary"
                  title={group.projectPath}
                >
                  {groupBy === "machine" ? (
                    <span className={cx(group.projectPath !== localMachine && "text-runtime-ssh")}>{group.label}</span>
                  ) : (
                    <>
                      <span className="truncate">{group.label}</span>
                      {branches[group.projectPath] && (
                        <span className="inline-flex min-w-0 items-center gap-0.5 font-normal text-text-tertiary">
                          <span aria-hidden>·</span>
                          <span className="truncate">{branches[group.projectPath]}</span>
                        </span>
                      )}
                    </>
                  )}
                  <span className="ml-auto font-normal">{group.sessions.length}</span>
                </div>
                {group.sessions.map(renderRow)}
              </div>
            ))
          ) : (
            visible.map(renderRow)
          )}
          {truncated && all.length > 0 && (
            <div className="px-2 pt-2 text-xs text-text-tertiary">{t("sidebar.more")}</div>
          )}
        </div>
      )}

      {/* 底部一行（原型 .sb-foot）：机器在线状态 · 设置 */}
      <div className="flex shrink-0 items-center gap-1 border-t border-border-primary px-2 py-1.5 text-xs text-text-tertiary">
        <span
          className="flex min-w-0 flex-1 items-center gap-1.5 truncate pl-1"
          title={t("sidebar.machinesTitle")}
          data-testid="sidebar-machines"
          data-online={machineStatus.online}
          data-offline={machineStatus.offline}
        >
          <span className={cx("h-2 w-2 shrink-0 rounded-full", machineStatus.offline > 0 ? "bg-text-tertiary" : "bg-status-success")} />
          {t("sidebar.machinesStatus", { online: machineStatus.online, offline: machineStatus.offline })}
        </span>
        {overlay && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              hideSession();
            }}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-bg-tertiary hover:text-text-primary max-sm:min-h-11 max-sm:min-w-11"
            title={t("sidebar.closePanel")}
            aria-label={t("sidebar.closePanel")}
          >
            <X className="h-4 w-4" />
          </button>
        )}
        {onOpenSettings && (
          <button
            type="button"
            data-testid="settings-open-btn"
            onClick={(e) => {
              e.stopPropagation();
              onOpenSettings();
            }}
            className="inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary max-sm:min-h-11"
            aria-label={t("sidebar.settings")}
            title={t("sidebar.settings")}
          >
            <Settings className="h-4 w-4" />
            {t("sidebar.settings")}
          </button>
        )}
      </div>
    </div>
  );
}
