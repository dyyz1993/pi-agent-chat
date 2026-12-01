/**
 * 会话优先侧栏的纯计算（2026-12-01 第 1 期 PR-B）：合并 / 排序 / 筛选 / 分组 / 搜索。
 * 不碰 React、不碰 store，单测直接打这里（test/unit/lib/session-list.test.ts）。
 *
 * 列表 = 服务端的"最近"（project.scanRecentSessions，全局最近 ≤200 条，成本有界）
 *      ∪ 已打开项目 tab 的完整列表（sessionsByProject，每项目 ≤120 条——老侧栏就是这个范围）。
 * 这样最近跨项目、而打开着的项目一个会话都不丢；总量有界（tab 数 × 120 + 200）。
 */
import type { SessionMeta, SessionStatus } from "../../shared/modules/project";

export type SidebarSegment = "recent" | "groups" | "filters" | "automations";
export type SidebarFilter =
  | "all"
  | "running"
  | "pending"
  | "pinned"
  | "unread"
  | "today"
  | "subtasks";

/** 子任务会话（subagent-v2 起的，挂在父会话下、在父行里展开看）。 */
export function isSubagentSession(s: SessionMeta): boolean {
  return s.sessionId.startsWith("sess_sub_") && Boolean(s.delegateParentSessionId);
}

/** 委派会话（coordinator 的 session_delegate 起的，是用户看得见的一段对话，留在列表里）。 */
export function isDelegateSession(s: SessionMeta): boolean {
  if (isSubagentSession(s)) return false;
  return (
    s.delegateType === "coordinator" ||
    s.sessionId.startsWith("sess_coord_") ||
    Boolean(s.delegateParentSessionId)
  );
}

export function isMainSession(s: SessionMeta): boolean {
  return !s.delegateParentSessionId && !isSubagentSession(s) && !isDelegateSession(s);
}

/**
 * 两份列表按 sessionId 去重；同一会话以 `preferred`（通常是服务端那份，更新时间更新）为准，
 * 但 **名字和置顶以 `others`（本地 store）为准**：renameSession / togglePinSession 先改 store 再发 RPC，
 * 服务端要到下一次扫描才跟上——不让本地赢的话，改完名 / 置顶完行上还是旧的（CI 实测抓到）。
 * 本地名字为空（刚建还没标题）或 pinned 未定义时仍用服务端的。
 */
export function mergeSessionLists(
  preferred: SessionMeta[],
  others: Iterable<SessionMeta>,
): SessionMeta[] {
  const byId = new Map<string, SessionMeta>();
  for (const session of others)
    if (!byId.has(session.sessionId)) byId.set(session.sessionId, session);
  for (const session of preferred) {
    const local = byId.get(session.sessionId);
    byId.set(
      session.sessionId,
      local
        ? {
            ...session,
            name: local.name ? local.name : session.name,
            pinned: local.pinned ?? session.pinned,
          }
        : session,
    );
  }
  return [...byId.values()];
}

export function isActiveStatus(status: SessionStatus | undefined): boolean {
  return (
    status === "streaming" ||
    status === "compacting" ||
    status === "permission" ||
    status === "retrying"
  );
}

