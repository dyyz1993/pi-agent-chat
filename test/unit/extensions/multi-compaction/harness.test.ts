/**
 * @vitest-environment node
 *
 * _multi-compaction 扩展级行为测试（来源：fork
 * `test/suite/multi-compaction-harness.test.ts` + 可移植的 stress 用例，
 * 逐用例迁移或等价迁移；放弃的 fork 核心内部用例见本目录 MIGRATION.md）。
 *
 * 与 fork 版的差异：fork 用真实核心类 harness（AgentSession / ExtensionRunner /
 * transformContext）驱动；迁移后统一用 _compat/testing 工具包（内存桥、假
 * ExtensionAPI/ctx）：
 *  - `transformContext(messages)` 助手按上游 runner 语义折叠 context 处理器
 *    的返回（顺序应用 `?.messages`）；
 *  - turn_end 的 context-fold 在上游是 boundary 事件：断言处理器返回的
 *    SessionBoundaryDraft[]（custom 折叠元数据 + replacement:null 的
 *    context_edit），并在夹具分支里模拟核心提交后验证"不重复折叠"；
 *  - session_before_compact / session_compact 用事件夹具直接派发，断言
 *    扩展返回的 `{compaction}` / appendEntry 的落盘条目形状；
 *  - 依赖 fork 核心 `_runAutoCompaction` / circuit breaker /
 *    MAX_COMPACT_STREAMING_RETRIES 内部实现的用例不迁移（fork 核心行为，
 *    不属于扩展；上游核心有自己的重试/熔断实现）；
 *  - 涉及 interval 门控的确定性用例按 fork 自己的做法用 createMultiCompaction
 *    覆盖关掉门控模块（fork 版本部分用例没关，时钟依赖下无法稳定通过）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../../../extensions/_multi-compaction/config.ts";
import multiCompaction, { createMultiCompaction } from "../../../../extensions/_multi-compaction/index.ts";
import { prepareSegmentCompaction } from "../../../../extensions/_multi-compaction/segment-compaction.ts";
import type { ExtensionTestRuntime } from "../../../../extensions/_compat/testing";
import { createExtensionTestRuntime } from "../../../../extensions/_compat/testing";
import type { CompactionPreparation } from "../../../../extensions/_multi-compaction/session-memory.ts";

let runtime: ExtensionTestRuntime | undefined;
const tempDirs: string[] = [];
const persistedResultDirs: string[] = [];

function setup(factory: (pi: Parameters<typeof multiCompaction>[0]) => void = defaultDeterministicFactory()): ExtensionTestRuntime {
	runtime = createExtensionTestRuntime();
	factory(runtime.pi);
	return runtime;
}

/**
 * 默认配置的工厂。不用 default export：它会读 process.cwd()/.pi/compaction.json
 * （本仓自己就有一份，reactive 阈值不同），测试要的是 DEFAULT_CONFIG 的确定行为；
 * 默认 export 的配置文件加载行为单独有用例钉住（见下方 "default export loads"）。
 */
function defaultDeterministicFactory() {
	return createMultiCompaction({}) as (pi: Parameters<typeof multiCompaction>[0]) => void;
}

afterEach(() => {
	runtime?.cleanup();
	runtime = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) {
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	}
	for (const dir of persistedResultDirs.splice(0)) {
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	}
});

// ── 夹具 ────────────────────────────────────────────────────────────────

function createUsage(totalTokens: number) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistant(text: string, timestamp?: number, totalTokens = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "faux",
		model: "faux-1",
		usage: createUsage(totalTokens),
		stopReason: "stop",
		timestamp: timestamp ?? Date.now(),
	};
}

function createUser(text: string, timestamp?: number): AgentMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: timestamp ?? Date.now(),
	};
}

