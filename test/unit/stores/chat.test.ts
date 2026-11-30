import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../../src/mainview/lib/api-client", () => ({
  apiClient: {
    call: vi.fn(),
    onReconnect: vi.fn(),
  },
}));

vi.mock("../../../src/mainview/stores/use-rpc-debug-store", () => ({
  useRpcDebugStore: {
    getState: vi.fn(() => ({ addEntry: vi.fn() })),
  },
}));

vi.mock("../../../src/mainview/stores/use-app-store", () => ({
  useAppStore: {
    getState: vi.fn(() => ({ addLog: vi.fn() })),
  },
}));

vi.mock("../../../src/mainview/stores/use-session-store", () => ({
  clearAgentStarted: () => {},
  useSessionStore: {
    getState: vi.fn(() => ({
      activeSessionId: "sess-1",
      sessionReady: { "sess-1": true },
      sessionStatusMap: {},
      sessionContextMap: {},
      restoreContextFromHistory: vi.fn(),
    })),
    setState: vi.fn(),
  },
}));

vi.mock("../../../src/mainview/stores/use-memory-store", () => ({
  useMemoryStore: {
    getState: vi.fn(() => ({
      addEvent: vi.fn(),
      addInjected: vi.fn(),
    })),
  },
}));

vi.mock("../../../src/mainview/components/chat/memory-config", () => ({
  ALL_MEMORY_TYPE_KEYS: new Set(["memory_prefetch", "memory_prefetch_result", "memory_inject"]),
}));

import { useChatStore, normalizeToolBlocks } from "../../../src/mainview/stores/use-chat-store";
import { apiClient } from "../../../src/mainview/lib/api-client";
import type { ChatMessage, ContentBlock } from "../../../src/mainview/types";

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState({
    messagesBySession: {},
    activeToolCallIdsBySession: {},
    inputText: "",
    isStreaming: false,
    streamContentVersion: 0,
    loadingSessions: new Set(),
    historyLoadVersion: 0,
  });
});

describe("setInputText", () => {
  it("sets input text", () => {
    useChatStore.getState().setInputText("hello");
    expect(useChatStore.getState().inputText).toBe("hello");
  });

  it("clears input text", () => {
    useChatStore.getState().setInputText("hello");
    useChatStore.getState().setInputText("");
    expect(useChatStore.getState().inputText).toBe("");
  });
});

describe("addMessage", () => {
  it("adds message to active session", () => {
    const msg: ChatMessage = {
      id: "msg-1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
      timestamp: Date.now(),
    };
    useChatStore.getState().addMessage(msg);

    const state = useChatStore.getState();
    expect(state.messagesBySession["sess-1"]).toHaveLength(1);
    expect(state.messagesBySession["sess-1"][0].id).toBe("msg-1");
  });

  it("appends messages", () => {
    const msg1: ChatMessage = {
      id: "m1",
      role: "user",
      content: [{ type: "text", text: "a" }],
      timestamp: 1,
    };
    const msg2: ChatMessage = {
      id: "m2",
      role: "user",
      content: [{ type: "text", text: "b" }],
      timestamp: 2,
    };

    useChatStore.getState().addMessage(msg1);
    useChatStore.getState().addMessage(msg2);

    expect(useChatStore.getState().messagesBySession["sess-1"]).toHaveLength(2);
  });
});

