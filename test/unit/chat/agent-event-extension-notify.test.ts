import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  let activeSessionId: string | null = "active-session";
  const messagesBySession: Record<string, unknown[]> = {};

  return {
    get activeSessionId() {
      return activeSessionId;
    },
    setActiveSessionId: (sessionId: string | null) => {
      activeSessionId = sessionId;
    },
    messagesBySession,
    setMessagesForSession: vi.fn((sessionId: string, msgs: unknown[]) => {
      messagesBySession[sessionId] = msgs;
    }),
    updateSessionStatus: vi.fn(),
    clearPendingBySession: vi.fn(),
    registerUIRequest: vi.fn(),
    fetchPending: vi.fn(),
    emitNotification: vi.fn(),
  };
});

vi.mock("../../../src/mainview/lib/api-client", () => ({
  apiClient: {
    call: vi.fn().mockResolvedValue({}),
    subscribe: vi.fn().mockResolvedValue("sub-id"),
    unsubscribe: vi.fn(),
    onReconnect: vi.fn(),
  },
}));

vi.mock("../../../src/mainview/stores/use-chat-store", () => ({
  useChatStore: {
    getState: () => ({
      messagesBySession: mocks.messagesBySession,
      setMessagesForSession: mocks.setMessagesForSession,
      activeToolCallIdsBySession: {},
      setActiveToolCallIds: vi.fn(),
      loadSessionMessages: vi.fn().mockResolvedValue(undefined),
    }),
  },
  getMemorySemanticTimestamp: (_data: unknown, fallback: number) => fallback,
  insertChatMessageByDisplayOrder: (messages: unknown[], message: unknown) => [
    ...messages,
    message,
  ],
}));

vi.mock("../../../src/mainview/stores/use-session-store", () => ({
  useSessionStore: {
    getState: () => ({
      activeSessionId: mocks.activeSessionId,
      sessionStatusMap: {},
      sessionsByProject: {},
      updateSessionStatus: mocks.updateSessionStatus,
      updateSessionContext: vi.fn(),
      scheduleWorkspaceResourceRefresh: vi.fn(),
    }),
    setState: vi.fn(),
  },
  clearAgentStarted: vi.fn(),
}));

vi.mock("../../../src/mainview/lib/message-mapper", () => ({
  messageToChatMessage: vi.fn((raw: { role?: string }) => ({
    id: `${raw.role ?? "message"}-1`,
    role: raw.role ?? "assistant",
    content: [{ type: "text", text: "hello" }],
    timestamp: 1,
  })),
  extractTokenUsage: vi.fn(() => null),
}));

vi.mock("../../../src/mainview/lib/message-batcher", () => ({
  batchMessageUpdate: vi.fn((_sessionId: string, fn: () => void) => fn()),
  flushNow: vi.fn(),
}));

vi.mock("../../../src/mainview/lib/notification-gateway", () => ({
  notificationGateway: { emit: mocks.emitNotification },
}));

vi.mock("../../../src/mainview/stores/use-session-queue-store", () => ({
  useSessionQueueStore: {
    getState: () => ({ clearSessionQueue: vi.fn(), setSessionQueue: vi.fn() }),
  },
}));

vi.mock("../../../src/mainview/stores/use-memory-store", () => ({
  useMemoryStore: {
    getState: () => ({
      loadFiles: vi.fn(),
      addEvent: vi.fn(),
      addInjected: vi.fn(),
      addIrrelevantMark: vi.fn(),
    }),
  },
}));

vi.mock("../../../src/mainview/stores/use-status-store", () => ({
  useStatusStore: {
    getState: () => ({ setMcpServers: vi.fn() }),
  },
}));

vi.mock("../../../src/mainview/stores/use-retry-store", () => ({
  useRetryStore: {
    getState: () => ({ startRetry: vi.fn(), endRetry: vi.fn() }),
  },
}));

vi.mock("../../../src/mainview/stores/use-ui-dialog-store", () => ({
  useUIDialogStore: {
    getState: () => ({
      clearPendingBySession: mocks.clearPendingBySession,
      registerUIRequest: mocks.registerUIRequest,
      resolveFromRemote: vi.fn(),
    }),
  },
}));

vi.mock("../../../src/mainview/stores/use-change-review-store", () => ({
  useChangeReviewStore: {
    getState: () => ({ fetchPending: mocks.fetchPending }),
  },
}));

vi.mock("../../../src/mainview/stores/use-compaction-store", () => ({
  useCompactionStore: {
    getState: () => ({
      activitiesBySession: {},
      clear: vi.fn(),
      markRunning: vi.fn(),
      markFinished: vi.fn(),
    }),
  },
}));

vi.mock("../../../src/mainview/components/chat/memory-config", () => ({
  ALL_MEMORY_TYPE_KEYS: new Set<string>(),
}));

