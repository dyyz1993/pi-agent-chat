/**
 * 上游运行时把 fork 时代的 `custom_entry` 事件换成了 `entry_appended`（带整条会话条目）。
 * 前端把其中的普通 custom 条目归一化回 `custom_entry`，否则续跑胶囊、模型切换胶囊、
 * 后台进程卡、learning 的记忆条目这些靠这条路实时出现的东西都要等刷新才看得到
 * （2026-11-30 验收实测）。
 */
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
    addEvent: vi.fn(),
    addInjected: vi.fn(),
    addIrrelevantMark: vi.fn(),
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
  notificationGateway: { emit: vi.fn() },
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
      addEvent: mocks.addEvent,
      addInjected: mocks.addInjected,
      addIrrelevantMark: mocks.addIrrelevantMark,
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
      clearPendingBySession: vi.fn(),
      registerUIRequest: vi.fn(),
      resolveFromRemote: vi.fn(),
    }),
  },
}));

vi.mock("../../../src/mainview/stores/use-change-review-store", () => ({
  useChangeReviewStore: {
    getState: () => ({ fetchPending: vi.fn() }),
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

// 只把 memory_inject 当 memory 类型：用来验证 memory 类条目不走卡片这条路
vi.mock("../../../src/mainview/components/chat/memory-config", () => ({
  ALL_MEMORY_TYPE_KEYS: new Set<string>(["memory_inject"]),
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

type EntryAppended = {
  type: "entry_appended";
  entry: Record<string, unknown>;
};

function entryAppended(entry: Record<string, unknown>): EntryAppended {
  return { type: "entry_appended", entry };
}

function customMessages(sessionId: string): Array<Record<string, unknown>> {
  return (mocks.messagesBySession[sessionId] ?? []).filter(
    (message) => (message as { role?: string }).role === "custom",
  );
}

describe("handleAgentEvent entry_appended (upstream's replacement for custom_entry)", () => {
  beforeEach(() => {
    mocks.setActiveSessionId("active-session");
    for (const key of Object.keys(mocks.messagesBySession)) {
      delete mocks.messagesBySession[key];
    }
    vi.clearAllMocks();
  });

  it("turns a plain run_resume entry into the Resumed pill", () => {
    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "entry-resume-1",
        customType: "run_resume",
        data: { trigger: "manual", kind: "aborted", toolCalls: [], at: 123 },
        timestamp: 200,
      }) as never,
    );

    const [pill] = customMessages("active-session");
    expect(pill).toMatchObject({
      id: "entry-resume-1",
      role: "custom",
      content: [{ type: "custom", customType: "run_resume", data: { trigger: "manual" } }],
    });
  });

  it("appends the entry to the messages already on screen", () => {
    mocks.messagesBySession["active-session"] = [
      { id: "user-1", role: "user", content: [], timestamp: 1 },
    ];

    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "entry-model-1",
        customType: "model_changed",
        data: {
          source: "set",
          provider: "openai",
          modelId: "gpt-5",
          previousProvider: "anthropic",
          previousModelId: "claude-5",
        },
      }) as never,
    );

    const messages = mocks.messagesBySession["active-session"];
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      id: "entry-model-1",
      role: "custom",
      content: [{ type: "custom", customType: "model_changed" }],
    });
  });

  it("keeps the existing model-switch filters (init / same model / display:false)", () => {
    const base = {
      type: "custom",
      id: "entry-model-init",
      customType: "model_changed",
      data: {
        provider: "openai",
        modelId: "gpt-5",
        previousProvider: "anthropic",
        previousModelId: "claude-5",
      },
    };
    handleAgentEvent(
      "active-session",
      entryAppended({ ...base, data: { ...base.data, source: "init" } }) as never,
    );
    handleAgentEvent(
      "active-session",
      entryAppended({
        ...base,
        id: "entry-model-same",
        data: { ...base.data, previousProvider: "openai", previousModelId: "GPT-5" },
      }) as never,
    );
    handleAgentEvent(
      "active-session",
      entryAppended({ ...base, id: "entry-model-hidden", display: false }) as never,
    );

    expect(customMessages("active-session")).toEqual([]);
  });

  it("ignores the run-resume bookkeeping entries (started / settled)", () => {
    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "s1",
        customType: "run_resume_started",
        data: { at: 1 },
      }) as never,
    );
    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "s2",
        customType: "run_resume_settled",
        data: { outcome: "aborted" },
      }) as never,
    );
    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "s3",
        customType: "file-review-turn",
        data: {},
      }) as never,
    );

    expect(customMessages("active-session")).toEqual([]);
    expect(mocks.setMessagesForSession).not.toHaveBeenCalled();
  });

  it("ignores non-custom entries (messages have their own event stream)", () => {
    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "message",
        id: "msg-1",
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
      }) as never,
    );
    handleAgentEvent("active-session", { type: "entry_appended" } as never);

    expect(mocks.setMessagesForSession).not.toHaveBeenCalled();
  });

  it("hands memory-type entries down the fork-era memory path (store event + in-flow card)", () => {
    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "mem-1",
        customType: "memory_inject",
        data: { operationId: "op-1", summary: "Injected memory context", snippet: "memory text" },
      }) as never,
    );

    expect(mocks.addEvent).toHaveBeenCalledTimes(1);
    expect(mocks.addEvent).toHaveBeenCalledWith("active-session", {
      id: "mem-1",
      customType: "memory_inject",
      data: expect.objectContaining({ operationId: "op-1" }),
      timestamp: expect.any(Number),
    });
    expect(mocks.addInjected).toHaveBeenCalledWith("active-session", {
      summary: "Injected memory context",
      snippet: "memory text",
    });
    // 聊天流里的记忆卡（按条目 id upsert：刷新后从 customEntries 重建时同 id，不会重复）
    expect(customMessages("active-session")).toMatchObject([
      { id: "mem-1", content: [{ type: "custom", customType: "memory_inject" }] },
    ]);
  });

  it("drops render events for a session that is not on screen", () => {
    mocks.setActiveSessionId("other-session");

    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "entry-resume-2",
        customType: "run_resume",
        data: { trigger: "auto", kind: "crash", toolCalls: [] },
      }) as never,
    );

    expect(mocks.setMessagesForSession).not.toHaveBeenCalled();
  });

  it("does not draw the model-facing run_resume custom_message a second time (message_start path)", () => {
    handleAgentEvent(
      "active-session",
      entryAppended({
        type: "custom",
        id: "entry-resume-3",
        customType: "run_resume",
        data: { trigger: "manual", kind: "aborted", toolCalls: [] },
      }) as never,
    );
    // 上游把给模型看的标记以 message_start（role=custom）实时送来；它和上面的条目是同一件事
    handleAgentEvent("active-session", {
      type: "message_start",
      message: {
        role: "custom",
        customType: "run_resume",
        content: "[system notice] …",
        details: { trigger: "manual", kind: "aborted", toolCalls: [] },
        display: true,
      },
    } as never);

    const pills = customMessages("active-session");
    expect(pills).toHaveLength(1);
    expect(pills[0]).toMatchObject({ id: "entry-resume-3" });
  });

  it("still draws other custom messages that arrive via message_start", () => {
    handleAgentEvent("active-session", {
      type: "message_start",
      message: { role: "custom", customType: "some_notice", details: { k: 1 }, display: true },
    } as never);

    const [card] = customMessages("active-session");
    expect(card).toMatchObject({
      role: "custom",
      content: [{ type: "custom", customType: "some_notice", data: { k: 1 } }],
    });
    expect(String(card?.id)).toMatch(/^custom-\d+-[a-z0-9]{4,}$/);
  });
});
