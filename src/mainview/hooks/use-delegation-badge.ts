/**
 * 会话头右上角的委派徽标（第 4 期 K3）：从 ChatPanel 里抽出来的 stats + 点击定位逻辑，改成只依赖 store 的 hook，
 * 这样徽标可以画在 SessionHeader 上（原型 v7 的聊天区顶上没有工具条）。
 */
import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  computeDelegationBadge,
  pickRevealDelegate,
  pickRevealSubagent,
  type DelegationBadgeStats,
} from "../components/chat/ChatPanel";
import { useLayoutStore } from "../layouts/use-layout-store";
import { useSessionStore } from "../stores/use-session-store";
import { useSubagentStore } from "../stores/use-subagent-store";

const EMPTY_SUBSESSIONS: never[] = [];
const EMPTY_DELEGATES: never[] = [];

export function useDelegationBadge(activeSessionId: string | null): {
  stats: DelegationBadgeStats | null;
  onClick: () => void;
} {
  const activeSessionPath = useSessionStore(
    useCallback(
      (s) => {
        if (!activeSessionId) return null;
        for (const sessions of Object.values(s.sessionsByProject ?? {})) {
          const match = sessions.find((session) => session.sessionId === activeSessionId);
          if (match?.sessionPath) return match.sessionPath;
        }
        return null;
      },
      [activeSessionId],
    ),
  );
  const activeSubsessions = useSubagentStore(
    useShallow((s) => s.subsessionsByParent[activeSessionPath ?? ""] ?? EMPTY_SUBSESSIONS),
  );
  const delegateChildSessions = useSessionStore(
    useShallow((s) => {
      const tab = s.projectTabs.find((t) => t.id === s.activeProjectId);
      if (!tab || !activeSessionId) return EMPTY_DELEGATES;
      return (s.sessionsByProject[tab.path] || []).filter(
        (session) =>
          session.delegateParentSessionId === activeSessionId &&
          (session.delegateType === "coordinator" || session.sessionId.startsWith("sess_coord_")),
      );
    }),
  );
  const sessionStatusMap = useSessionStore((s) => s.sessionStatusMap);
  const stats = useMemo(() => {
    const delegates = delegateChildSessions.map((session) => ({
      sessionId: session.sessionId,
      delegateType: session.delegateType,
      status: sessionStatusMap[session.sessionId] ?? session.status,
    }));
    return computeDelegationBadge(activeSubsessions, delegates);
  }, [delegateChildSessions, sessionStatusMap, activeSubsessions]);

  const onClick = useCallback(() => {
    const store = useSessionStore.getState();
    const tab = store.projectTabs.find((t) => t.id === store.activeProjectId);
    const delegates = (tab ? store.sessionsByProject[tab.path] || [] : [])
      .filter(
        (session) =>
          session.delegateParentSessionId === activeSessionId &&
          (session.delegateType === "coordinator" || session.sessionId.startsWith("sess_coord_")),
      )
      .map((session) => ({
        sessionId: session.sessionId,
        status: store.sessionStatusMap[session.sessionId] ?? session.status,
      }));
    const subs = useSubagentStore.getState().subsessionsByParent[activeSessionPath ?? ""];
    const target = pickRevealSubagent(subs) ?? pickRevealDelegate(delegates);
    if (!target || !activeSessionPath) return;
    // 桌面折叠着就展开，否则把侧栏抽屉/面板叫出来，再让侧栏定位到那一行
    const layout = useLayoutStore.getState();
    if (layout.sessionCollapsed && layout.breakpoint !== "mobile") {
      layout.toggleSessionCollapse();
    } else if (layout.sessionPanel !== "pinned") {
      layout.showSession();
    }
    useSubagentStore.getState().revealSubagent(activeSessionPath, target.sessionId);
  }, [activeSessionPath, activeSessionId]);

  return { stats, onClick };
}
