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
import { ensureHomeDirLoaded } from "../lib/home-dir";
import { useSessionStore } from "../stores/use-session-store";
import { onSessionStatusChanged } from "../stores/session-subscriptions";
import { useRemoteProjectsStore } from "../stores/use-remote-projects-store";

/** 侧栏一次拉多少条（服务端上限 200；"最近"本来就是一段，不是全量索引）。 */
export const RECENT_SESSIONS_LIMIT = 200;

/**
 * 本地刚删、服务端文件还没删掉的会话：扫描结果里先挡掉，等某次扫描不再返回它才移出集合。
 * deleteSession 先改 store 再异步（agent.stop → session.delete），列表变化触发的扫描会跑在删文件之前，
 * 不挡的话刚删的行立刻又被扫回来，然后要等 60 秒定时刷新才消失（CI 实测抓到）。
 */
const deletedSessionIds = new Set<string>();

export function markSessionDeleted(sessionId: string): void {
  deletedSessionIds.add(sessionId);
}

export function isSessionDeleted(sessionId: string): boolean {
  return deletedSessionIds.has(sessionId);
}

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
      ensureHomeDirLoaded();
      // 侧栏行的「机器」标签要知道哪些路径是远程项目（SSH 机器名，第 4 期 PR-J）；和会话列表并行拉，互不阻塞
      void useRemoteProjectsStore.getState().load();
      const result = (await apiClient.call("project.scanRecentSessions", {
        limit: RECENT_SESSIONS_LIMIT,
      })) as RecentSessionsResult;
      const scanned = result.sessions ?? [];
      const visible: SessionMeta[] = [];
      for (const session of scanned) {
        if (deletedSessionIds.has(session.sessionId)) continue;
        visible.push(session);
      }
      for (const id of [...deletedSessionIds]) {
        if (!scanned.some((session) => session.sessionId === id)) deletedSessionIds.delete(id);
      }
      setSessions(visible);
      setTruncated(Boolean(result.truncated));
      const statuses = result.statuses ?? [];
      if (statuses.length > 0) {
        useSessionStore.setState((s) => {
          const next = { ...s.sessionStatusMap };
          for (const entry of statuses) {
            if (deletedSessionIds.has(entry.sessionId)) continue;
            // 扫描结果是某一刻的快照：实时推送说它在跑就别被快照改回空闲（否则未读判定会误记一笔）
            const live = next[entry.sessionId];
            if (live === "streaming" || live === "compacting" || live === "retrying") continue;
            next[entry.sessionId] = entry.status;
          }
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
        .flatMap((list) =>
          list.map(
            (sess) => `${sess.sessionId}:${sess.updatedAt}:${sess.name}:${sess.pinned ? 1 : 0}`,
          ),
        )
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

  // 别处（CLI / MCP / 另一个浏览器）起的新会话：server 会推 agent.session_status_changed，
  // 收到就（去抖后）重拉一次——不然要等 60 秒定时或窗口聚焦才出现在"最近"里。
  // 走 onSessionStatusChanged 旁听、不自己 subscribe：rpc-core 对同一事件是"替换处理器"，
  // 自己订会把 setupProjectStatusSubscription 那份顶掉（状态推送全断、未读点不亮；2026-12-01 CI 抓到）。
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = onSessionStatusChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void refresh();
      }, 400);
    });
    return () => {
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [refresh]);

  return useMemo(
    () => ({ sessions, loading, truncated, refresh }),
    [sessions, loading, truncated, refresh],
  );
}
