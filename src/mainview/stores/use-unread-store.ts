/**
 * 会话的"未读"（会话优先侧栏每行那个点，2026-12-01 第 1 期 PR-B）。
 *
 * 规则：不是当前会话的某个会话，从"在跑"（streaming / compacting / retrying / permission）
 * 变成"空闲"或"待你处理"→ 记一笔未读（它有新东西你还没看）；用户打开它 → 清掉。
 * 只记状态迁移，不读消息内容。持久化在 localStorage（pi-unread-v1），有条数上限（300，
 * 超了丢最旧的），符合"任何缓存不得无限增长"的铁律。
 *
 * 迁移判定是纯函数（computeNewlyUnread），订阅在 setupUnreadTracking（App 启动时调一次）。
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { SessionStatus } from "../../shared/modules/project";
import { isActiveStatus } from "../lib/session-list";
import { useSessionStore } from "./use-session-store";

export const UNREAD_CAP = 300;

type StatusMap = Record<string, SessionStatus>;

/** 这一帧哪些会话该记未读。 */
export function computeNewlyUnread(
  prev: StatusMap,
  next: StatusMap,
  activeId: string | null,
): string[] {
  const ids: string[] = [];
  for (const [id, status] of Object.entries(next)) {
    if (id === activeId) continue;
    const before = prev[id];
    if (before === undefined || before === status) continue;
    if (!isActiveStatus(before)) continue;
    if (status === "idle" || status === "permission") ids.push(id);
  }
  return ids;
}

interface UnreadState {
  /** sessionId → 记下的时间（ms）；用来超限时丢最旧的 */
  unread: Record<string, number>;
  isUnread: (sessionId: string) => boolean;
  markUnread: (sessionId: string) => void;
  markManyUnread: (sessionIds: string[]) => void;
  clearUnread: (sessionId: string) => void;
  clearAll: () => void;
}

function capEntries(entries: Record<string, number>): Record<string, number> {
  const keys = Object.keys(entries);
  if (keys.length <= UNREAD_CAP) return entries;
  const keep = keys.sort((a, b) => entries[b] - entries[a]).slice(0, UNREAD_CAP);
  const next: Record<string, number> = {};
  for (const key of keep) next[key] = entries[key];
  return next;
}

export const useUnreadStore = create<UnreadState>()(
  persist(
    (set, get) => ({
      unread: {},
      isUnread: (sessionId) => get().unread[sessionId] !== undefined,
      markUnread: (sessionId) => get().markManyUnread([sessionId]),
      markManyUnread: (sessionIds) => {
        if (sessionIds.length === 0) return;
        set((s) => {
          const next = { ...s.unread };
          const now = Date.now();
          let changed = false;
          for (const id of sessionIds) {
            if (next[id] === undefined) {
              next[id] = now;
              changed = true;
            }
          }
          return changed ? { unread: capEntries(next) } : s;
        });
      },
      clearUnread: (sessionId) =>
        set((s) => {
          if (s.unread[sessionId] === undefined) return s;
          const { [sessionId]: _drop, ...rest } = s.unread;
          return { unread: rest };
        }),
      clearAll: () => set({ unread: {} }),
    }),
    {
      name: "pi-unread-v1",
      partialize: (s) => ({ unread: s.unread }),
      merge: (persisted, current) => ({
        ...current,
        unread: capEntries((persisted as Partial<UnreadState> | undefined)?.unread ?? {}),
      }),
    },
  ),
);

/**
 * 订阅会话状态：按迁移记未读、当前会话清未读。返回取消函数。
 * 放在 App 启动里（和 setupProjectStatusSubscription 一样只装一次）。
 */
export function setupUnreadTracking(): () => void {
  let prevStatus: StatusMap = { ...useSessionStore.getState().sessionStatusMap };
  let prevActive = useSessionStore.getState().activeSessionId;
  return useSessionStore.subscribe((state) => {
    const active = state.activeSessionId;
    const newly = computeNewlyUnread(prevStatus, state.sessionStatusMap, active);
    if (newly.length > 0) useUnreadStore.getState().markManyUnread(newly);
    if (active && active !== prevActive) useUnreadStore.getState().clearUnread(active);
    prevStatus = { ...state.sessionStatusMap };
    prevActive = active;
  });
}