vi.mock("../../../src/mainview/components/chat/bash-background-process", () => ({
  isBashBackgroundProcessType: vi.fn(() => false),
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { handleAgentEvent } from "../../../src/mainview/lib/agent-event-handler";
import { useNotificationStore } from "../../../src/mainview/stores/use-notification-store";
import { extensionNotifyGate } from "../../../src/mainview/lib/notify-dedupe";

/** 伪造单调时钟：每个用例从 t=1_000_000 开始，用 advance 推进。 */
let fakeNow = 1_000_000;

function extensionNotifyEvent(overrides: {
  method?: string;
  id?: string;
  message?: string;
  notifyType?: "info" | "warning" | "error";
}) {
  return {
    type: "extension_ui_request",
    id: overrides.id ?? `ui-${Math.random().toString(36).slice(2, 8)}`,
    method: overrides.method ?? "notify",
    message: overrides.message ?? "build finished",
    notifyType: overrides.notifyType,
  } as never;
}

describe("handleAgentEvent extension ui notify", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(fakeNow);
    mocks.setActiveSessionId("active-session");
    for (const key of Object.keys(mocks.messagesBySession)) {
      delete mocks.messagesBySession[key];
    }
    vi.clearAllMocks();
    extensionNotifyGate.reset();
    useNotificationStore.setState({ notifications: [], panelOpen: false });
  });

  it("pushes an info notification into the notification store (default notifyType)", () => {
    handleAgentEvent("sess-1", extensionNotifyEvent({ notifyType: undefined }));

    const notifications = useNotificationStore.getState().notifications;
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      message: "build finished",
      level: "info",
      sessionId: "sess-1",
    });
  });

  it("maps the three notifyType levels into the store", () => {
    handleAgentEvent("sess-1", extensionNotifyEvent({ message: "m-info", notifyType: "info" }));
    handleAgentEvent(
      "sess-1",
      extensionNotifyEvent({ message: "m-warning", notifyType: "warning" }),
    );
    handleAgentEvent("sess-1", extensionNotifyEvent({ message: "m-error", notifyType: "error" }));

    const byLevel = Object.fromEntries(
      useNotificationStore.getState().notifications.map((n) => [n.message, n.level]),
    );
    expect(byLevel["m-info"]).toBe("info");
    expect(byLevel["m-warning"]).toBe("warning");
    expect(byLevel["m-error"]).toBe("error");
  });

  it("shows the same session+message only once within the duplicate window", () => {
    handleAgentEvent("sess-1", extensionNotifyEvent({}));
    handleAgentEvent("sess-1", extensionNotifyEvent({}));

    expect(useNotificationStore.getState().notifications).toHaveLength(1);

    // 超过 2s 去重窗口后，同内容再次到达可以再次显示。
    fakeNow += 2_001;
    vi.setSystemTime(fakeNow);
    handleAgentEvent("sess-1", extensionNotifyEvent({}));

    expect(useNotificationStore.getState().notifications).toHaveLength(2);
  });

  it("dedupes per session: same message from another session still shows", () => {
    handleAgentEvent("sess-1", extensionNotifyEvent({}));
    handleAgentEvent("sess-2", extensionNotifyEvent({}));

    expect(useNotificationStore.getState().notifications).toHaveLength(2);
    expect(
      useNotificationStore.getState().notifications.every((n) => n.message === "build finished"),
    ).toBe(true);
  });

  it("drops notifications beyond the per-session per-second cap", () => {
    for (let i = 0; i < 5; i += 1) {
      handleAgentEvent("sess-1", extensionNotifyEvent({ message: `spam-${i}` }));
    }
    expect(useNotificationStore.getState().notifications).toHaveLength(5);

    // 同一秒内第 6 条起丢弃（限频门打 debug，不进 store）。
    handleAgentEvent("sess-1", extensionNotifyEvent({ message: "spam-5" }));
    expect(useNotificationStore.getState().notifications).toHaveLength(5);

    // 下一秒恢复放行。
    fakeNow += 1_001;
    vi.setSystemTime(fakeNow);
    handleAgentEvent("sess-1", extensionNotifyEvent({ message: "spam-6" }));
    expect(useNotificationStore.getState().notifications).toHaveLength(6);
  });

  it("keeps interactive methods untouched: confirm registers a dialog, not a notification", () => {
    handleAgentEvent("sess-1", {
      type: "extension_ui_request",
      id: "confirm-1",
      method: "confirm",
      title: "Allow?",
      message: "Run rm -rf?",
    } as never);

    expect(mocks.registerUIRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "confirm-1",
        sessionId: "sess-1",
        method: "confirm",
      }),
    );
    expect(mocks.updateSessionStatus).toHaveBeenCalledWith("sess-1", "permission");
    expect(mocks.emitNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: "permission_request", sessionId: "sess-1" }),
    );
    expect(useNotificationStore.getState().notifications).toHaveLength(0);
  });

  it("explicitly ignores terminal-only methods without touching the store or dialogs", () => {
    for (const method of ["setStatus", "setWidget", "setTitle", "set_editor_text"]) {
      handleAgentEvent("sess-1", extensionNotifyEvent({ method, message: undefined }));
    }

    expect(useNotificationStore.getState().notifications).toHaveLength(0);
    expect(mocks.registerUIRequest).not.toHaveBeenCalled();
    expect(mocks.updateSessionStatus).not.toHaveBeenCalled();
  });
});