describe("setMessagesForSession", () => {
  it("sets messages for a specific session", () => {
    const msgs: ChatMessage[] = [
      { id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
    ];
    useChatStore.getState().setMessagesForSession("sess-1", msgs);

    expect(useChatStore.getState().messagesBySession["sess-1"]).toEqual(msgs);
  });

  it("replaces existing messages", () => {
    useChatStore
      .getState()
      .setMessagesForSession("sess-1", [
        { id: "old", role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 },
      ]);
    useChatStore
      .getState()
      .setMessagesForSession("sess-1", [
        { id: "new", role: "user", content: [{ type: "text", text: "new" }], timestamp: 2 },
      ]);

    expect(useChatStore.getState().messagesBySession["sess-1"]).toHaveLength(1);
    expect(useChatStore.getState().messagesBySession["sess-1"][0].id).toBe("new");
  });

  it("keeps only the most recent eight sessions in the message cache", () => {
    for (let i = 1; i <= 9; i += 1) {
      useChatStore.getState().setMessagesForSession(`sess-${i}`, [
        {
          id: `m-${i}`,
          role: "user",
          content: [{ type: "text", text: `message ${i}` }],
          timestamp: i,
        },
      ]);
    }

    expect(Object.keys(useChatStore.getState().messagesBySession)).toEqual([
      "sess-2",
      "sess-3",
      "sess-4",
      "sess-5",
      "sess-6",
      "sess-7",
      "sess-8",
      "sess-9",
    ]);
  });

  it("refreshes the cache recency when a session is written again", () => {
    for (let i = 1; i <= 8; i += 1) {
      useChatStore.getState().setMessagesForSession(`sess-${i}`, [
        {
          id: `m-${i}`,
          role: "user",
          content: [{ type: "text", text: `message ${i}` }],
          timestamp: i,
        },
      ]);
    }

    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "m-1-refresh",
        role: "user",
        content: [{ type: "text", text: "message 1 refreshed" }],
        timestamp: 10,
      },
    ]);
    useChatStore.getState().setMessagesForSession("sess-9", [
      {
        id: "m-9",
        role: "user",
        content: [{ type: "text", text: "message 9" }],
        timestamp: 11,
      },
    ]);

    expect(Object.keys(useChatStore.getState().messagesBySession)).toEqual([
      "sess-3",
      "sess-4",
      "sess-5",
      "sess-6",
      "sess-7",
      "sess-8",
      "sess-1",
      "sess-9",
    ]);
  });

  it("deduplicates memory inject custom messages at the store write gateway", () => {
    const data = {
      operationId: "op-1",
      fingerprint: "a.md,b.md|1741",
      selectedFiles: ["a.md", "b.md"],
      injectedBytes: 1741,
    };

    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "inject-1",
        role: "custom",
        content: [{ type: "custom", customType: "memory_inject", data }],
        timestamp: 1,
      },
      {
        id: "save-memory",
        role: "custom",
        content: [{ type: "custom", customType: "memory_extract_result", data: {} }],
        timestamp: 2,
      },
      {
        id: "inject-2",
        role: "custom",
        content: [{ type: "custom", customType: "memory_inject", data }],
        timestamp: 3,
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages.map((message) => message.id)).toEqual(["save-memory", "inject-2"]);
  });

  it("deduplicates duplicate LLM error cards within the same user turn", () => {
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "user-1",
        role: "user",
        content: [{ type: "text", text: "继续继续" }],
        timestamp: 1,
      },
      {
        id: "memory-search",
        role: "custom",
        content: [{ type: "custom", customType: "memory_prefetch", data: {} }],
        timestamp: 2,
      },
      {
        id: "error-without-diagnostics",
        role: "error",
        content: [
          {
            type: "text",
            text: "LLM 响应失败\n400 Error from provider (Console Go): Upstream request failed",
          },
        ],
        timestamp: 3,
        stopReason: "error",
      },
      {
        id: "error-with-diagnostics",
        role: "error",
        content: [
          {
            type: "text",
            text: "LLM 响应失败\n400 Error from provider (Console Go): Upstream request failed",
          },
        ],
        timestamp: 4,
        stopReason: "error",
        providerRequest: {
          version: 1,
          provider: "opencode-go",
          modelId: "deepseek-v4-flash",
          api: "openai-completions",
          timestamp: new Date().toISOString(),
          payloadChars: 2_000_000,
          payloadTokens: 557_000,
          topLevelKeys: ["messages", "tools"],
          sections: [],
        },
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    const errors = messages.filter((message) => message.role === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].id).toBe("error-without-diagnostics");
    expect(errors[0].providerRequest).toEqual(expect.objectContaining({ payloadTokens: 557000 }));
  });

  it("prefers auto-memory cards over duplicated learning cards for the same query", () => {
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "learning-prefetch-result",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_prefetch_result",
            data: {
              source: "learning",
              query: "请务必创建一个子会话来完成下面任务",
              _prefetchQuery: "请务必创建一个子会话来完成下面任务",
              occurredAt: 1_000,
            },
          },
        ],
        timestamp: 1_000,
      },
      {
        id: "auto-prefetch-result",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_prefetch_result",
            data: {
              _prefetchQuery: "请务必创建一个子会话来完成下面任务",
              occurredAt: 1_200,
            },
          },
        ],
        timestamp: 1_200,
      },
      {
        id: "learning-reuse",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_inject",
            data: {
              source: "learning",
              fingerprint: "a.md|70",
              skipped: true,
              alreadyInjected: true,
              occurredAt: 1_300,
            },
          },
        ],
        timestamp: 1_300,
      },
      {
        id: "auto-reuse",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_inject",
            data: {
              fingerprint: "a.md|70",
              skipped: true,
              alreadyInjected: true,
              occurredAt: 1_450,
            },
          },
        ],
        timestamp: 1_450,
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages.map((message) => message.id)).toEqual(["auto-prefetch-result", "auto-reuse"]);
  });

  it("collapses duplicate same-query auto-memory operations and drops the redundant linked inject card", () => {
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "请创建一个子会话来完成任务" }],
        timestamp: 1_000,
      },
      {
        id: "prefetch-rich",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_prefetch_result",
            data: {
              operationId: "op-rich",
              _prefetchQuery: "请创建一个子会话来完成任务",
              occurredAt: 1_100,
              layer: "llm",
              injectedBytes: 11 * 1024,
              selectedFiles: Array.from({ length: 16 }, (_, i) => `file-${i}.md`),
            },
          },
        ],
        timestamp: 1_120,
      },
      {
        id: "reuse-rich",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_inject",
            data: {
              operationId: "op-rich",
              fingerprint: "rich.md|2842",
              occurredAt: 1_150,
              skipped: true,
              alreadyInjected: true,
              selectedFiles: ["rich.md"],
            },
          },
        ],
        timestamp: 1_160,
      },
      {
        id: "prefetch-thin",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_prefetch_result",
            data: {
              operationId: "op-thin",
              _prefetchQuery: "请创建一个子会话来完成任务",
              occurredAt: 1_180,
              layer: "auto",
              injectedBytes: 0,
              selectedFiles: ["thin.md"],
            },
          },
        ],
        timestamp: 1_200,
      },
      {
        id: "reuse-thin",
        role: "custom",
        content: [
          {
            type: "custom",
            customType: "memory_inject",
            data: {
              operationId: "op-thin",
              fingerprint: "thin.md|70",
              occurredAt: 1_210,
              skipped: true,
              alreadyInjected: true,
              selectedFiles: ["thin.md"],
            },
          },
        ],
        timestamp: 1_220,
      },
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "我来处理。" }],
        timestamp: 2_000,
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages.map((message) => message.id)).toEqual([
      "u1",
      "prefetch-rich",
      "reuse-rich",
      "a1",
    ]);
  });

  it("normalizes toolCall and toolResult through the store write gateway", () => {
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "assistant-tool",
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-1", name: "bash", input: "echo ok" }],
        timestamp: 1,
      },
      {
        id: "tool-result",
        role: "toolResult",
        content: [{ type: "toolResult", toolCallId: "tc-1", toolName: "bash", content: "ok" }],
        timestamp: 2,
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(1);
    const block = messages[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.type).toBe("toolExecution");
    expect(block.status).toBe("done");
    expect(block.output).toBe("ok");
  });

  it("closes stale running tools that are no longer in the latest streaming assistant", () => {
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "old-assistant",
        role: "assistant",
        content: [
          {
            type: "toolExecution",
            toolCallId: "stale-tool",
            toolName: "bash",
            args: "npm test",
            status: "running",
          },
        ],
        timestamp: 1,
        isStreaming: true,
      },
      {
        id: "new-assistant",
        role: "assistant",
        content: [{ type: "text", text: "next message" }],
        timestamp: 2,
        isStreaming: true,
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    const oldBlock = messages[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(oldBlock.status).toBe("done");
    expect(messages[0].isStreaming).toBe(false);
  });

  it("keeps the latest streaming assistant tool running", () => {
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "current-assistant",
        role: "assistant",
        content: [
          {
            type: "toolExecution",
            toolCallId: "active-tool",
            toolName: "bash",
            args: "npm test",
            status: "running",
          },
        ],
        timestamp: 1,
        isStreaming: true,
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    const block = messages[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.status).toBe("running");
    expect(messages[0].isStreaming).toBe(true);
  });

  it("closes latest streaming assistant tools when the active tool snapshot is empty", () => {
    useChatStore.getState().setActiveToolCallIds("sess-1", []);
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "live-stale",
        role: "assistant",
        content: [
          {
            type: "toolExecution",
            toolCallId: "stale-tool",
            toolName: "bash",
            args: "cargo test",
            status: "running",
          },
        ],
        timestamp: 1,
        isStreaming: true,
      },
    ]);

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    const block = messages[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.status).toBe("done");
  });

  it("reprocesses existing messages when active tool snapshot arrives after messages", () => {
    useChatStore.getState().setMessagesForSession("sess-1", [
      {
        id: "loaded-before-state",
        role: "assistant",
        content: [
          {
            type: "toolExecution",
            toolCallId: "stale-tool",
            toolName: "bash",
            args: "cargo test",
            status: "running",
          },
        ],
        timestamp: 1,
        isStreaming: true,
      },
    ]);

    let messages = useChatStore.getState().messagesBySession["sess-1"];
    let block = messages[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.status).toBe("running");

    useChatStore.getState().setActiveToolCallIds("sess-1", []);

    messages = useChatStore.getState().messagesBySession["sess-1"];
    block = messages[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.status).toBe("done");
    expect(messages[0].isStreaming).toBe(false);
  });
});

