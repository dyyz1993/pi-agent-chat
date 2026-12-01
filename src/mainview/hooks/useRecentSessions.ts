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

/** 侧栏一次拉多少条（服务端上限 200；"最近"本来就是一段，不是全量索引）。 */
export const RECENT_SESSIONS_LIMIT = 200;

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
      const result = (await apiClient.call("project.scanRecentSessions", {
        limit: RECENT_SESSIONS_LIMIT,
      })) as RecentSessionsResult;
      setSessions(result.sessions ?? []);
      setTruncated(Boolean(result.truncated));
      const statuses = result.statuses ?? [];
      if (statuses.length > 0) {
        useSessionStore.setState((s) => {
          const next = { ...s.sessionStatusMap };
          for (const entry of statuses) {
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
  // 收到就（去抖后）重拉一次——不然要等 60 秒定时或窗口聚焦才出现在"最近"里
  useEffect(() => {
    let subId: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    void apiClient
      .subscribe("agent.session_status_changed", () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          void refresh();
        }, 400);
      })
      .then((id) => {
        subId = id;
      })
      .catch(() => {});
    return () => {
      if (timer) clearTimeout(timer);
      if (subId) apiClient.unsubscribe(subId);
    };
  }, [refresh]);

  return useMemo(
    () => ({ sessions, loading, truncated, refresh }),
    [sessions, loading, truncated, refresh],
  );
}
