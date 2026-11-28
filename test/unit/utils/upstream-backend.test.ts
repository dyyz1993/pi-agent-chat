/**
 * @vitest-environment node
 *
 * upstream 后端单元测试：事件映射 + 命令形状适配。
 *
 * 输入是真实帧：scripts/pi-contract/capture-rpc.mjs 对上游 1.6.1 和 fork
 * 0.78.14（bare）回放同一 mock 场景的 stdout 帧，经脱敏（路径/本机地址/
 * 超长 prompt 文本截断）后落在 test/fixtures/pi-contract/raw/。每类事件至少
 * 一条正向用例；契约差异对照
 * test/fixtures/pi-contract/diff-fork-bare-vs-upstream-161.md。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import type { AgentEvent } from "../../../src/shared/agent/protocol";

import {
  flattenUpstreamTree,
  mapAroundFromEntries,
  mapFullMessagesFromEntries,
  mapMessagesFromGetMessages,
  mapNavPageFromEntries,
  mapUpstreamContextUsage,
  mapUpstreamModels,
  mapUpstreamSetModel,
  mapUpstreamState,
} from "../../../src/shared/agent/upstream-backend/upstream-commands";
import { createUpstreamEventMapper } from "../../../src/shared/agent/upstream-backend/upstream-event-map";
import { upstreamCapabilities } from "../../../src/shared/agent/upstream-backend/upstream-capability";
import { isUpstreamBackendEnabled } from "../../../src/shared/agent/upstream-backend";
import type { UpstreamEvent } from "../../../src/shared/agent/upstream-backend/upstream-types";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const rawDir = path.join(repoRoot, "test/fixtures/pi-contract/raw");

interface FixtureFile {
  source: string;
  samples: Record<string, UpstreamEvent[]>;
}

interface CommandsFixture {
  source: string;
  responses: Record<string, { command: string; success: boolean; data: unknown }>;
}

function loadEvents(name: string): FixtureFile {
  return JSON.parse(readFileSync(path.join(rawDir, `${name}-events.json`), "utf8")) as FixtureFile;
}

function loadCommands(name: string): CommandsFixture {
  return JSON.parse(
    readFileSync(path.join(rawDir, `${name}-commands.json`), "utf8"),
  ) as CommandsFixture;
}

const upstreamEvents = loadEvents("upstream-161");
const upstreamCommands = loadCommands("upstream-161");
const forkEvents = loadEvents("fork-bare");

function collect(): { events: AgentEvent[]; emit: (e: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return { events, emit: (e) => events.push(e) };
}

describe("upstream event map（真实帧）", () => {
  it("透传与 fork 同形的事件：agent/turn/queue/session_info", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    for (const key of [
      "agent_start",
      "turn_start",
      "turn_end",
      "agent_end",
      "queue_update",
      "session_info_changed",
    ]) {
      const sample = upstreamEvents.samples[key]?.[0];
      expect(sample, `fixture missing ${key}`).toBeTruthy();
      mapper(sample);
    }
    expect(events.map((e) => e.type)).toEqual([
      "agent_start",
      "turn_start",
      "turn_end",
      "agent_end",
      "queue_update",
      "session_info_changed",
    ]);
    const queue = events[4] as Extract<AgentEvent, { type: "queue_update" }>;
    expect(Array.isArray(queue.steering)).toBe(true);
    expect(Array.isArray(queue.followUp)).toBe(true);
  });

  it("上游新增、app 安全忽略的事件透传：agent_settled / bash_execution_update / tool_execution_update", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    for (const key of ["agent_settled", "bash_execution_update", "tool_execution_update"]) {
      const sample = upstreamEvents.samples[key]?.[0];
      expect(sample, `fixture missing ${key}`).toBeTruthy();
      mapper(sample);
    }
    expect(events.map((e) => e.type)).toEqual([
      "agent_settled",
      "bash_execution_update",
      "tool_execution_update",
    ]);
    expect((events[0] as { aborted?: boolean }).aborted).toBe(false);
    expect(typeof (events[1] as { delta?: string }).delta).toBe("string");
    expect((events[2] as { partialResult?: unknown }).partialResult).toBeDefined();
  });

  it("tool_execution_start/end 补 timestamp 对齐 fork 形状（上游没有）", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    mapper(upstreamEvents.samples["tool_execution_start"][0]);
    mapper(upstreamEvents.samples["tool_execution_end"][0]);
    const start = events[0] as Extract<AgentEvent, { type: "tool_execution_start" }> & {
      timestamp?: number;
    };
    const end = events[1] as Extract<AgentEvent, { type: "tool_execution_end" }> & {
      timestamp?: number;
    };
    expect(typeof start.timestamp).toBe("number");
    expect(typeof end.timestamp).toBe("number");
    expect(start.toolName).toBe("bash");
    // fork 的同型事件：toolCallId/toolName/args/result 字段对齐
    const forkStart = forkEvents.samples["tool_execution_start"][0];
    for (const field of ["toolCallId", "toolName", "args"]) {
      expect(field in start).toBe(field in forkStart);
    }
  });

  it("message_start:user 透传；message_start/end:system 显式丢弃并记账（fork 从不发 system）", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    mapper(upstreamEvents.samples["message_start:user"][0]);
    mapper(upstreamEvents.samples["message_start:system"][0]);
    mapper(upstreamEvents.samples["message_end:system"][0]);
    mapper(upstreamEvents.samples["message_end:user"][0]);
    expect(events.map((e) => e.type)).toEqual(["message_start", "message_end"]);
    expect(mapper.takeDroppedEvents()).toEqual(["message_start:system", "message_end:system"]);
  });

  it("message_start/end:assistant 发出 fork 形状（fork 的 end 带 entryId，上游没有 —— 记为已知差异）", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    mapper(upstreamEvents.samples["message_start:assistant"][0]);
    mapper(upstreamEvents.samples["message_end:assistant"][0]);
    const start = events[0] as {
      type: string;
      message: { role: string; content: unknown[]; stopReason?: string };
    };
    const end = events[1] as {
      type: string;
      message: { role: string; content: Array<{ type: string; text: string }> };
    };
    expect(start.message.role).toBe("assistant");
    expect(Array.isArray(start.message.content)).toBe(true);
    expect(end.message.role).toBe("assistant");
    expect(end.message.content[0]).toMatchObject({ type: "text" });
    // fork 侧同型事件带 entryId；上游 wire 没有，映射结果也没有（不编造）
    expect("entryId" in end).toBe(false);
    expect("entryId" in (forkEvents.samples["message_end:assistant"][0] as object)).toBe(true);
  });

  it("message_update 增量累积成 fork 的 cumulative message（text_start → delta×2 → text_end）", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    mapper(upstreamEvents.samples["message_start:assistant"][0]);
    mapper(upstreamEvents.samples["message_update:text_start"][0]);
    const delta = upstreamEvents.samples["message_update:text_delta"][0];
    mapper(delta);
    mapper({
      ...delta,
      assistantMessageEvent: { ...delta.assistantMessageEvent, delta: " second" },
    });
    const endFrame = upstreamEvents.samples["message_update:text_end"][0];
    mapper(endFrame);

    const updates = events.filter(
      (e): e is Extract<AgentEvent, { type: "message_update" }> => e.type === "message_update",
    );
    expect(updates.length).toBe(4);
    // 每帧都带 fork 前端需要的 cumulative message
    for (const update of updates) {
      expect(Array.isArray((update.message as { content?: unknown }).content)).toBe(true);
      expect("partial" in update.assistantMessageEvent).toBe(false);
    }
    // 增量可见：第二帧已包含第一段的文本
    const second = updates[1].message as { content: Array<{ type: string; text: string }> };
    expect(second.content[0].text).toContain("Hello");
    // text_end 是权威值：最终文本等于上游 authoritative content
    const final = updates[3].message as { content: Array<{ type: string; text: string }> };
    expect(final.content[0].text).toBe(endFrame.assistantMessageEvent.content);
    // usage 契合上游 top-level usage
    expect(updates[0].message.usage).toMatchObject(delta.usage);
  });

  it("toolcall 流：start 合成空参数 toolCall 块，delta 累积参数，end 用权威值覆盖", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    mapper(upstreamEvents.samples["message_start:assistant"][0]);
    mapper(upstreamEvents.samples["message_update:toolcall_start"][0]);
    mapper(upstreamEvents.samples["message_update:toolcall_delta"][0]);
    mapper(upstreamEvents.samples["message_update:toolcall_end"][0]);

    const updates = events.filter(
      (e): e is Extract<AgentEvent, { type: "message_update" }> => e.type === "message_update",
    );
    const blockAt = (i: number) =>
      (
        updates[i].message as {
          content: Array<{ type: string; arguments?: Record<string, unknown> }>;
        }
      ).content[0];
    expect(blockAt(0).type).toBe("toolCall");
    expect((updates[0].assistantMessageEvent as { id?: string }).id).toBeTruthy();
    // delta 后参数可 parse（前端工具卡能显示命令）
    expect(blockAt(1).arguments).toMatchObject({ command: "echo mock-tool-ran" });
    // end 后为权威 toolCall
    expect(blockAt(2).arguments).toMatchObject({ command: "echo mock-tool-ran" });
  });

  it("message_update 累积 vs 增量：无 message_start 的裸 delta 也能惰性合成 assistant", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    const delta = upstreamEvents.samples["message_update:text_delta"][0];
    mapper({ type: "message_update", assistantMessageEvent: delta.assistantMessageEvent });
    const updates = events.filter(
      (e): e is Extract<AgentEvent, { type: "message_update" }> => e.type === "message_update",
    );
    expect(updates.length).toBe(1);
    expect((updates[0].message as { role: string }).role).toBe("assistant");
  });

  it("未知事件类型：透传（agent-event-routing 现行为）并记账", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    mapper({ type: "mystery_future_event", payload: 1 } as unknown as UpstreamEvent);
    expect(events.length).toBe(1);
    expect(events[0].type).toBe("mystery_future_event");
    expect(mapper.takeUnknownEventTypes()).toEqual(["mystery_future_event"]);
  });

  it("缺字段帧不崩溃：message_update 无 assistantMessageEvent / usage", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    expect(() => mapper({ type: "message_update" } as UpstreamEvent)).not.toThrow();
    expect(() => mapper({ type: "agent_end" } as UpstreamEvent)).not.toThrow();
    expect(events.filter((e) => e.type === "message_update").length).toBe(0);
  });

  it("与 fork 基准的形状一致性：共享字段对齐（role/content/usage/stopReason）", () => {
    const { events, emit } = collect();
    const mapper = createUpstreamEventMapper(emit);
    mapper(upstreamEvents.samples["message_start:assistant"][0]);
    const deltaUpstream = upstreamEvents.samples["message_update:text_delta"][0];
    mapper(deltaUpstream);
    const mapped = events.find((e) => e.type === "message_update") as unknown as {
      message: {
        role: string;
        content: Array<{ type: string; text: string }>;
        usage: Record<string, unknown>;
      };
    };

    const forkDelta = forkEvents.samples["message_update:text_delta"][0] as unknown as {
      message: { role: string; content: Array<{ type: string; text: string }> };
      assistantMessageEvent: { type: string };
    };
    expect(mapped.message.role).toBe(forkDelta.message.role);
    expect(mapped.message.content[0]?.type).toBe(forkDelta.message.content[0]?.type);
    expect(typeof mapped.message.content[0]?.text).toBe("string");
    expect(mapped.message.usage).toMatchObject(deltaUpstream.usage);
  });
});

describe("upstream 命令形状适配（真实响应帧）", () => {
  it("flattenUpstreamTree：嵌套 {entry, children} → 平铺 entries + leafId", () => {
    const getTree = upstreamCommands.responses["get_tree"].data as {
      tree: Array<{ entry: { id: string; parentId: string | null }; children?: unknown[] }>;
      leafId?: string;
    };
    const flat = flattenUpstreamTree(getTree as never);
    expect(flat.leafId).toBe(getTree.leafId ?? null);
    expect(flat.entries.length).toBeGreaterThan(0);
    const ids = new Set(flat.entries.map((e) => e.id));
    // 上游 tree 数组每个顶层元素是一个根；平铺结果里 parentId:null 的数量应等于根数
    expect(flat.entries.filter((e) => e.parentId === null).length).toBe(getTree.tree.length);
    for (const entry of flat.entries) {
      expect(typeof entry.id).toBe("string");
      expect(typeof entry.type).toBe("string");
      if (entry.parentId !== null) {
        // 父链接必须保真：parentId 指向树里真实存在的条目
        expect(ids.has(entry.parentId)).toBe(true);
      }
    }
    // fork 的 get_tree/get_tree_with_leaf 平铺形状对照
    const forkCommands = loadCommands("fork-bare");
    const forkGetTree = forkCommands.responses["get_tree"].data as {
      entries: Array<Record<string, unknown>>;
    };
    expect(Object.keys(flat.entries[0]).sort()).toEqual(
      expect.arrayContaining(Object.keys(forkGetTree.entries[0]).sort()),
    );
  });

  it("flattenUpstreamTree：空树 → 空数组 + null leaf", () => {
    expect(flattenUpstreamTree(undefined)).toEqual({ entries: [], leafId: null });
    expect(flattenUpstreamTree({ tree: [], leafId: null })).toEqual({ entries: [], leafId: null });
  });

  it("mapUpstreamState：保留 fork 字段，省略上游没有的 permissionMode（不编造默认值）", () => {
    const state = mapUpstreamState(
      upstreamCommands.responses["get_state"].data as Record<string, unknown>,
    );
    expect(state.thinkingLevel).toBe("off");
    expect(state.isStreaming).toBe(false);
    expect(typeof state.sessionId).toBe("string");
    expect("permissionMode" in state).toBe(false);
    const forkState = loadCommands("fork-bare").responses["get_state"].data as Record<
      string,
      unknown
    >;
    expect("permissionMode" in forkState).toBe(true);
  });

  it("mapUpstreamContextUsage：上游只有 tokens/contextWindow/percent，不编造 breakdown/providerRequest", () => {
    const usage = mapUpstreamContextUsage(upstreamCommands.responses["get_session_stats"].data);
    expect(Object.keys(usage).sort()).toEqual(["contextWindow", "percent", "tokens"]);
    expect(usage.contextWindow).toBe(128000);
    expect(typeof usage.tokens).toBe("number");
  });

  it("mapUpstreamModels：上游 data.models → fork ModelInfo 四字段", () => {
    const models = mapUpstreamModels(upstreamCommands.responses["get_available_models"].data);
    expect(models).toEqual([
      {
        provider: "mock",
        id: "mock-1",
        contextWindow: 128000,
        reasoning: false,
      },
    ]);
  });

  it("mapUpstreamSetModel：上游完整 Model 对象 → fork {provider, id}", () => {
    const mapped = mapUpstreamSetModel(
      upstreamCommands.responses["set_model"].data,
      "mock",
      "mock-1",
    );
    expect(mapped).toEqual({ provider: "mock", id: "mock-1" });
    // data 缺字段时回退到请求参数
    expect(mapUpstreamSetModel(undefined, "p", "m")).toEqual({ provider: "p", id: "m" });
  });

  it("mapFullMessagesFromEntries：真实 get_entries → fork get_full_messages 形状", () => {
    const entriesData = upstreamCommands.responses["get_entries"].data as Parameters<
      typeof mapFullMessagesFromEntries
    >[0];
    const tree = flattenUpstreamTree(upstreamCommands.responses["get_tree"].data as never);
    const result = mapFullMessagesFromEntries(entriesData, tree) as {
      messages: Array<{ entryId: string; role?: string }>;
      hasMore: boolean;
      totalCount: number;
      nextCursor: string | null;
      tree: { entries: unknown[]; leafId: string | null };
      customEntries: unknown[];
      compactionEntries: unknown[];
    };
    expect(result.messages.length).toBe(result.totalCount);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
    for (const message of result.messages) {
      expect(typeof message.entryId).toBe("string");
      expect(message.role).not.toBe("system"); // 上游 system 条目不进 app 历史视图
    }
    expect(Array.isArray(result.customEntries)).toBe(true);
    expect(Array.isArray(result.compactionEntries)).toBe(true);
    expect(result.tree.leafId).toBe(tree.leafId);
    // fork 的 get_full_messages 响应形状对照（字段集合）
    const forkFull = loadCommands("fork-bare").responses["get_full_messages"].data as Record<
      string,
      unknown
    >;
    expect(Object.keys(result).sort()).toEqual(Object.keys(forkFull).sort());
  });

  /** 真实 fixture 的 branch 只有 2 条 message（system 被排除）；分页语义用
   * 从 fixture 消息合成的长链来测（形状同源，长度可控）。 */
  function syntheticEntriesData(userCount = 3): {
    entries: Array<{
      id: string;
      parentId: string | null;
      timestamp: string;
      type: string;
      message: Record<string, unknown>;
    }>;
    leafId: string;
  } {
    const real = upstreamCommands.responses["get_entries"].data as {
      entries: Array<{ type: string; message?: Record<string, unknown> }>;
    };
    const userMessage = real.entries.find(
      (e) => e.type === "message" && e.message?.role === "user",
    )!.message!;
    const assistantMessage = real.entries.find(
      (e) => e.type === "message" && e.message?.role === "assistant",
    )!.message!;
    const entries: Array<{
      id: string;
      parentId: string | null;
      timestamp: string;
      type: string;
      message: Record<string, unknown>;
    }> = [];
    let parentId: string | null = null;
    let leafId = "";
    for (let i = 0; i < userCount * 2; i++) {
      const id = `syn-${i}`;
      entries.push({
        id,
        parentId,
        timestamp: "2026-11-28T00:00:00.000Z",
        type: "message",
        message: i % 2 === 0 ? userMessage : assistantMessage,
      });
      parentId = id;
      leafId = id;
    }
    return { entries, leafId };
  }

  it("mapFullMessagesFromEntries 分页：afterEntryId 前向 / beforeEntryId 后向 / limit undefined 全量", () => {
    const tree = flattenUpstreamTree(upstreamCommands.responses["get_tree"].data as never);
    const entriesData = syntheticEntriesData(3) as unknown as Parameters<
      typeof mapFullMessagesFromEntries
    >[0];
    const full = mapFullMessagesFromEntries(entriesData, tree) as {
      messages: Array<{ entryId: string }>;
    };
    const branchIds = full.messages.map((m) => m.entryId);
    expect(branchIds).toEqual(["syn-0", "syn-1", "syn-2", "syn-3", "syn-4", "syn-5"]);

    const page1 = mapFullMessagesFromEntries(entriesData, tree, {
      afterEntryId: branchIds[0],
      limit: 1,
    }) as { messages: Array<{ entryId: string }>; hasMore: boolean; nextCursor: string | null };
    expect(page1.messages.map((m) => m.entryId)).toEqual([branchIds[1]]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(branchIds[1]);

    const last = branchIds.length - 1;
    const pageBack = mapFullMessagesFromEntries(entriesData, tree, {
      beforeEntryId: branchIds[last],
      limit: 1,
    }) as { messages: Array<{ entryId: string }>; hasMore: boolean; nextCursor: string | null };
    expect(pageBack.messages.map((m) => m.entryId)).toEqual([branchIds[last - 1]]);
    expect(pageBack.hasMore).toBe(true);
    expect(pageBack.nextCursor).toBe(branchIds[last - 1]);

    const pageEnd = mapFullMessagesFromEntries(entriesData, tree, {
      beforeEntryId: branchIds[1],
      limit: 5,
    }) as { messages: Array<{ entryId: string }>; hasMore: boolean };
    expect(pageEnd.messages.map((m) => m.entryId)).toEqual([branchIds[0]]);
    expect(pageEnd.hasMore).toBe(false);

    // 未知 cursor：fork rpc-mode 的语义是 findIndex(-1)+1 → 从头开始（不抛错）
    const unknownAfter = mapFullMessagesFromEntries(entriesData, tree, {
      afterEntryId: "no-such-entry",
      limit: 5,
    }) as { messages: Array<{ entryId: string }>; hasMore: boolean };
    expect(unknownAfter.messages.map((m) => m.entryId)).toEqual(branchIds.slice(0, 5));
    expect(unknownAfter.hasMore).toBe(true);
  });

  it("mapNavPageFromEntries：尾窗/头窗分页", () => {
    const entriesData = syntheticEntriesData(3) as unknown as Parameters<
      typeof mapNavPageFromEntries
    >[0];
    const tail = mapNavPageFromEntries(entriesData, { limit: 2 }) as {
      messages: Array<{ entryId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
      totalCount: number;
    };
    expect(tail.messages.map((m) => m.entryId)).toEqual(["syn-4", "syn-5"]);
    expect(tail.hasMore).toBe(true);
    expect(tail.nextCursor).toBe("syn-3");
    expect(tail.totalCount).toBe(6);

    const head = mapNavPageFromEntries(entriesData, { limit: 2, fromStart: true }) as {
      messages: Array<{ entryId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(head.messages.map((m) => m.entryId)).toEqual(["syn-0", "syn-1"]);
    expect(head.hasMore).toBe(true);
    expect(head.nextCursor).toBe("syn-1");

    // 真实 fixture 的 branch 消息数（2，system 已排除）下 limit 覆盖全量 → hasMore false
    const realEntries = upstreamCommands.responses["get_entries"].data as Parameters<
      typeof mapNavPageFromEntries
    >[0];
    const realTail = mapNavPageFromEntries(realEntries, { limit: 5 }) as { hasMore: boolean };
    expect(realTail.hasMore).toBe(false);
  });

  it("mapAroundFromEntries：target 定位开窗；未知 target → targetFound:false", () => {
    const entriesData = upstreamCommands.responses["get_entries"].data as Parameters<
      typeof mapAroundFromEntries
    >[0];
    const full = mapFullMessagesFromEntries(
      entriesData,
      flattenUpstreamTree(upstreamCommands.responses["get_tree"].data as never),
    ) as {
      messages: Array<{ entryId: string }>;
    };
    const target = full.messages[full.messages.length - 1].entryId;
    const around = mapAroundFromEntries(entriesData, {
      targetEntryId: target,
      before: 2,
      after: 1,
    }) as {
      messages: Array<{ entryId: string }>;
      targetFound: boolean;
      hasMoreBefore: boolean;
    };
    expect(around.targetFound).toBe(true);
    expect(around.messages.at(-1)?.entryId).toBe(target);
    expect(around.messages.length).toBeLessThanOrEqual(4);

    const missing = mapAroundFromEntries(entriesData, { targetEntryId: "nope" }) as {
      targetFound: boolean;
      messages: unknown[];
    };
    expect(missing.targetFound).toBe(false);
    expect(missing.messages).toEqual([]);
  });

  it("mapMessagesFromGetMessages：剔除上游新增的 role:system，其余与 fork get_messages 对齐", () => {
    const upstreamMessages = mapMessagesFromGetMessages(
      upstreamCommands.responses["get_messages"].data,
    );
    expect(upstreamMessages.length).toBeGreaterThan(0);
    expect(upstreamMessages.every((m) => m.role !== "system")).toBe(true);
    const forkMessages = mapMessagesFromGetMessages(
      loadCommands("fork-bare").responses["get_messages"].data,
    );
    expect(forkMessages.every((m) => m.role !== "system")).toBe(true);
    expect(new Set(upstreamMessages.map((m) => m.role))).toEqual(
      new Set(forkMessages.map((m) => m.role)),
    );
  });
});

describe("upstream 能力表与开关", () => {
  it("upstreamCapabilities：channel 全关（壳模式隐藏插件面板）", () => {
    const capabilities = upstreamCapabilities();
    expect(capabilities.backend).toBe("upstream");
    const channels = Object.values(capabilities.channels);
    expect(channels.length).toBeGreaterThan(0);
    for (const channel of channels) {
      expect(channel.available).toBe(false);
      expect(channel.reason).toBe("extension-not-loaded");
    }
  });

  it("isUpstreamBackendEnabled：仅 PI_BACKEND=upstream（大小写不敏感）", () => {
    expect(isUpstreamBackendEnabled({ PI_BACKEND: "upstream" })).toBe(true);
    expect(isUpstreamBackendEnabled({ PI_BACKEND: "Upstream" })).toBe(true);
    expect(isUpstreamBackendEnabled({ PI_BACKEND: "pi" })).toBe(false);
    expect(isUpstreamBackendEnabled({ PI_BACKEND: "ion" })).toBe(false);
    expect(isUpstreamBackendEnabled({})).toBe(false);
  });
});
