/**
 * @vitest-environment node
 *
 * _multi-compaction 压力用例（来源：fork
 * `test/suite/multi-compaction-stress.test.ts` 中属于扩展自身行为的用例，
 * 等价迁移到 _compat/testing 运行时；依赖 fork 核心 `_runAutoCompaction` /
 * circuit breaker 内部实现的用例不迁移，见本目录 MIGRATION.md）。
 *
 * 计时断言沿用 fork 的宽松上限（10s/15s）；本仓开发机同时是 CI/远程桌面机，
 * 负载高时绝对耗时波动大，这些断言只防"灾难性退化"，不测性能基线。
 */
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMultiCompaction } from "../../../../extensions/_multi-compaction/index.ts";
import type { ExtensionTestRuntime } from "../../../../extensions/_compat/testing";
import { createExtensionTestRuntime } from "../../../../extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;
const tempDirs: string[] = [];

function setup(factory: (pi: never) => void): ExtensionTestRuntime {
	runtime = createExtensionTestRuntime();
	factory(runtime.pi as never);
	return runtime;
}

afterEach(() => {
	runtime?.cleanup();
	runtime = undefined;
	vi.useRealTimers();
	for (const dir of tempDirs.splice(0)) {
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	}
	// tool-result-budget 的落盘目录（扩展写 os.tmpdir()/pi-tool-results/<cwd-slug>）
	const projectSlug = process.cwd().replace(/[/\\]/g, "-").replace(/^-/, "");
	const persistedDir = join(tmpdir(), "pi-tool-results", projectSlug);
	if (existsSync(persistedDir)) rmSync(persistedDir, { recursive: true, force: true });
});

// ── 夹具 ────────────────────────────────────────────────────────────────

function createUser(text: string, timestamp?: number): AgentMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: timestamp ?? Date.now(),
	};
}