describe("clearSessionMessages", () => {
  it("removes messages for a session", () => {
    useChatStore
      .getState()
      .setMessagesForSession("sess-1", [
        { id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
      ]);
    useChatStore
      .getState()
      .setMessagesForSession("sess-2", [
        { id: "m2", role: "user", content: [{ type: "text", text: "there" }], timestamp: 2 },
      ]);

    useChatStore.getState().clearSessionMessages("sess-1");

    expect(useChatStore.getState().messagesBySession["sess-1"]).toBeUndefined();
    expect(useChatStore.getState().messagesBySession["sess-2"]).toHaveLength(1);
  });
});

describe("setIsStreaming / incrementStreamVersion", () => {
  it("toggles streaming state", () => {
    useChatStore.getState().setIsStreaming(true);
    expect(useChatStore.getState().isStreaming).toBe(true);
    useChatStore.getState().setIsStreaming(false);
    expect(useChatStore.getState().isStreaming).toBe(false);
  });

  it("increments stream version", () => {
    const v0 = useChatStore.getState().streamContentVersion;
    useChatStore.getState().incrementStreamVersion();
    expect(useChatStore.getState().streamContentVersion).toBe(v0 + 1);
  });
});

describe("loadSessionMessages custom entry recovery", () => {
  it("hydrates bash background process custom entries after refresh", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "run background task" }],
          timestamp: 100,
        },
      ],
      customEntries: [
        {
          id: "bg-1",
          customType: "bash_background_process",
          data: {
            bashId: "bash-fabe60",
            command: "/tmp/cumulative_sum_test.sh",
            status: "done",
            reason: "exit_zero",
            backgroundTrigger: "auto",
            duration: "1m0s",
          },
          timestamp: 200,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      id: "bg-1",
      role: "custom",
      content: [
        {
          type: "custom",
          customType: "bash_background_process",
        },
      ],
    });
  });

  it("hydrates the run-resume custom entry after refresh and skips its bookkeeping entries", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "please sleep" }],
          timestamp: 100,
        },
      ],
      customEntries: [
        {
          id: "started-1",
          customType: "run_resume_started",
          data: { at: 100 },
          timestamp: 101,
        },
        {
          id: "resume-1",
          customType: "run_resume",
          data: { trigger: "manual", kind: "aborted", toolCalls: [], at: 150 },
          timestamp: 200,
        },
        {
          id: "settled-1",
          customType: "run_resume_settled",
          data: { outcome: "aborted", at: 150 },
          timestamp: 151,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      id: "resume-1",
      role: "custom",
      timestamp: 200,
      content: [
        {
          type: "custom",
          customType: "run_resume",
          data: { trigger: "manual", kind: "aborted", toolCalls: [], at: 150 },
        },
      ],
    });
  });

  it("merges memory prefetch start/result by operationId after refresh", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "prefetch-start-1",
          customType: "memory_prefetch",
          data: {
            operationId: "op-1",
            query: "find related memory",
            availableFiles: 7,
          },
          timestamp: 100,
        },
        {
          id: "prefetch-result-1",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-1",
            summary: "Injected relevant memories",
            snippet: "memory text",
            injectedBytes: 2048,
            selectedFiles: ["a.md"],
          },
          timestamp: 200,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "prefetch-result-1",
      role: "custom",
      content: [
        {
          type: "custom",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-1",
            _prefetchQuery: "find related memory",
            _prefetchAvailableFiles: 7,
          },
        },
      ],
    });
  });

  it("anchors merged memory prefetch result after the triggering user message after refresh", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "读取一下上面的文件" }],
          timestamp: 1_000,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "我来处理。" }],
          timestamp: 3_000,
        },
      ],
      customEntries: [
        {
          id: "prefetch-start-1",
          customType: "memory_prefetch",
          data: {
            operationId: "op-1",
            query: "读取一下上面的文件",
            availableFiles: 2,
            occurredAt: 1_100,
            phaseOrder: 1,
          },
          timestamp: 5_000,
        },
        {
          id: "prefetch-result-1",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-1",
            summary: "Matched memory",
            snippet: "memory text",
            injectedBytes: 435,
            selectedFiles: ["MEMORY.md"],
            occurredAt: 1_200,
            phaseOrder: 2,
          },
          timestamp: 5_100,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages.map((message) => message.role)).toEqual(["user", "custom", "assistant"]);
    expect(messages[1]).toMatchObject({
      id: "prefetch-result-1",
      timestamp: 1_100,
      content: [
        {
          type: "custom",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-1",
            _prefetchOccurredAt: 1_100,
          },
        },
      ],
    });
  });

  it("does not merge memory prefetch entries without matching operationId", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "prefetch-start-1",
          customType: "memory_prefetch",
          data: {
            operationId: "op-1",
            query: "first",
            availableFiles: 1,
          },
          timestamp: 100,
        },
        {
          id: "prefetch-result-2",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-2",
            summary: "No relevant memories",
            snippet: "",
          },
          timestamp: 200,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.id)).toEqual(["prefetch-start-1", "prefetch-result-2"]);
  });

  it("deduplicates repeated memory inject entries by operation fingerprint after refresh", async () => {
    const injectData = {
      operationId: "op-1",
      fingerprint: "a.md,b.md|1741",
      summary: "Injected memory context",
      snippet: "memory text",
      injectedBytes: 1741,
      selectedFiles: ["a.md", "b.md"],
    };
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "inject-1",
          customType: "memory_inject",
          data: injectData,
          timestamp: 100,
        },
        {
          id: "inject-2",
          customType: "memory_inject",
          data: injectData,
          timestamp: 110,
        },
        {
          id: "inject-3",
          customType: "memory_inject",
          data: injectData,
          timestamp: 120,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "inject-3",
      role: "custom",
      content: [
        {
          type: "custom",
          customType: "memory_inject",
        },
      ],
    });
  });

  it("keeps only the latest memory prefetch result for the same operation after refresh", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "prefetch-start-1",
          customType: "memory_prefetch",
          data: {
            operationId: "op-1",
            query: "find related memory",
            availableFiles: 7,
            occurredAt: 100,
          },
          timestamp: 100,
        },
        {
          id: "prefetch-result-1",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-1",
            summary: "规则命中",
            snippet: "rules",
            layer: "skip",
            selectedFiles: ["rules.md"],
            occurredAt: 110,
          },
          timestamp: 110,
        },
        {
          id: "prefetch-result-2",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-1",
            summary: "Injected relevant memories",
            snippet: "memory text",
            layer: "auto",
            selectedFiles: ["memory.md"],
            occurredAt: 120,
          },
          timestamp: 120,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "prefetch-result-2",
      role: "custom",
      content: [
        {
          type: "custom",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-1",
            _prefetchQuery: "find related memory",
            _prefetchAvailableFiles: 7,
            _prefetchOccurredAt: 100,
          },
        },
      ],
    });
  });

  it("keeps the actual memory injection over a later reuse entry for the same operation after refresh", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "inject-1",
          customType: "memory_inject",
          data: {
            operationId: "op-1",
            fingerprint: "rules.md|12288",
            summary: "已注入 Memory 到模型上下文 · 16个文件",
            snippet: "rules snippet",
            selectedFiles: ["rules.md"],
            injectedBytes: 12288,
          },
          timestamp: 100,
        },
        {
          id: "inject-2",
          customType: "memory_inject",
          data: {
            operationId: "op-1",
            fingerprint: "memory.md|0",
            summary: "已识别 Memory，本会话已注入过 · 1个文件",
            snippet: "memory snippet",
            selectedFiles: ["memory.md"],
            alreadyInjected: true,
            skipped: true,
            originalBytes: 435,
          },
          timestamp: 110,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "inject-1",
      role: "custom",
      content: [
        {
          type: "custom",
          customType: "memory_inject",
          data: {
            operationId: "op-1",
            injectedBytes: 12288,
          },
        },
      ],
    });
  });

  it("deduplicates same-query memory prefetch results across different operations after refresh", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "prefetch-start-rules",
          customType: "memory_prefetch",
          data: {
            operationId: "op-rules",
            query: "请连续输出 18 段内容",
            availableFiles: 16,
            occurredAt: 100,
          },
          timestamp: 100,
        },
        {
          id: "prefetch-result-rules",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-rules",
            summary: "已匹配记忆 · 规则 · 13KB · 16个文件",
            layer: "skip",
            injectedBytes: 13_000,
            selectedFiles: Array.from({ length: 16 }, (_, i) => `rules-${i}.md`),
          },
          timestamp: 120,
        },
        {
          id: "prefetch-start-auto",
          customType: "memory_prefetch",
          data: {
            operationId: "op-auto",
            query: "请连续输出 18 段内容",
            availableFiles: 1,
            occurredAt: 130,
          },
          timestamp: 130,
        },
        {
          id: "prefetch-result-auto",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-auto",
            summary: "已匹配记忆 · 全量注入 · 0KB · 1个文件",
            layer: "auto",
            injectedBytes: 0,
            selectedFiles: ["user_preferences.md"],
          },
          timestamp: 140,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "prefetch-result-rules",
      content: [
        {
          type: "custom",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-rules",
            _prefetchQuery: "请连续输出 18 段内容",
          },
        },
      ],
    });
  });

  it("deduplicates same-query memory inject/reuse entries across different operations after refresh", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "prefetch-start-rules",
          customType: "memory_prefetch",
          data: {
            operationId: "op-rules",
            query: "请连续输出 18 段内容",
            occurredAt: 100,
          },
          timestamp: 100,
        },
        {
          id: "inject-rules",
          customType: "memory_inject",
          data: {
            operationId: "op-rules",
            fingerprint: "rules|13000",
            summary: "已注入 Memory 到模型上下文 · 16个文件",
            selectedFiles: Array.from({ length: 16 }, (_, i) => `rules-${i}.md`),
            injectedBytes: 13_000,
          },
          timestamp: 110,
        },
        {
          id: "prefetch-start-auto",
          customType: "memory_prefetch",
          data: {
            operationId: "op-auto",
            query: "请连续输出 18 段内容",
            occurredAt: 120,
          },
          timestamp: 120,
        },
        {
          id: "inject-auto-reuse",
          customType: "memory_inject",
          data: {
            operationId: "op-auto",
            fingerprint: "prefs|70",
            summary: "已识别 Memory，本会话已注入过 · 1个文件",
            selectedFiles: ["user_preferences.md"],
            alreadyInjected: true,
            skipped: true,
            originalBytes: 70,
          },
          timestamp: 130,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "inject-rules",
      content: [
        {
          type: "custom",
          customType: "memory_inject",
          data: {
            operationId: "op-rules",
            _prefetchQuery: "请连续输出 18 段内容",
          },
        },
      ],
    });
  });

  it("drops learning-source memory duplicates after refresh when auto-memory entries exist", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [],
      customEntries: [
        {
          id: "learning-prefetch",
          customType: "memory_prefetch_result",
          data: {
            source: "learning",
            operationId: "learning-op-1",
            query: "创建一个子会话",
            _prefetchQuery: "创建一个子会话",
            occurredAt: 1_000,
          },
          timestamp: 1_000,
        },
        {
          id: "auto-prefetch",
          customType: "memory_prefetch_result",
          data: {
            operationId: "auto-op-1",
            _prefetchQuery: "创建一个子会话",
            occurredAt: 1_100,
          },
          timestamp: 1_100,
        },
        {
          id: "learning-reuse",
          customType: "memory_inject",
          data: {
            source: "learning",
            operationId: "learning-op-1",
            fingerprint: "memory.md|70",
            skipped: true,
            alreadyInjected: true,
            occurredAt: 1_200,
          },
          timestamp: 1_200,
        },
        {
          id: "auto-reuse",
          customType: "memory_inject",
          data: {
            operationId: "auto-op-1",
            fingerprint: "memory.md|70",
            skipped: true,
            alreadyInjected: true,
            occurredAt: 1_250,
          },
          timestamp: 1_250,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages.map((message) => message.id)).toEqual(["auto-prefetch", "auto-reuse"]);
  });

  it("drops weaker same-query memory operations after refresh and keeps the richer operation chain", async () => {
    vi.mocked(apiClient.call).mockResolvedValue({
      messages: [
        {
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "请创建一个子会话来完成任务" }],
          timestamp: 1_000,
        },
        {
          id: "a1",
          role: "assistant",
          content: [{ type: "text", text: "我来处理。" }],
          timestamp: 2_000,
        },
      ],
      customEntries: [
        {
          id: "prefetch-rich",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-rich",
            _prefetchQuery: "请创建一个子会话来完成任务",
            occurredAt: 1_100,
            layer: "llm",
            injectedBytes: 11 * 1024,
            selectedFiles: Array.from({ length: 16 }, (_, i) => `file-${i}.md`),
          },
          timestamp: 1_120,
        },
        {
          id: "reuse-rich",
          customType: "memory_inject",
          data: {
            operationId: "op-rich",
            fingerprint: "rich.md|2842",
            occurredAt: 1_150,
            skipped: true,
            alreadyInjected: true,
          },
          timestamp: 1_160,
        },
        {
          id: "prefetch-thin",
          customType: "memory_prefetch_result",
          data: {
            operationId: "op-thin",
            _prefetchQuery: "请创建一个子会话来完成任务",
            occurredAt: 1_180,
            layer: "auto",
            injectedBytes: 0,
            selectedFiles: ["thin.md"],
          },
          timestamp: 1_200,
        },
        {
          id: "reuse-thin",
          customType: "memory_inject",
          data: {
            operationId: "op-thin",
            fingerprint: "thin.md|70",
            occurredAt: 1_210,
            skipped: true,
            alreadyInjected: true,
          },
          timestamp: 1_220,
        },
      ],
      hasMore: false,
    });

    await useChatStore.getState().loadSessionMessages("sess-1", { force: true });

    const messages = useChatStore.getState().messagesBySession["sess-1"];
    expect(messages.map((message) => message.id)).toEqual([
      "u1",
      "prefetch-rich",
      "reuse-rich",
      "a1",
    ]);
  });
});