/** 置顶在前（置顶的也按最近），其余按最近活动。 */
export function sortSessionsForSidebar(sessions: SessionMeta[]): SessionMeta[] {
  return [...sessions].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

export function sessionSearchText(s: SessionMeta): string {
  return `${s.name ?? ""} ${s.firstMessage ?? ""} ${s.projectPath}`.toLowerCase();
}

/** 搜索命中了子任务、但没命中父会话时，父行也要留着（子任务行跟在父行下面）。 */
export function parentIdsOfMatchingSubtasks(sessions: SessionMeta[], search: string): Set<string> {
  const query = search.trim().toLowerCase();
  const ids = new Set<string>();
  if (!query) return ids;
  for (const s of sessions) {
    if (isSubagentSession(s) && s.delegateParentSessionId && sessionSearchText(s).includes(query)) {
      ids.add(s.delegateParentSessionId);
    }
  }
  return ids;
}

export function startOfLocalDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export interface FilterSessionsOptions {
  segment: SidebarSegment;
  filter: SidebarFilter;
  search: string;
  statuses: Record<string, SessionStatus>;
  isUnread: (sessionId: string) => boolean;
  now: number;
}

/**
 * 某一段 / 某个筛选下应该显示哪些会话（不含子任务嵌套）。
 * 子任务会话默认不进列表（它们在父行下面展开）；"筛选 → 子任务" 时才平铺出来。
 */
export function filterSessions(
  sessions: SessionMeta[],
  options: FilterSessionsOptions,
): SessionMeta[] {
  const { segment, filter, search, statuses, isUnread, now } = options;
  const wantSubtasks = segment === "filters" && filter === "subtasks";
  let list = wantSubtasks ? sessions : sessions.filter((s) => !isSubagentSession(s));

  const query = search.trim().toLowerCase();
  if (query) {
    const parents = parentIdsOfMatchingSubtasks(sessions, query);
    list = list.filter((s) => sessionSearchText(s).includes(query) || parents.has(s.sessionId));
  }

  if (segment !== "filters" || filter === "all") return sortSessionsForSidebar(list);
  if (filter === "subtasks") {
    return sortSessionsForSidebar(list.filter((s) => isSubagentSession(s) || isDelegateSession(s)));
  }

  const startOfToday = startOfLocalDay(now);
  return sortSessionsForSidebar(
    list.filter((s) => {
      // 用行状态判定（快照的 "running" 和运行时表的 streaming/compacting 都算在跑）
      const row = rowStatusOf(s, statuses);
      switch (filter) {
        case "running":
          return row !== "idle";
        case "pending":
          return row === "pending";
        case "pinned":
          return Boolean(s.pinned);
        case "unread":
          return isUnread(s.sessionId);
        case "today":
          return s.updatedAt >= startOfToday;
        default:
          return true;
      }
    }),
  );
}

export interface SessionGroup {
  projectPath: string;
  label: string;
  sessions: SessionMeta[];
}

/** 分组段：按项目目录分组，组按组内最新会话排序，组内按置顶 + 最近。 */
export function groupSessionsByProject(
  sessions: SessionMeta[],
  labelFor: (projectPath: string) => string,
): SessionGroup[] {
  const map = new Map<string, SessionMeta[]>();
  for (const session of sessions) {
    const list = map.get(session.projectPath);
    if (list) list.push(session);
    else map.set(session.projectPath, [session]);
  }
  return [...map.entries()]
    .map(([projectPath, list]) => ({
      projectPath,
      label: labelFor(projectPath),
      sessions: sortSessionsForSidebar(list),
    }))
    .sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
}

/** 父会话下面挂的子任务（subagent 会话）。 */
export function subagentChildrenOf(sessions: SessionMeta[], parent: SessionMeta): SessionMeta[] {
  return sessions.filter(
    (s) => isSubagentSession(s) && s.delegateParentSessionId === parent.sessionId,
  );
}

/** 行上的状态：运行中 / 待你处理 / 空闲（给图标和无障碍标签用）。 */
export type RowStatus = "running" | "pending" | "retrying" | "idle";

export function rowStatusOf(
  session: SessionMeta,
  statuses: Record<string, SessionStatus>,
): RowStatus {
  // 快照里的 status 是 "idle" | "running"，运行时表里是 SessionStatus，两套都认
  // （索引签名不带 undefined，得先标注再 ??，否则 TS 会把右边的 "running" 窄掉）
  const runtime = statuses[session.sessionId] as SessionStatus | undefined;
  const status = runtime ?? session.status;
  if (status === "permission") return "pending";
  if (status === "retrying") return "retrying";
  if (status === "streaming" || status === "compacting" || status === "running") return "running";
  return "idle";
}
