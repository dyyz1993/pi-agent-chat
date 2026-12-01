/**
 * bash.event 按 sessionId 只能有一个订阅：rpc-core 对同一 eventType + filter 的 subscribe 是"替换处理器"。
 * BashPanel 原先自己 subscribe 同一个 `{ sessionId }`——面板一开就把 setupSubscriptions 那条顶掉（聊天里的 bash
 * 工具块不再更新），关面板时 unsubscribe 又把订阅拆掉（bashSubscriptions[id] 留着死 id）。现在面板经
 * onBashEvent 旁听，订阅还是那一条。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { SessionMeta } from "../../../src/mainview/types";

const handleBashEventMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/mainview/lib/api-client", () => ({
  apiClient: {
    subscribe: vi.fn(() => Promise.resolve("sub-id")),
    unsubscribe: vi.fn(),
  },
}));

vi.mock("../../../src/mainview/lib/agent-event-handler", () => ({
  handleAgentEvent: vi.fn(),
  toolCallNameMap: {},
  toolCallArgsMap: {},
  cleanupEventHandlerMaps: vi.fn(),
}));

vi.mock("../../../src/mainview/stores/use-session-store", () => ({
  clearAgentStarted: vi.fn(),
  clearStatusWatchdog: vi.fn(),
  insertAfterPinned: (sessions: SessionMeta[], session: SessionMeta) => [...sessions, session],
  useSessionStore: {
    getState: () => ({
      sessionsByProject: {},
      projectTabs: [],
      updateSessionStatus: vi.fn(),
    }),
    setState: vi.fn(),
  },
}));

vi.mock("../../../src/mainview/stores/use-delegate-activity-store", () => ({
  useDelegateActivityStore: { getState: () => ({ handleEvent: vi.fn() }) },
}));

vi.mock("../../../src/mainview/stores/use-chat-store", () => ({
  clearBackgroundRefreshGeneration: vi.fn(),
  useChatStore: {
    getState: () => ({ messagesBySession: {} }),
    setState: vi.fn(),
  },
}));

vi.mock("../../../src/mainview/stores/use-subagent-store", () => ({
  handleSubagentEvent: vi.fn(),
  useSubagentStore: {
    getState: () => ({
      subsessionsByParent: {},
      upsertLiveSubagent: vi.fn(),
      setSubMessages: vi.fn(),
    }),
  },
}));

vi.mock("../../../src/mainview/stores/use-bash-store", () => ({
  handleBashEvent: handleBashEventMock,
  useBashStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-lsp-store", () => ({
  useLspStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-rules-store", () => ({
  useRulesStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-memory-store", () => ({
  useMemoryStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-learning-store", () => ({
  useLearningStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-turn-store", () => ({
  useTurnStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-chat-nav-store", () => ({
  useChatNavStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-goal-store", () => ({
  useGoalStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-status-store", () => ({
  useStatusStore: { getState: () => ({ setRemoteRuntimeStatus: vi.fn() }) },
}));

vi.mock("../../../src/mainview/stores/use-change-review-store", () => ({
  useChangeReviewStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/session-initial-state", () => ({
  clearSessionFetchInitCache: vi.fn(),
}));

vi.mock("../../../src/mainview/stores/use-retry-store", () => ({
  clearRetrySession: vi.fn(),
}));

vi.mock("../../../src/mainview/lib/notification-gateway", () => ({
  notificationGateway: { emit: vi.fn() },
}));

const addLog = vi.hoisted(() => vi.fn());
vi.mock("../../../src/mainview/stores/use-app-store", () => ({
  useAppStore: { getState: () => ({ addLog }) },
}));

vi.mock("../../../src/mainview/stores/use-hooks-store", () => ({
  useHooksStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-snapshot-store", () => ({
  useSnapshotStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-tier-store", () => ({
  useTierStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-agent-store", () => ({
  useAgentStore: { getState: () => ({}) },
}));

vi.mock("../../../src/mainview/stores/use-session-todo-store", () => ({
  useSessionTodoStore: { getState: () => ({}) },
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { apiClient } from "../../../src/mainview/lib/api-client";
import {
  onBashEvent,
  setupSubscriptions,
  type SubscriptionMaps,
} from "../../../src/mainview/stores/session-subscriptions";

type BashPayload = {
  sessionId: string;
  event: { type: string; toolCallId?: string; data?: string };
};

function emptyState(): SubscriptionMaps & { projectTabs: []; activeProjectId: null } {
  return {
    agentSubscriptions: {},
    subagentSubscriptions: {},
    todoSubscriptions: {},
    bashSubscriptions: {},
    lspSubscriptions: {},
    rulesSubscriptions: {},
    notifySubscriptions: {},
    memorySubscriptions: {},
    coordinatorSubscriptions: {},
    goalSubscriptions: {},
    loopSchedulerSubscriptions: {},
    projectTabs: [],
    activeProjectId: null,
  };
}

const session: SessionMeta = {
  sessionId: "s1",
  name: "S1",
  projectPath: "/project",
  sessionPath: "/sessions/s1.jsonl",
  parentSessionPath: null,
  delegateParentSessionId: null,
  delegateType: null,
  messageCount: 0,
  firstMessage: "",
  createdAt: 1,
  updatedAt: 1,
  status: "idle",
};

function bashSubs() {
  return vi.mocked(apiClient.subscribe).mock.calls.filter((c) => c[0] === "bash.event");
}

describe("bash.event: one subscription per session, fans out to onBashEvent listeners", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("feeds the bash store, the chat block and every listener; other sessions and stopped listeners get nothing", () => {
    const state = emptyState();
    const set = vi.fn((updater: (s: SubscriptionMaps) => Partial<SubscriptionMaps>) => {
      Object.assign(state, updater(state));
    });
    setupSubscriptions(state, set, "s1", session);

    const subs = bashSubs();
    expect(subs).toHaveLength(1);
    expect(subs[0]![2]).toEqual({ sessionId: "s1" });
    const handler = subs[0]![1] as (payload: BashPayload) => void;

    const seen: unknown[] = [];
    const stop = onBashEvent("s1", (event) => {
      seen.push(event);
    });
    const stopBad = onBashEvent("s1", () => {
      throw new Error("boom");
    });
    const event = { type: "output", toolCallId: "call-1", data: "hello\n" };

    expect(() => handler({ sessionId: "s1", event })).not.toThrow();
    expect(handleBashEventMock).toHaveBeenCalledWith("s1", event);
    expect(seen).toEqual([event]);
    expect(addLog).toHaveBeenCalledWith("[sub] bash listener failed: Error: boom");

    // 订阅带 sessionId filter，但处理器仍按 payload.sessionId 守门：别的会话不分发
    handler({ sessionId: "s2", event });
    expect(seen).toHaveLength(1);

    stop();
    stopBad();
    handler({ sessionId: "s1", event });
    expect(seen).toHaveLength(1);
    expect(handleBashEventMock).toHaveBeenCalledTimes(2);
  });

  it("does not open a second subscription for a session that already has one", () => {
    const state = emptyState();
    const set = vi.fn((updater: (s: SubscriptionMaps) => Partial<SubscriptionMaps>) => {
      Object.assign(state, updater(state));
    });
    setupSubscriptions(state, set, "s1", session);
    setupSubscriptions(state, set, "s1", session);
    expect(bashSubs()).toHaveLength(1);
  });
});
