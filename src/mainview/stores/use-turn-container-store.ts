/**
 * 一问一答的轮容器 UI 状态（会话优先第 2 期）：哪些轮的「过程」展开了、更早的轮是否展开。
 * 不持久化——换会话 / 刷新回到默认（过程收起、只展开最近几轮），和设计稿一致。
 *
 * `requestReveal`：侧栏 / 别的入口要定位到一条被折掉的消息时先发这个，MessageListView 监听后把那一轮展开
 * （轮的归属在列表那边算，见 lib/turn-grouping.ts），再把定位请求交给订阅者。
 */
import { create } from "zustand";

interface RevealRequest {
  sessionId: string;
  messageId: string;
  /** 定位到某个块时带上：最终一条里被折掉的块也要展开才看得见 */
  blockId?: string;
  nonce: number;
}

/** 「过程」一次展开几条中间步骤（用户 2026-12-02：「不要一次性把所有工具全部展开，每次展开一定的数量，不然会太多」） */
export const PROCESS_PAGE_SIZE = 10;

interface TurnContainerState {
  expandedProcessBySession: Record<string, Set<string>>;
  /** 每轮已经展开到几条中间步骤（key = sessionId + turnId）；没记过 = PROCESS_PAGE_SIZE */
  stepLimitByKey: Record<string, number>;
  olderTurnsOpenBySession: Record<string, boolean>;
  revealRequest: RevealRequest | null;
  revealListeners: Set<(request: RevealRequest) => void>;

  isProcessExpanded: (sessionId: string, turnId: string) => boolean;
  stepLimit: (sessionId: string, turnId: string) => number;
  /** 再展开一页（PROCESS_PAGE_SIZE 条） */
  moreSteps: (sessionId: string, turnId: string) => void;
  setProcessExpanded: (sessionId: string, turnId: string, expanded: boolean) => void;
  toggleProcess: (sessionId: string, turnId: string) => void;
  isOlderTurnsOpen: (sessionId: string) => boolean;
  setOlderTurnsOpen: (sessionId: string, open: boolean) => void;

  /** 请求把某条消息显示出来：列表负责展开它所在的轮，然后通知监听者去滚动 */
  requestReveal: (sessionId: string, messageId: string, blockId?: string) => void;
  onRevealed: (listener: (request: RevealRequest) => void) => () => void;
}

export const useTurnContainerStore = create<TurnContainerState>((set, get) => ({
  expandedProcessBySession: {},
  stepLimitByKey: {},
  olderTurnsOpenBySession: {},
  revealRequest: null,
  revealListeners: new Set(),

  isProcessExpanded: (sessionId, turnId) =>
    (get().expandedProcessBySession[sessionId] ?? new Set()).has(turnId),
  setProcessExpanded: (sessionId, turnId, expanded) =>
    set((s) => {
      const prev = s.expandedProcessBySession[sessionId] ?? new Set<string>();
      const next = new Set(prev);
      if (expanded) next.add(turnId);
      else next.delete(turnId);
      return { expandedProcessBySession: { ...s.expandedProcessBySession, [sessionId]: next } };
    }),
  toggleProcess: (sessionId, turnId) =>
    get().setProcessExpanded(sessionId, turnId, !get().isProcessExpanded(sessionId, turnId)),
  stepLimit: (sessionId, turnId) => get().stepLimitByKey[`${sessionId}\u0000${turnId}`] ?? PROCESS_PAGE_SIZE,
  moreSteps: (sessionId, turnId) => {
    const key = `${sessionId}\u0000${turnId}`;
    set((s) => ({ stepLimitByKey: { ...s.stepLimitByKey, [key]: (s.stepLimitByKey[key] ?? PROCESS_PAGE_SIZE) + PROCESS_PAGE_SIZE } }));
  },
  isOlderTurnsOpen: (sessionId) => get().olderTurnsOpenBySession[sessionId] === true,
  setOlderTurnsOpen: (sessionId, open) =>
    set((s) => ({ olderTurnsOpenBySession: { ...s.olderTurnsOpenBySession, [sessionId]: open } })),

  requestReveal: (sessionId, messageId, blockId) => {
    const request: RevealRequest = { sessionId, messageId, nonce: Date.now() + Math.random() };
    if (blockId) request.blockId = blockId;
    set({ revealRequest: request });
  },
  onRevealed: (listener) => {
    get().revealListeners.add(listener);
    return () => {
      get().revealListeners.delete(listener);
    };
  },
}));

/** 列表展开完之后调用：通知等着的定位请求去滚动。 */
export function notifyRevealed(request: RevealRequest): void {
  for (const listener of useTurnContainerStore.getState().revealListeners) listener(request);
}