function createToolResult(toolName: string, content: string, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${Math.random().toString(36).slice(2)}`,
		toolName,
		content: [{ type: "text", text: content }],
		isError: false,
		timestamp,
	};
}

/** 会话条目夹具（type:message / custom / context_edit，只填扩展读取的字段）。 */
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

async function transformContext(rt: ExtensionTestRuntime, messages: AgentMessage[]): Promise<AgentMessage[]> {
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

// ── 用例 ────────────────────────────────────────────────────────────────

describe("Multi-compaction stress tests", () => {
	it("handles burst of 500 tool results followed by compaction", async () => {
		const rt = setup(createMultiCompaction({}) as (pi: never) => void);

		const messages: AgentMessage[] = [];
		for (let i = 0; i < 500; i++) {
			messages.push(createUser(`read file ${i}`, Date.now() - (500 - i)));
			messages.push(createToolResult("read", `Content of file ${i}: ${"data ".repeat(100)}`, Date.now() - (500 - i)));
		}

		const startTime = Date.now();
		const transformed = await transformContext(rt, messages);
		const elapsed = Date.now() - startTime;

		// Should handle 500 messages without hanging
		expect(elapsed).toBeLessThan(10_000);

		// Context hooks should have compacted many results
		const toolResults = transformed.filter((msg) => msg.role === "toolResult") as ToolResultMessage[];
		const compactedCount = toolResults.filter((tr) => {
			const text = tr.content[0]?.type === "text" ? tr.content[0].text : "";
			return text.includes("cleared") || text.includes("compacted");
		}).length;

		expect(compactedCount).toBeGreaterThan(0);
	});

	it("tool-result-budget with massive tool output stays bounded", async () => {
		const rt = setup(createMultiCompaction({}) as (pi: never) => void);

		// Seed massive tool results (20 * 100KB = 2MB total)
		const messages: AgentMessage[] = [];
		for (let i = 0; i < 20; i++) {
			messages.push(createUser(`read file-${i}`, Date.now() - (20 - i)));
			messages.push(createToolResult("read", `data-${i}: ${"x".repeat(100 * 1024)}`, Date.now() - (20 - i)));
		}

		const startTime = Date.now();
		const transformed = await transformContext(rt, messages);
		const elapsed = Date.now() - startTime;

		// Should handle 2MB of tool results
		expect(elapsed).toBeLessThan(15_000);

		// Verify output is bounded
		const totalOutputSize = JSON.stringify(transformed).length;
		expect(totalOutputSize).toBeLessThan(2 * 1024 * 1024); // Less than 2MB

		// 落盘持久化确实发生（[persisted-output: 预览] 替换了原文）
		const persisted = transformed.filter((msg) => {
			if (msg.role !== "toolResult") return false;
			const text = (msg as ToolResultMessage).content[0];
			return text.type === "text" && text.text.includes("[persisted-output:");
		});
		expect(persisted.length).toBeGreaterThan(0);
	});

	it("context-fold custom entries stay O(turns) not O(messages)", async () => {
		const rt = setup(createMultiCompaction({}) as (pi: never) => void);
		const branch: SessionEntryFixture[] = [];
		const now = Date.now();
		const turnCount = 50;

		vi.useFakeTimers();
		vi.setSystemTime(now);

		let seq = 0;
		for (let turn = 0; turn < turnCount; turn++) {
			const oldTimestamp = now - (turnCount - turn) * 60 * 1000; // 1 hour ago → now

			for (let j = 0; j < 5; j++) {
				branch.push(messageEntry(createUser(`Turn ${turn} prompt ${j}`, oldTimestamp + j * 10)));
				branch.push(messageEntry({
					role: "assistant",
					content: [{ type: "text", text: `Response turn ${turn} msg ${j}` }],
					api: "openai-completions",
					provider: "faux",
					model: "faux-1",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 50, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: oldTimestamp + j * 10 + 5,
				}));
			}

			// Trigger turn_end to activate context-fold（cooldown 内的轮次自然跳过）
			const results = await rt.emit(
				"turn_end",
				{
					type: "turn_end",
					turnIndex: turn,
					message: createUser("end turn", now),
					toolResults: [],
					messageEntryId: "entry-turn-end",
					toolResultEntryIds: [],
					entries: [],
					continue: false,
					context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
					outcome: "completed",
				},
				ctxWithBranch(rt, branch),
			);

			// 模拟核心提交：boundary drafts 落进分支（custom 元数据 + context_edit）
			const result = results[0] as { entries?: SessionEntryFixture[] } | undefined;
			for (const draft of result?.entries ?? []) {
				branch.push({ id: `draft-${++seq}`, parentId: null, timestamp: new Date().toISOString(), ...draft });
			}
		}

		// Count compaction_fold custom entries
		const foldEntries = branch.filter(
			(e) => e.type === "custom" && (e as { customType?: string }).customType === "compaction_fold",
		);

		// Key assertion: fold entries should be O(turns), not O(messages)
		expect(foldEntries.length).toBeLessThanOrEqual(turnCount);

		// Verify each fold entry has batch data
		for (const entry of foldEntries) {
			const data = entry.data as { count?: number; folds?: unknown[] };
			expect(data).toBeDefined();
			expect(data.count).toBeGreaterThan(0);
			expect(data.folds).toBeDefined();
			expect(data.folds!.length).toBe(data.count);
		}

		// Simulated serialized size stays bounded（fork 预算 500KB / 250 messages）
		const totalSize = JSON.stringify(branch).length;
		expect(totalSize / 1024).toBeLessThan(500);

		// 每条被折叠的 assistant 消息恰好有一条 context_edit(replacement:null)
		const editEntries = branch.filter(
			(e) => e.type === "context_edit" && (e as { replacement?: unknown }).replacement === null,
		);
		const foldedCount = foldEntries.reduce((sum, e) => sum + ((e.data as { count: number }).count ?? 0), 0);
		expect(editEntries.length).toBe(foldedCount);
		expect(foldedCount).toBeGreaterThan(0);
	});
});