describe("streamVersionBySession (per-session isolation)", () => {
  beforeEach(() => {
    useChatStore.setState({ streamVersionBySession: {} });
  });

  it("bumpStreamVersion increments only the target session's per-session version", () => {
    useChatStore
      .getState()
      .setMessagesForSession(
        "sess-A",
        [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
        { bumpStreamVersion: true },
      );

    const state = useChatStore.getState();
    expect(state.streamVersionBySession["sess-A"]).toBe(1);
    expect(state.streamVersionBySession["sess-B"]).toBeUndefined();
  });

  it("updating sess-A does not change sess-B's per-session version", () => {
    // Prime both sessions
    useChatStore
      .getState()
      .setMessagesForSession(
        "sess-A",
        [{ id: "a1", role: "user", content: [{ type: "text", text: "A" }], timestamp: 1 }],
        { bumpStreamVersion: true },
      );
    useChatStore
      .getState()
      .setMessagesForSession(
        "sess-B",
        [{ id: "b1", role: "user", content: [{ type: "text", text: "B" }], timestamp: 2 }],
        { bumpStreamVersion: true },
      );

    expect(useChatStore.getState().streamVersionBySession["sess-A"]).toBe(1);
    expect(useChatStore.getState().streamVersionBySession["sess-B"]).toBe(1);

    // Update only sess-A again
    useChatStore
      .getState()
      .setMessagesForSession(
        "sess-A",
        [{ id: "a2", role: "user", content: [{ type: "text", text: "A2" }], timestamp: 3 }],
        { bumpStreamVersion: true },
      );

    const map = useChatStore.getState().streamVersionBySession;
    expect(map["sess-A"]).toBe(2);
    expect(map["sess-B"]).toBe(1); // unchanged
  });

  it("setMessagesForSession without bumpStreamVersion does not touch per-session version", () => {
    useChatStore
      .getState()
      .setMessagesForSession("sess-A", [
        { id: "a1", role: "user", content: [{ type: "text", text: "A" }], timestamp: 1 },
      ]);
    expect(useChatStore.getState().streamVersionBySession["sess-A"]).toBeUndefined();
  });

  it("global streamContentVersion still increments for backward compat", () => {
    const v0 = useChatStore.getState().streamContentVersion;
    useChatStore
      .getState()
      .setMessagesForSession(
        "sess-A",
        [{ id: "a1", role: "user", content: [{ type: "text", text: "A" }], timestamp: 1 }],
        { bumpStreamVersion: true },
      );
    expect(useChatStore.getState().streamContentVersion).toBe(v0 + 1);
  });
});

describe("deleteMessagesForSession", () => {
  it("removes selected messages from tail and focus windows", () => {
    const messages: ChatMessage[] = [
      { id: "m1", role: "user", content: [{ type: "text", text: "one" }], timestamp: 1 },
      { id: "m2", role: "assistant", content: [{ type: "text", text: "two" }], timestamp: 2 },
      { id: "m3", role: "user", content: [{ type: "text", text: "three" }], timestamp: 3 },
    ];
    useChatStore.getState().setMessagesForSession("sess-1", messages);
    useChatStore.setState({
      focusMessagesBySession: {
        "sess-1": messages,
      },
      historyLoadVersionBySession: {},
      streamVersionBySession: {},
    });

    useChatStore.getState().deleteMessagesForSession("sess-1", ["m2"]);

    expect(useChatStore.getState().messagesBySession["sess-1"].map((m) => m.id)).toEqual([
      "m1",
      "m3",
    ]);
    expect(useChatStore.getState().focusMessagesBySession["sess-1"].map((m) => m.id)).toEqual([
      "m1",
      "m3",
    ]);
    expect(useChatStore.getState().streamVersionBySession["sess-1"]).toBe(1);
    expect(useChatStore.getState().historyLoadVersionBySession["sess-1"]).toBe(1);
  });
});

describe("normalizeToolBlocks", () => {
  it("merges toolCall and toolResult into toolExecution (done)", () => {
    const msgs: ChatMessage[] = [
      {
        id: "m1",
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-1", name: "bash", input: "echo hi" }],
        timestamp: 1,
      },
      {
        id: "m2",
        role: "toolResult",
        content: [{ type: "toolResult", toolCallId: "tc-1", toolName: "bash", content: "hi" }],
        timestamp: 2,
      },
    ];

    normalizeToolBlocks(msgs);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("assistant");
    const block = msgs[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.type).toBe("toolExecution");
    expect(block.toolCallId).toBe("tc-1");
    expect(block.toolName).toBe("bash");
    expect(block.status).toBe("done");
    expect(block.output).toBe("hi");
  });

  it("marks toolExecution as error when toolResult has isError", () => {
    const msgs: ChatMessage[] = [
      {
        id: "m1",
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-1", name: "bash", input: "fail" }],
        timestamp: 1,
      },
      {
        id: "m2",
        role: "toolResult",
        content: [
          {
            type: "toolResult",
            toolCallId: "tc-1",
            toolName: "bash",
            content: "error!",
            isError: true,
          },
        ],
        timestamp: 2,
      },
    ];

    normalizeToolBlocks(msgs);

    const block = msgs[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.status).toBe("error");
  });

  it("converts unmatched toolCall to toolExecution with running status", () => {
    const msgs: ChatMessage[] = [
      {
        id: "m1",
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-orphan", name: "read", input: "file.ts" }],
        timestamp: 1,
      },
    ];

    normalizeToolBlocks(msgs);

    const block = msgs[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(block.type).toBe("toolExecution");
    expect(block.status).toBe("running");
  });

  it("handles multiple toolCalls with corresponding toolResults", () => {
    const msgs: ChatMessage[] = [
      {
        id: "m1",
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-1", name: "bash", input: "echo a" },
          { type: "toolCall", id: "tc-2", name: "bash", input: "echo b" },
        ],
        timestamp: 1,
      },
      {
        id: "m2",
        role: "toolResult",
        content: [{ type: "toolResult", toolCallId: "tc-1", toolName: "bash", content: "a" }],
        timestamp: 2,
      },
      {
        id: "m3",
        role: "toolResult",
        content: [{ type: "toolResult", toolCallId: "tc-2", toolName: "bash", content: "b" }],
        timestamp: 3,
      },
    ];

    normalizeToolBlocks(msgs);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toHaveLength(2);
    const b1 = msgs[0].content[0] as Extract<ContentBlock, { type: "toolExecution" }>;
    const b2 = msgs[0].content[1] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(b1.status).toBe("done");
    expect(b1.output).toBe("a");
    expect(b2.status).toBe("done");
    expect(b2.output).toBe("b");
  });

  it("preserves non-tool content blocks", () => {
    const msgs: ChatMessage[] = [
      {
        id: "m1",
        role: "assistant",
        content: [
          { type: "text", text: "Hello" },
          { type: "toolCall", id: "tc-1", name: "bash", input: "echo hi" },
        ],
        timestamp: 1,
      },
      {
        id: "m2",
        role: "toolResult",
        content: [{ type: "toolResult", toolCallId: "tc-1", toolName: "bash", content: "hi" }],
        timestamp: 2,
      },
    ];

    normalizeToolBlocks(msgs);

    expect(msgs[0].content[0]).toEqual({ type: "text", text: "Hello" });
  });

  it("deduplicates live toolExecution blocks against replayed toolCall blocks", () => {
    const msgs: ChatMessage[] = [
      {
        id: "m1",
        role: "assistant",
        content: [
          {
            type: "toolExecution",
            toolCallId: "tc-live",
            toolName: "bash",
            args: "cat .env.local",
            status: "running",
            output: "waiting...",
          },
          { type: "toolCall", id: "tc-live", name: "bash", input: "cat .env.local" },
        ],
        timestamp: 1,
        isStreaming: true,
      },
    ];

    normalizeToolBlocks(msgs, false, true);

    const blocks = msgs[0].content.filter((b) => b.type === "toolExecution") as Extract<
      ContentBlock,
      { type: "toolExecution" }
    >[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0].toolCallId).toBe("tc-live");
    expect(blocks[0].status).toBe("running");
    expect(blocks[0].output).toBe("waiting...");
    expect(msgs[0].content.some((b) => b.type === "toolCall")).toBe(false);
  });

  it("normalizes raw SDK toolCall arguments shape before rendering", () => {
    const msgs = [
      {
        id: "m1",
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-raw-bash",
            name: "bash",
            arguments: { command: "npm run build", description: "workspace 全量测试" },
          },
        ],
        timestamp: 1,
      },
      {
        id: "m2",
        role: "toolResult",
        content: [
          {
            type: "toolResult",
            toolCallId: "tc-raw-bash",
            toolName: "bash",
            content: "passed",
          },
        ],
        timestamp: 2,
      },
    ] as ChatMessage[];

    normalizeToolBlocks(msgs);

    expect(msgs).toHaveLength(1);
    const block = msgs[0].content[0];
    expect(block.type).toBe("toolExecution");
    if (block.type === "toolExecution") {
      expect(block.toolCallId).toBe("tc-raw-bash");
      expect(block.status).toBe("done");
      expect(block.args).toContain("npm run build");
      expect(block.description).toBe("workspace 全量测试");
    }
  });

  it("keeps informative orphan toolResults for historical recovery", () => {
    const msgs: ChatMessage[] = [
      {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "查看结果" }],
        timestamp: 1,
      },
      {
        id: "r1",
        role: "toolResult",
        content: [
          {
            type: "toolResult",
            toolCallId: "tc-missing",
            toolName: "bash",
            content: "real output",
          },
        ],
        timestamp: 2,
      },
    ];

    normalizeToolBlocks(msgs);

    expect(msgs).toHaveLength(1);
    const exec = msgs[0].content[1] as Extract<ContentBlock, { type: "toolExecution" }>;
    expect(exec.type).toBe("toolExecution");
    expect(exec.toolName).toBe("bash");
    expect(exec.output).toBe("real output");
  });
});

describe("session isolation", () => {
  it("messages for different sessions do not interfere", () => {
    useChatStore
      .getState()
      .setMessagesForSession("sess-1", [
        { id: "m1", role: "user", content: [{ type: "text", text: "a" }], timestamp: 1 },
      ]);
    useChatStore
      .getState()
      .setMessagesForSession("sess-2", [
        { id: "m2", role: "user", content: [{ type: "text", text: "b" }], timestamp: 2 },
      ]);

    useChatStore.getState().clearSessionMessages("sess-1");

    expect(useChatStore.getState().messagesBySession["sess-1"]).toBeUndefined();
    expect(useChatStore.getState().messagesBySession["sess-2"]).toHaveLength(1);
  });
});