function createToolResult(
	toolName: string,
	content: string,
	timestamp: number,
	isError?: boolean,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${Math.random().toString(36).slice(2)}`,
		toolName,
		content: [{ type: "text", text: content }],
		isError: isError ?? false,
		timestamp,
	};
}

/** assistant toolCall + toolResult 成对追加（裸 toolResult 会被上游当孤儿剥掉）。 */
function appendToolResultPair(
	branch: SessionEntryFixture[],
	options: {
		toolName: string;
		content: string;
		timestamp: number;
		isError?: boolean;
	},
): void {
	const toolCallId = `call-${Math.random().toString(36).slice(2)}`;
	branch.push(messageEntry({
		role: "assistant",
		content: [
			{ type: "text", text: `Calling ${options.toolName}` },
			{ type: "toolCall", id: toolCallId, name: options.toolName, arguments: {} },
		],
		api: "openai-completions",
		provider: "faux",
		model: "faux-1",
		usage: createUsage(10),
		stopReason: "toolUse",
		timestamp: options.timestamp - 1,
	} as AssistantMessage));
	branch.push(messageEntry({
		role: "toolResult",
		toolCallId,
		toolName: options.toolName,
		content: [{ type: "text", text: options.content }],
		isError: options.isError ?? false,
		timestamp: options.timestamp,
	}));
}

/** 会话条目夹具（上游 SessionMessageEntry 形状；测试只填扩展读取的字段）。 */
type SessionEntryFixture = Record<string, unknown>;

function messageEntry(message: unknown): SessionEntryFixture {
	return {
		type: "message",
		id: `entry-${Math.random().toString(36).slice(2, 10)}`,
		parentId: null,
		timestamp: new Date().toISOString(),
		message,
	};
}

function makePreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "entry-kept-1",
		messagesToSummarize: [],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 1000,
		previousSummary: undefined,
		fileOps: { read: new Set(), edited: new Set(), written: new Set() },
		settings: {
			enabled: true,
			reserveTokens: 10000,
			keepRecentTokens: 5000,
		},
		...overrides,
	};
}

function makeTurnEndEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		type: "turn_end",
		turnIndex: 0,
		message: createUser("end turn"),
		toolResults: [],
		messageEntryId: "entry-turn-end",
		toolResultEntryIds: [],
		entries: [],
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
		outcome: "completed",
		...overrides,
	};
}

/** 带自定义 sessionManager.getBranch 的 ctx（扩展只读 getBranch；用量未知 → 告警分支安静）。 */
function ctxWithBranch(rt: ExtensionTestRuntime, branch: SessionEntryFixture[]) {
	return rt.createContext({
		sessionManager: {
			getSessionId: () => "test-session",
			getSessionDir: () => "/tmp/test-session-dir",
			getEntries: () => branch,
			getBranch: () => branch,
		},
		getContextUsage: () => undefined,
	});
}

/**
 * 按上游 runner.emitContext 语义顺序派发 context 处理器：每个处理器看到的是
 * 前一个处理器应用后的消息数组（runtime.emit 是同一 payload 广播，不够用）。
 */
async function transformContext(
	rt: ExtensionTestRuntime,
	messages: AgentMessage[],
): Promise<AgentMessage[]> {
	let current = messages;
	const handlers = rt.registrations.filter((r) => r.event === "context").map((r) => r.handler);
	for (const handler of handlers) {
		const result = (await handler({ type: "context", messages: current }, rt.createContext())) as
			| { messages?: AgentMessage[] }
			| undefined;
		if (result?.messages) current = result.messages;
	}
	return current;
}

function toolResultText(msg: AgentMessage): string {
	const tr = msg as ToolResultMessage;
	const block = tr.content[0];
	return block && block.type === "text" ? block.text : "";
}

function isCompactedToolResult(msg: AgentMessage): boolean {
	const text = toolResultText(msg);
	return text.includes("cleared") || text.includes("compacted");
}

// ── 用例 ────────────────────────────────────────────────────────────────

describe("Multi-compaction extension harness", () => {
	it("loads multi-compaction extension without errors", () => {
		const rt = setup();
		expect(rt).toBeDefined();
		// 默认配置下注册的处理器：context ×4（budget/snip/lineFold/microcompact）+
		// turn_end ×2 + session_before_compact ×1 + session_compact ×1 +
		// after_provider_response ×1 + agent_start ×1 + session_start ×1
		const events = rt.registrations.map((r) => r.event);
		expect(events.filter((e) => e === "context")).toHaveLength(4);
		expect(events.filter((e) => e === "turn_end")).toHaveLength(2);
		expect(events.filter((e) => e === "session_before_compact")).toHaveLength(1);
		expect(events.filter((e) => e === "session_compact")).toHaveLength(1);
		expect(events).toContain("after_provider_response");
		expect(events).toContain("agent_start");
		expect(events).toContain("session_start");
		expect(rt.commands.has("compact-force")).toBe(true);
	});

	it("cached microcompact compacts old tool results through context hook", async () => {
		const rt = setup();
		const branch: SessionEntryFixture[] = [];
		const now = Date.now();
		// Seed 5 tool result messages (more than default maxCachedResults=3)
		for (let i = 0; i < 5; i++) {
			branch.push(messageEntry(createUser(`prompt ${i}`, now - 10_000 + i * 100)));
			appendToolResultPair(branch, {
				toolName: "read",
				content: `File content for result ${i} - this is a long enough result to not be considered already compacted because it exceeds the placeholder length threshold`,
				timestamp: now - 9_000 + i * 100,
			});
		}
		const messages = branch
			.filter((e) => e.type === "message")
			.map((e) => (e as { message: AgentMessage }).message);

		const transformed = await transformContext(rt, messages);

		const toolResults = transformed.filter((msg) => msg.role === "toolResult") as ToolResultMessage[];
		expect(toolResults).toHaveLength(5);

		// The oldest 2 should be compacted (have placeholder text)
		const compactedResults = toolResults.slice(0, 2);
		for (const result of compactedResults) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			expect(text).toContain("compacted");
		}

		// The most recent 3 should keep full content
		const keptResults = toolResults.slice(2);
		for (const result of keptResults) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			expect(text).toContain("File content for result");
		}
	});

	it("count-based microcompact clears old results through context hook", async () => {
		const rt = setup();
		const messages: AgentMessage[] = [];
		// Seed more tool results than keepRecentCount (default: 5)
		for (let i = 0; i < 8; i++) {
			messages.push(createUser(`prompt ${i}`, Date.now() - (8 - i) * 1000));
			messages.push(
				createToolResult("read", `Result content ${i} that is long enough to not look already compacted`, Date.now() - (8 - i) * 1000 + 100),
			);
		}

		const transformed = await transformContext(rt, messages);

		const toolResults = transformed.filter((msg) => msg.role === "toolResult") as ToolResultMessage[];
		expect(toolResults).toHaveLength(8);

		// Oldest results (beyond keepRecentCount) should be cleared
		let clearedCount = 0;
		let keptCount = 0;
		for (const tr of toolResults) {
			const text = tr.content[0]?.type === "text" ? tr.content[0].text : "";
			if (text.includes("cleared")) {
				clearedCount++;
			} else {
				keptCount++;
			}
		}
		expect(clearedCount).toBeGreaterThan(0);
		expect(keptCount).toBeGreaterThan(0);
	});

	it("strips thinking blocks from assistant messages", async () => {
		const rt = setup();
		const now = Date.now();
		const messages: AgentMessage[] = [
			createUser("think about this", now - 1000),
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "I need to reason about this carefully" },
					{ type: "text", text: "Here is my answer" },
				],
				api: "openai-completions",
				provider: "faux",
				model: "faux-1",
				usage: createUsage(50),
				stopReason: "stop",
				timestamp: now - 500,
			} as AssistantMessage,
		];

		const transformed = await transformContext(rt, messages);

		const assistantMessages = transformed.filter((msg) => msg.role === "assistant") as AssistantMessage[];
		expect(assistantMessages).toHaveLength(1);

		const content = assistantMessages[0].content;
		expect(Array.isArray(content)).toBe(true);
		const hasThinking = (content as Array<{ type: string }>).some((block) => block.type === "thinking");
		expect(hasThinking).toBe(false);

		const hasText = (content as Array<{ type: string; text?: string }>).some(
			(block) => block.type === "text" && block.text?.includes("Here is my answer"),
		);
		expect(hasText).toBe(true);
	});

	it("appends recovery messages after compaction when files were read", async () => {
		const rt = setup();
		const tempDir = mkdtempSync(join(tmpdir(), "mc-recovery-"));
		tempDirs.push(tempDir);
		const tempFilePath = join(tempDir, "test-file.txt");
		writeFileSync(tempFilePath, "Hello world file content", "utf-8");

		// 夹具分支：普通消息 + 一条带 readFiles details 的 compaction 条目
		const branch: SessionEntryFixture[] = [
			messageEntry(createUser("one", Date.now() - 2000)),
			messageEntry(createAssistant("reply one", Date.now() - 1500)),
			messageEntry(createUser("two", Date.now() - 1000)),
			messageEntry(createAssistant("reply two", Date.now() - 500)),
			{
				type: "compaction",
				id: "entry-compaction-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				summary: "summary of conversation",
				firstKeptEntryId: "entry-kept-1",
				tokensBefore: 100,
				details: { readFiles: [tempFilePath] },
			},
		];

		await rt.emit(
			"session_compact",
			{ type: "session_compact", compactionEntry: branch[4], fromExtension: false, reason: "manual", willRetry: false },
			ctxWithBranch(rt, branch),
		);

		// Check for recovery entries
		const recoveryEntries = rt.entries.filter((entry) => entry.customType === "compaction_recovery");
		expect(recoveryEntries.length).toBeGreaterThan(0);

		// 恢复消息经 sendMessage nextTurn 注入（fork 断言条目存在；这里同时断言注入内容）
		expect(rt.sendMessage).toHaveBeenCalled();
		const sent = rt.sendMessage.mock.calls.map((c) => c[0]) as Array<{ customType: string; content: string }>;
		expect(sent.some((m) => m.customType === "compaction_recovery" && m.content.includes("[File context restored:"))).toBe(true);
	});

	it("sliding window truncates old messages through context hook", async () => {
		// fork 版写 compaction.json + chdir 走默认导出；等价迁移：直接用
		// createMultiCompaction 配置覆盖（同一条 setupMultiCompaction 路径）。
		const rt = setup(
			createMultiCompaction({
				strategy: "sliding-window",
				slidingWindow: { enabled: true, windowTokens: 200, truncationNotice: true },
				toolResultBudget: { enabled: false },
				snipCompact: { enabled: false },
				microcompact: { enabled: false },
				contextFold: { enabled: false },
				reactive: { enabled: false },
				sessionMemory: { enabled: false },
				halfCompaction: { enabled: false },
				segmentCompaction: { enabled: false },
				postCompactRecovery: { enabled: false },
			}) as (pi: Parameters<typeof multiCompaction>[0]) => void,
		);

		// Seed many messages exceeding windowTokens (200)
		const now = Date.now();
		const messages: AgentMessage[] = [];
		for (let i = 0; i < 20; i++) {
			messages.push(createUser(`This is message number ${i} with enough text to use tokens`, now - 20_000 + i * 1000));
		}

		const transformed = await transformContext(rt, messages);

		// Should be fewer messages than original
		expect(transformed.length).toBeLessThan(messages.length);
		// Should contain truncation notice
		const hasNotice = transformed.some(
			(msg) =>
				msg.role === "user" &&
				typeof msg.content === "object" &&
				Array.isArray(msg.content) &&
				msg.content.some(
					(block) =>
						typeof block === "object" &&
						"type" in block &&
						block.type === "text" &&
						typeof block.text === "string" &&
						block.text.includes("Sliding window"),
				),
		);
		expect(hasNotice).toBe(true);
	});

	it("context fold returns boundary drafts (custom metadata + context_edit null) on turn_end", async () => {
		const rt = setup();
		const branch: SessionEntryFixture[] = [];
		const now = Date.now();

		// Seed old assistant messages (older than maxAgeMs=30min, more than keepRecentCount=6)
		const oldTimestamp = now - 60 * 60 * 1000; // 1 hour ago
		for (let i = 0; i < 10; i++) {
			branch.push(messageEntry(createUser(`prompt ${i}`, oldTimestamp + i * 100)));
			branch.push(messageEntry(createAssistant(`Response ${i} with some content`, oldTimestamp + i * 100 + 50)));
		}

		const results = await rt.emit("turn_end", makeTurnEndEvent(), ctxWithBranch(rt, branch));
		const result = results[0] as
			| { entries?: Array<Record<string, unknown>> }
			| undefined;

		// 返回了 boundary drafts（fork 是直接落盘 deletion 条目；上游经核心提交）
		expect(result).toBeDefined();
		const entries = result!.entries!;
		// 恰好 1 条批量 custom 条目 + N 条 context_edit
		const customDrafts = entries.filter((e) => e.type === "custom");
		expect(customDrafts).toHaveLength(1);
		expect(customDrafts[0].customType).toBe("compaction_fold");
		const foldData = customDrafts[0].data as { count: number; folds: unknown[] };
		expect(foldData.count).toBeGreaterThan(0);
		expect(foldData.folds).toHaveLength(foldData.count);

		const editDrafts = entries.filter((e) => e.type === "context_edit");
		expect(editDrafts.length).toBe(foldData.count);
		for (const draft of editDrafts) {
			expect(draft.replacement).toBeNull();
			expect(typeof draft.targetId).toBe("string");
		}

		// 折叠摘要经 sendMessage nextTurn 注入
		expect(rt.sendMessage).toHaveBeenCalledTimes(1);
		const [sentMsg, sentOpts] = rt.sendMessage.mock.calls[0] as [
			{ customType: string; content: string; display: boolean },
			{ deliverAs: string },
		];
		expect(sentMsg.customType).toBe("compaction_fold");
		expect(sentMsg.display).toBe(false);
		expect(sentOpts.deliverAs).toBe("nextTurn");
		expect(sentMsg.content).toContain("[Context fold:");

		// 用户通知
		expect(rt.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Context fold: folded"), "info");
	});

	it("context fold does not re-fold already-hidden messages after cooldown", async () => {
		const rt = setup();
		const branch: SessionEntryFixture[] = [];
		const now = Date.now();

		vi.useFakeTimers();
		vi.setSystemTime(now);

		const oldTimestamp = now - 60 * 60 * 1000; // 1 hour ago
		for (let i = 0; i < 10; i++) {
			branch.push(messageEntry(createUser(`prompt ${i}`, oldTimestamp + i * 100)));
			branch.push(messageEntry(createAssistant(`Response ${i} with some content`, oldTimestamp + i * 100 + 50)));
		}

		// 第一次 turn_end：折叠若干条
		const first = await rt.emit("turn_end", makeTurnEndEvent(), ctxWithBranch(rt, branch));
		const firstResult = first[0] as { entries?: Array<Record<string, unknown>> } | undefined;
		expect(firstResult?.entries).toBeDefined();
		const firstEdits = firstResult!.entries!.filter((e) => e.type === "context_edit");
		expect(firstEdits.length).toBeGreaterThan(0);

		// 模拟核心提交：把 boundary drafts 落进分支（上游由 agent-session 提交）
		let seq = 0;
		for (const draft of firstResult!.entries!) {
			branch.push({
				id: `draft-${++seq}`,
				parentId: null,
				timestamp: new Date().toISOString(),
				...draft,
			});
		}

		// 冷却期内（fork 的 minIntervalMs 门控）：不再折叠
		const second = await rt.emit("turn_end", makeTurnEndEvent({ turnIndex: 1 }), ctxWithBranch(rt, branch));
		expect(second[0]).toBeUndefined();
		expect(rt.sendMessage).toHaveBeenCalledTimes(1);

		// 冷却过后：已隐藏的条目（context_edit null）不再进入折叠集合 —— 无新折叠
		vi.setSystemTime(now + (DEFAULT_CONFIG.contextFold.minIntervalMs + 60_000));
		const third = await rt.emit("turn_end", makeTurnEndEvent({ turnIndex: 2 }), ctxWithBranch(rt, branch));
		expect(third[0]).toBeUndefined();
		expect(rt.sendMessage).toHaveBeenCalledTimes(1);
		expect(rt.entries.filter((e) => e.customType === "compaction_fold")).toHaveLength(0);
	});

	it("half compaction strategy returns half summary via session_before_compact", async () => {
		const rt = setup(
			createMultiCompaction({
				strategy: "half",
				halfCompaction: { enabled: true, ratio: 0.5 },
			}) as (pi: Parameters<typeof multiCompaction>[0]) => void,
		);
		// cwd 指向空临时目录：sessionMemory 处理器（默认启用、注册在后）不该读到
		// 开发仓的 .pi/memory 而覆盖掉策略结果（上游 runner 语义：后者的非空返回
		// 覆盖前者）。
		const isolatedCwd = mkdtempSync(join(tmpdir(), "mc-half-"));
		tempDirs.push(isolatedCwd);

		const messages: AgentMessage[] = Array.from({ length: 8 }, (_, i) =>
			createUser(`Message ${i} for half compaction test`, Date.now() - 10_000 + i * 100),
		);
		const signal = new AbortController().signal;
		const results = await rt.emit(
			"session_before_compact",
			{
				type: "session_before_compact",
				preparation: makePreparation({ messagesToSummarize: messages, tokensBefore: 5000 }),
				branchEntries: [],
				reason: "threshold",
				willRetry: false,
				signal,
			},
			runtime!.createContext({ cwd: isolatedCwd }),
		);

		const result = results[0] as { compaction?: { summary: string; details?: unknown } } | undefined;
		expect(result?.compaction).toBeDefined();
		expect(result!.compaction!.summary).toContain("Half Compaction Summary");
		expect(result!.compaction!.summary).toContain("Compressed 4 message(s)");

		// 策略元数据条目
		const strategyEntries = rt.entries.filter((e) => e.customType === "compaction_strategy");
		expect(strategyEntries).toHaveLength(1);
		expect(strategyEntries[0].data).toMatchObject({ strategy: "half", tokensBefore: 5000 });
	});

	it("segment compaction strategy returns multi-segment summary via session_before_compact", async () => {
		const rt = setup(
			createMultiCompaction({
				strategy: "segment",
				segmentCompaction: { enabled: true, segmentCount: 3 },
			}) as (pi: Parameters<typeof multiCompaction>[0]) => void,
		);
		const isolatedCwd = mkdtempSync(join(tmpdir(), "mc-segment-"));
		tempDirs.push(isolatedCwd);

		const messages: AgentMessage[] = Array.from({ length: 12 }, (_, i) =>
			createUser(`Message ${i} for segment compaction`, Date.now() - 10_000 + i * 100),
		);
		// 同时锚定 prepareSegmentCompaction 的纯函数行为（fork 用例 15 的断言）
		const pure = prepareSegmentCompaction(makePreparation({ messagesToSummarize: messages }), {
			enabled: true,
			segmentCount: 3,
		});
		expect(pure!.summary).toContain("Segment 1/3");
		expect(pure!.summary).toContain("Segment 2/3");
		expect(pure!.summary).toContain("Segment 3/3");

		const results = await rt.emit(
			"session_before_compact",
			{
				type: "session_before_compact",
				preparation: makePreparation({ messagesToSummarize: messages, tokensBefore: 8000 }),
				branchEntries: [],
				reason: "manual",
				willRetry: false,
				signal: new AbortController().signal,
			},
			runtime!.createContext({ cwd: isolatedCwd }),
		);

		const result = results[0] as { compaction?: { summary: string } } | undefined;
		expect(result?.compaction).toBeDefined();
		expect(result!.compaction!.summary).toContain("Segment Compaction Summary");
		const strategyEntries = rt.entries.filter((e) => e.customType === "compaction_strategy");
		expect(strategyEntries).toHaveLength(1);
	});

	it("session memory overrides compaction with memory files", async () => {
		const rt = setup();
		const tempDir = mkdtempSync(join(tmpdir(), "mc-memory-"));
		tempDirs.push(tempDir);
		const memoryDir = join(tempDir, ".pi", "memory");
		mkdirSync(memoryDir, { recursive: true });
		writeFileSync(join(memoryDir, "notes.md"), "# Project Notes\nKey decisions and context for the session", "utf-8");

		const messages: AgentMessage[] = Array.from({ length: 8 }, (_, i) =>
			createUser(`Message ${i} for memory test`, Date.now() - 10_000 + i * 100),
		);
		const results = await rt.emit(
			"session_before_compact",
			{
				type: "session_before_compact",
				preparation: makePreparation({ messagesToSummarize: messages, tokensBefore: 4000 }),
				branchEntries: [],
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
			},
			runtime!.createContext({ cwd: tempDir }),
		);

		const result = results[0] as { compaction?: { summary: string } } | undefined;
		expect(result?.compaction).toBeDefined();
		// The summary should contain the memory file content
		expect(result!.compaction!.summary).toContain("notes.md");
		expect(result!.compaction!.summary).toContain("Project Notes");

		// Verify a session memory entry was appended
		const memoryEntries = rt.entries.filter((e) => e.customType === "compaction_session_memory");
		expect(memoryEntries.length).toBeGreaterThan(0);
	});

	it("reactive hook appends entry on 429 response", async () => {
		const rt = setup();
		await rt.emit("after_provider_response", { type: "after_provider_response", status: 429, headers: {} });
		const rateLimitEntries = rt.entries.filter((e) => e.customType === "compaction_rate_limit");
		expect(rateLimitEntries.length).toBeGreaterThan(0);
		expect(rt.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Rate limited"), "warning");
	});

	it("reactive hook appends entry on 503 response", async () => {
		const rt = setup();
		await rt.emit("after_provider_response", { type: "after_provider_response", status: 503, headers: {} });
		const serverErrorEntries = rt.entries.filter((e) => e.customType === "compaction_server_error");
		expect(serverErrorEntries.length).toBeGreaterThan(0);
	});

	it("reactive turn_end warns at high context usage and resets per agent/session start", async () => {
		const rt = setup();
		const ctx = rt.createContext({
			getContextUsage: () => ({ tokens: 100_000, contextWindow: 128_000, percent: 78.1 }),
		});
		await rt.emit("turn_end", makeTurnEndEvent(), ctx);
		expect(rt.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Context high"), "info");

		// 同一轮不重复告警
		await rt.emit("turn_end", makeTurnEndEvent({ turnIndex: 1 }), ctx);
		expect(rt.ui.notify).toHaveBeenCalledTimes(1);

		// agent_start 重置后可再次告警；达到 forceCompactPercent 时是 critical 文案
		await rt.emit("agent_start", { type: "agent_start" }, ctx);
		const criticalCtx = rt.createContext({
			getContextUsage: () => ({ tokens: 118_000, contextWindow: 128_000, percent: 92.2 }),
		});
		await rt.emit("turn_end", makeTurnEndEvent({ turnIndex: 2 }), criticalCtx);
		expect(rt.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Context critical"), "warning");

		// tokens 未知（null）时安静
		await rt.emit("agent_start", { type: "agent_start" }, ctx);
		const nullCtx = rt.createContext({ getContextUsage: () => ({ tokens: null, contextWindow: 128_000, percent: null }) });
		await rt.emit("turn_end", makeTurnEndEvent({ turnIndex: 3 }), nullCtx);
		expect(rt.ui.notify).toHaveBeenCalledTimes(2);
	});

	it("default export loads reactive thresholds from .pi/compaction.json in cwd", async () => {
		// loadConfig() 读 process.cwd()/.pi/compaction.json（fork 行为）；用临时目录
		// + chdir 钉住：文件里的 warnPercent=50 / forceCompactPercent=70 覆盖默认
		// 的 75/90 —— 55% 用量（低于默认 warn 75）也要告警。
		const tempDir = mkdtempSync(join(tmpdir(), "mc-config-"));
		tempDirs.push(tempDir);
		mkdirSync(join(tempDir, ".pi"), { recursive: true });
		writeFileSync(
			join(tempDir, ".pi", "compaction.json"),
			JSON.stringify({ reactive: { enabled: true, warnPercent: 50, forceCompactPercent: 70 } }),
			"utf-8",
		);
		const originalCwd = process.cwd();
		process.chdir(tempDir);
		try {
			const rt = setup(multiCompaction as (pi: Parameters<typeof multiCompaction>[0]) => void);
			const ctx = rt.createContext({
				getContextUsage: () => ({ tokens: 70_000, contextWindow: 128_000, percent: 54.7 }),
			});
			await rt.emit("turn_end", makeTurnEndEvent(), ctx);
			expect(rt.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Context high"), "info");
		} finally {
			process.chdir(originalCwd);
		}
	});

	it("compact-force command triggers ctx.compact and records compaction_force entry", async () => {
		const rt = setup();
		const compact = vi.fn(
			(options: { onComplete?: (result: { tokensBefore: number }) => void; onError?: (error: Error) => void }) => {
				options.onComplete?.({ tokensBefore: 12_345 });
			},
		);
		const ctx = rt.createContext({ compact });
		await rt.callCommand("compact-force", "", ctx);
		expect(compact).toHaveBeenCalledTimes(1);
		const callArgs = compact.mock.calls[0][0] as { customInstructions?: string; onComplete?: (r: { tokensBefore: number }) => void };
		expect(callArgs.customInstructions).toBeUndefined();
		const forceEntries = rt.entries.filter((e) => e.customType === "compaction_force");
		expect(forceEntries).toHaveLength(1);
		expect(forceEntries[0].data).toMatchObject({ tokensBefore: 12_345, total: 1 });
		expect(rt.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Compaction done: 12,345"), "info");
	});

	it("hook chain applies L1 snip, L2 microcompact, and thinking block stripping in one pass", async () => {
		const rt = setup();
		const now = Date.now();
		const messages: AgentMessage[] = [];

		// Seed 60+ messages to trigger snip compact (maxMessages default is 50)
		for (let i = 0; i < 35; i++) {
			messages.push(createUser(`User prompt ${i} with enough text to be meaningful`, now - 20_000 + i * 100));
			messages.push({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: `Reasoning about ${i}` },
					{ type: "text", text: `Assistant reply ${i}` },
				],
				api: "openai-completions",
				provider: "faux",
				model: "faux-1",
				usage: createUsage(50),
				stopReason: "stop",
				timestamp: now - 19_500 + i * 100,
			} as AssistantMessage);
		}

		// Add tool results to trigger L2 microcompact
		const branch: SessionEntryFixture[] = [];
		for (let i = 0; i < 8; i++) {
			appendToolResultPair(branch, {
				toolName: "read",
				content: `Tool result ${i} with substantial content that exceeds the placeholder length threshold to be considered for compaction`,
				timestamp: now - 5_000 + i * 100,
			});
		}
		messages.push(...branch.filter((e) => e.type === "message").map((e) => (e as { message: AgentMessage }).message));

		const transformed = await transformContext(rt, messages);

		// L1 snip: fewer messages than original
		expect(transformed.length).toBeLessThan(messages.length);

		// L2 microcompact: some tool results should be compacted
		const toolResults = transformed.filter((msg) => msg.role === "toolResult") as ToolResultMessage[];
		const compactedCount = toolResults.filter((tr) => {
			const text = tr.content[0]?.type === "text" ? tr.content[0].text : "";
			return text.includes("compacted") || text.includes("cleared");
		}).length;
		expect(compactedCount).toBeGreaterThan(0);

		// Thinking blocks stripped: no thinking blocks in output
		const assistantMessages = transformed.filter((msg) => msg.role === "assistant") as AssistantMessage[];
		for (const am of assistantMessages) {
			if (Array.isArray(am.content)) {
				const hasThinking = am.content.some((block) => block.type === "thinking");
				expect(hasThinking).toBe(false);
			}
		}
	});

	// 关掉 interval 门控模块：fork 用例 12/13 依赖时钟（首次调用才跑门控层），
	// 两次 transformContext 之间门控状态不同会导致输出必然不同——fork 自己在
	// 用例 20 / stress-determinism 里就是用这个配置覆盖做的确定性验证。
	function deterministicFactory() {
		return createMultiCompaction({
			contextFold: { ...DEFAULT_CONFIG.contextFold, enabled: false },
			microcompact: { ...DEFAULT_CONFIG.microcompact, minIntervalMs: 0 },
			sessionMemory: { ...DEFAULT_CONFIG.sessionMemory, enabled: false },
			snipCompact: { ...DEFAULT_CONFIG.snipCompact, minIntervalMs: 0 },
			toolResultBudget: { ...DEFAULT_CONFIG.toolResultBudget, minIntervalMs: 0 },
		}) as (pi: Parameters<typeof multiCompaction>[0]) => void;
	}

	it("identical messages produce identical output (deterministic)", async () => {
		const rt = setup(deterministicFactory());
		const now = Date.now();

		const seedMessages = (): AgentMessage[] => {
			const msgs: AgentMessage[] = [];
			for (let i = 0; i < 10; i++) {
				msgs.push(createUser(`Prompt ${i}`, now - 10_000 + i * 100));
				msgs.push(createAssistant(`Reply ${i}`, now - 9_500 + i * 100, 50));
			}
			for (let i = 0; i < 5; i++) {
				msgs.push(
					createToolResult("bash", `Output ${i} with enough text to not be considered already compacted by the placeholder heuristic`, now - 5_000 + i * 100),
				);
			}
			return msgs;
		};

		const messagesA = seedMessages();
		const messagesB = structuredClone(messagesA);

		const outputA = await transformContext(rt, messagesA);
		const outputB = await transformContext(rt, messagesB);

		expect(outputA).toEqual(outputB);
	});

	it("new messages do not invalidate cache prefix of existing messages", async () => {
		const rt = setup(deterministicFactory());
		const now = Date.now();

		const baseMessages: AgentMessage[] = [];
		for (let i = 0; i < 6; i++) {
			baseMessages.push(createUser(`Prompt ${i}`, now - 10_000 + i * 100));
			baseMessages.push(createAssistant(`Reply ${i}`, now - 9_500 + i * 100, 50));
		}

		// First transform
		const outputA = await transformContext(rt, structuredClone(baseMessages));

		// Add one new user message
		const extendedMessages = [...structuredClone(baseMessages), createUser("New message", now + 1000)];

		const outputB = await transformContext(rt, extendedMessages);

		// The prefix (all messages except the new one) should be identical
		const prefixB = outputB.slice(0, outputA.length);
		expect(prefixB).toEqual(outputA);

		// The new message should be present
		expect(outputB.length).toBeGreaterThan(outputA.length);
	});

	it("repeated transformContext compounds compaction", async () => {
		const rt = setup(deterministicFactory());
		const now = Date.now();

		const seed = (from: number, to: number, label: string): AgentMessage[] => {
			const msgs: AgentMessage[] = [];
			for (let i = from; i < to; i++) {
				msgs.push(createUser(`Prompt ${i}`, now - 10_000 + i * 100));
				msgs.push(createToolResult("read", `${label} tool result ${i} that is long enough to not be considered already compacted by the placeholder check`, now - 9_000 + i * 100));
			}
			return msgs;
		};

		const outputA = await transformContext(rt, seed(0, 5, "Initial"));
		const compactedA = outputA.filter((m) => m.role === "toolResult" && isCompactedToolResult(m)).length;

		const outputB = await transformContext(rt, [
			...seed(0, 5, "Initial"),
			...seed(5, 10, "Additional"),
		]);
		const compactedB = outputB.filter((m) => m.role === "toolResult" && isCompactedToolResult(m)).length;

		// B should have more compacted results than A (cumulative)
		expect(compactedB).toBeGreaterThan(compactedA);
	});

	it("transformContext produces identical output across 5 calls", async () => {
		const rt = setup(
			createMultiCompaction({
				contextFold: { ...DEFAULT_CONFIG.contextFold, enabled: false },
				microcompact: { ...DEFAULT_CONFIG.microcompact, minIntervalMs: 0 },
			}) as (pi: Parameters<typeof multiCompaction>[0]) => void,
		);
		const now = Date.now();

		const baseMessages: AgentMessage[] = [];
		for (let i = 0; i < 8; i++) {
			baseMessages.push(createUser(`Prompt ${i}`, now - 10_000 + i * 100));
			baseMessages.push({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: `Thinking about ${i}` },
					{ type: "text", text: `Reply ${i}` },
				],
				api: "openai-completions",
				provider: "faux",
				model: "faux-1",
				usage: createUsage(50),
				stopReason: "stop",
				timestamp: now - 9_500 + i * 100,
			} as AssistantMessage);
		}
		for (let i = 0; i < 6; i++) {
			baseMessages.push(
				createToolResult("bash", `Result ${i} with enough text to not be considered already compacted by the placeholder length check`, now - 5_000 + i * 100),
			);
		}

		const outputs: AgentMessage[][] = [];
		for (let run = 0; run < 5; run++) {
			const result = await transformContext(rt, structuredClone(baseMessages));
			outputs.push(result);
		}

		// All 5 outputs should be deeply equal
		for (let i = 1; i < outputs.length; i++) {
			expect(outputs[i]).toEqual(outputs[0]);
		}
	});
});
