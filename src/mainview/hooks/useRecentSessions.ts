/**
 * 跨项目"最近"会话列表（会话优先首页侧栏的数据源）。
 *
 * 数据来自 `project.scanRecentSessions`（服务端只解析全局最近的一小段，成本有界）；
 * 状态写进 use-session-store.sessionStatusMap，这样运行中 / 待审批的变化照旧走实时推送，
 * 行上看到的是活的状态而不是快照。
 * 刷新时机：挂载、窗口重新获得焦点、任何项目的会话列表变了（新建 / 删除）、每 60 秒（"距今"要走）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionMeta, SessionStatus } from "../../shared/modules/project";
import { apiClient } from "../lib/api-client";
import { setHomeDir } from "../lib/relative-time";
import { useSessionStore } from "../stores/use-session-store";

export const RECENT_SESSIONS_LIMIT = 50;

/** 家目录只问一次 server（每次刷新都问就是白费一次 RPC）。 */
let homeDirRequested = false;

interface RecentSessionsResult {
  sessions: SessionMeta[];
  statuses: Array<{ sessionId: string; status: SessionStatus }>;
  truncated: boolean;
}

export function useRecentSessions(): {
  sessions: SessionMeta[];
  loading: boolean;
  truncated: boolean;
  refresh: () => Promise<void>;
} {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      // 家目录只拉一次（shortenPath 在 renderer 没有 process.env，得由 server 给）
      if (!homeDirRequested) {
        homeDirRequested = true;
        void apiClient
          .call("project.getHomeDir", {})
          .then((r) => setHomeDir((r as { dir: string }).dir))
          .catch(() => {});
      }
      const result = (await apiClient.call("project.scanRecentSessions", {
        limit: RECENT_SESSIONS_LIMIT,
      })) as RecentSessionsResult;
      setSessions(result.sessions ?? []);
      setTruncated(Boolean(result.truncated));
      const statuses = result.statuses ?? [];
      if (statuses.length > 0) {
        useSessionStore.setState((s) => {
          const next = { ...s.sessionStatusMap };
          for (const entry of statuses) next[entry.sessionId] = entry.status;
          return { sessionStatusMap: next };
        });
      }
    } catch {
      // 列表拉不到就保留上一次的；首页还能聊
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  // 会话列表的"签名"：id + 更新时间；变了才重新拉。先按引用选 sessionsByProject
  // （列表是整体替换的），再 memo 签名——流式期间 store 更新很频繁，别每次都拼字符串。
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const signature = useMemo(
    () =>
      Object.values(sessionsByProject)
        .flatMap((list) => list.map((sess) => `${sess.sessionId}:${sess.updatedAt}`))
        .sort()
        .join("|"),
    [sessionsByProject],
  );

  useEffect(() => {
    void refresh();
  }, [refresh, signature]);

  useEffect(() => {
    const onFocus = () => void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const timer = setInterval(() => void refresh(), 60_000);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  return useMemo(
    () => ({ sessions, loading, truncated, refresh }),
    [sessions, loading, truncated, refresh],
  );
}

export type RecentSegment = "recent" | "groups" | "filters";

/** 侧栏分段：最近（按时间）/ 分组（按项目）/ 筛选（运行中 · 置顶 · 今天）。 */
export function filterRecentSessions(
  sessions: SessionMeta[],
  statuses: Record<string, SessionStatus>,
  segment: RecentSegment,
  filter: "all" | "running" | "pinned" | "today",
  now: number,
): SessionMeta[] {
  if (segment === "filters") {
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    switch (filter) {
      case "running":
        return sessions.filter((s) => {
          const st = statuses[s.sessionId] ?? s.status;
          return (
            st === "streaming" || st === "compacting" || st === "permission" || st === "retrying"
          );
        });
      case "pinned":
        return sessions.filter((s) => s.pinned);
      case "today":
        return sessions.filter((s) => s.updatedAt >= startOfToday.getTime());
      default:
        return sessions;
    }
  }
  return sessions;
}

/** 分组段：按项目目录分组，组按组内最新会话排序。 */
export function groupRecentSessions(
  sessions: SessionMeta[],
  labelFor: (projectPath: string) => string,
): Array<{ projectPath: string; label: string; sessions: SessionMeta[] }> {
  const map = new Map<string, SessionMeta[]>();
  for (const session of sessions) {
    const list = map.get(session.projectPath);
    if (list) list.push(session);
    else map.set(session.projectPath, [session]);
  }
  return [...map.entries()]
    .map(([projectPath, list]) => ({ projectPath, label: labelFor(projectPath), sessions: list }))
    .sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
}
