/**
 * @vitest-environment node
 *
 * learning 扩展 memory_* 事件/条目兼容迁移测试（fork
 * `extensions/learning/__tests__/index-memory-events.test.ts` 的等价迁移）：
 * prefetch 三段条目（memory_prefetch → memory_prefetch_result → memory_inject）、
 * extension 来源的 prompt 跳过 prefetch、已注入指纹去重、LLM 未落定时 context
 * 不阻塞、失败 toolResult 的 turn 不提取。
 *
 * fork 的手写 fake-pi 换成 `_compat/testing` 工具包（callLLM 用
 * runtime.llm.responses 队列）；HOME / PI_CODING_AGENT_DIR 隔离。
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import learningExtension from "../../../../extensions/learning/index.ts";
import { LearningStore } from "../../../../extensions/learning/store.ts";
import { MAX_RELEVANT_MEMORIES } from "../../../../extensions/learning/utils.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import { installIsolation, type IsolationHandle } from "./helpers.ts";

let tempDir: string;
let projectDir: string;
let isolation: IsolationHandle;
let runtime: ExtensionTestRuntime | undefined;

beforeEach(() => {
  isolation = installIsolation("index-events");
  tempDir = mkdtempSync(join(tmpdir(), "learning-index-events-"));
  projectDir = join(tempDir, "project");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  isolation.restore();
});

function userMessage(text: string): Record<string, unknown> {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(text: string): Record<string, unknown> {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function failedToolResultMessage(text: string): Record<string, unknown> {
  return { role: "toolResult", content: [{ type: "text", text }], isError: true, timestamp: Date.now() };
}

async function seedMemoryFile(): Promise<void> {
  const store = new LearningStore(projectDir);
  mkdirSync(store.paths.memoryDir, { recursive: true });
  writeFileSync(
    join(store.paths.memoryDir, "remote-preference.md"),
    "---\nname: Remote Preference\ndescription: SSH preference\ntype: feedback\n---\nConfirm hostname and pwd before remote actions.\n",
    "utf-8",
  );
}

/** 每个 runtime 一个独立 session 目录：ctx.sessionDataDir（注入指纹持久化）
 *  落在 <sessionDir>/data/<sessionId>/learning 下，跨测试共享会互相恢复指纹
 *  （fork 的 fake ctx 是 per-test 的 join(tempDir, "session-data")）。 */
let sessionCounter = 0;

function createRuntime(options: { sessionManager?: Record<string, unknown> } = {}): ExtensionTestRuntime {
  sessionCounter += 1;
  const sessionId = `learning-events-${sessionCounter}`;
  const sessionManager = options.sessionManager ?? {
    getSessionId: () => sessionId,
    getSessionDir: () => join(tempDir, `session-data-${sessionCounter}`),
    getSessionName: () => undefined,
    getEntries: () => [],
    getBranch: () => [],
  };
  const instance = createExtensionTestRuntime({ cwd: projectDir });
  // createContext 时带上独立 sessionManager（工具包默认共享 /tmp/test-session-dir）
  const originalCreateContext = instance.createContext.bind(instance);
  instance.createContext = ((overrides: Record<string, unknown> = {}) =>
    originalCreateContext({ sessionManager, ...overrides })) as typeof instance.createContext;
  learningExtension(instance.pi);
  runtime = instance;
  return instance;
}


/**
 * 等 prefetch 落定：before_agent_start 里 waitForOperation(...).then 会把
 * `memory_prefetch_result` 条目 append 进来，落定后再 emit context 才可能注入。
 * fork 原版用固定 setTimeout(20)——在高负载机器上是竞态，改成条件轮询
 * （断言本身不变）。
 */
async function waitPrefetchSettled(
  instance: ExtensionTestRuntime,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (instance.entries.some((entry) => entry.customType === "memory_prefetch_result")) return;
    if (Date.now() > deadline) throw new Error("prefetch did not settle in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("learning extension memory event compatibility", () => {
  it("emits renderable memory_* custom entries in prefetch-result-inject order", async () => {
    await seedMemoryFile();
    const instance = createRuntime();
    const ctx = instance.createContext({ cwd: projectDir });

    await instance.emit("session_start", {}, ctx);
    await instance.emit(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "base", prompt: "remote ssh preference" },
      ctx,
    );
    await waitPrefetchSettled(instance);

    const results = (await instance.emit(
      "context",
      { type: "context", messages: [userMessage("remote ssh preference")] },
      ctx,
    )) as Array<{ messages?: unknown[] } | undefined>;

    expect(results[results.length - 1]?.messages).toHaveLength(2);
    expect(instance.entries.map((entry) => entry.customType)).toEqual([
      "memory_prefetch",
      "memory_prefetch_result",
      "memory_inject",
    ]);
    const [prefetch, prefetchResult, inject] = instance.entries.map((entry) => entry.data as Record<string, unknown>);
    expect(prefetch.operationId).toBe(prefetchResult.operationId);
    expect(prefetchResult.operationId).toBe(inject.operationId);
    expect(prefetch.phaseOrder).toBe(1);
    expect(prefetchResult.phaseOrder).toBe(2);
    expect(inject.phaseOrder).toBe(3);
    expect(inject.source).toBe("learning");
    // memory_inject 条目形状（fork 同形；live 测试按同一形状对账）
    expect(inject.summary).toBe("Injected memory context");
    expect(inject.injectedBytes).toBeGreaterThan(0);
    expect(typeof inject.fingerprint).toBe("string");
    expect((inject.selectedFiles as string[]).join(",")).toContain("remote-preference.md");
    expect(inject.skipped).toBeUndefined();
  });

  it("skips memory prefetch for extension-origin delegate replies", async () => {
    await seedMemoryFile();
    const instance = createRuntime();
    const ctx = instance.createContext({ cwd: projectDir });

    await instance.emit("session_start", {}, ctx);
    await instance.emit(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "base", prompt: "delegate reply summary", source: "extension" },
      ctx,
    );
    // 断言“没有条目”——等久一点让负负载下的错误 prefetch 也来得及出现（fork 固定 20ms）
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(instance.entries.map((entry) => entry.customType)).toEqual([]);
  });

  it("recognizes existing array-content memory context and skips duplicate injection", async () => {
    await seedMemoryFile();
    const first = createRuntime();
    const firstCtx = first.createContext({ cwd: projectDir });
    await first.emit("session_start", {}, firstCtx);
    await first.emit(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "base", prompt: "remote ssh preference" },
      firstCtx,
    );
    await waitPrefetchSettled(first);

    const firstResults = (await first.emit(
      "context",
      { type: "context", messages: [userMessage("remote ssh preference")] },
      firstCtx,
    )) as Array<{ messages?: unknown[] } | undefined>;
    expect(firstResults[firstResults.length - 1]?.messages).toHaveLength(2);

    // 第二个 runtime（新扩展实例，同 project）——共享桥是全局单例，第二次创建会
    // 替换它；第一个 runtime 的断言已在上面完成，不受影响。
    const second = createRuntime();
    const secondCtx = second.createContext({ cwd: projectDir });
    await second.emit("session_start", {}, secondCtx);
    await second.emit(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "base", prompt: "remote ssh preference again" },
      secondCtx,
    );
    await waitPrefetchSettled(second);

    const secondResults = await second.emit(
      "context",
      {
        type: "context",
        messages: [...((firstResults[firstResults.length - 1]?.messages ?? []) as unknown[]), userMessage("remote ssh preference again")],
      },
      secondCtx,
    );

    expect(secondResults[secondResults.length - 1]).toBeUndefined();
    const injectEntries = second.entries.filter((entry) => entry.customType === "memory_inject");
    expect(injectEntries).toHaveLength(1);
    expect(injectEntries[0]!.data).toMatchObject({
      skipped: true,
      alreadyInjected: true,
      skipReason: "already_in_context",
      injectedBytes: 0,
      source: "learning",
    });
    second.cleanup();
  });

  it("does not block context while LLM prefetch is still running", async () => {
    const store = new LearningStore(projectDir);
    mkdirSync(store.paths.memoryDir, { recursive: true });
    for (let index = 0; index < MAX_RELEVANT_MEMORIES + 1; index++) {
      writeFileSync(
        join(store.paths.memoryDir, `memory-${index}.md`),
        `---\nname: Memory ${index}\ndescription: slow llm memory ${index}\ntype: feedback\n---\nMemory ${index}\n`,
        "utf-8",
      );
    }
    const instance = createRuntime();
    // LLM 假件默认是"队列空 → 立即返回空文本"（会立刻落定）；本用例需要"永不
    // 落定"，用 deferred 覆盖 ctx.modelRegistry（fork 原版 mock 的是 pi.callLLM）。
    const deferred = Promise.withResolvers<string>();
    let llmCallCount = 0;
    const deferredRegistry = {
      streamSimple: () => {
        llmCallCount += 1;
        return {
          result: () =>
            deferred.promise.then((text) => ({
              role: "assistant" as const,
              content: [{ type: "text" as const, text }],
              api: "openai-completions",
              provider: "mock",
              model: "mock-1",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop" as const,
              timestamp: Date.now(),
            })),
        };
      },
    };
    const ctx = instance.createContext({ cwd: projectDir, modelRegistry: deferredRegistry });

    await instance.emit("session_start", {}, ctx);
    await instance.emit(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "base", prompt: "slow memory selection" },
      ctx,
    );
    const deadline = Date.now() + 5_000;
    for (;;) {
      if (llmCallCount > 0) break;
      if (Date.now() > deadline) throw new Error("prefetch never called the LLM");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(llmCallCount).toBe(1);

    const contextResults = await instance.emit(
      "context",
      { type: "context", messages: [userMessage("slow memory selection")] },
      ctx,
    );
    // prefetch 未落定 → context 处理器同步返回 undefined（不注入、不阻塞）
    expect(contextResults[contextResults.length - 1]).toBeUndefined();
    expect(instance.entries.map((entry) => entry.customType)).toEqual(["memory_prefetch"]);

    deferred.resolve(JSON.stringify({ selected: [] }));
    await waitPrefetchSettled(instance);
  });

  it("skips memory and skill learning for turns with failed tool results", async () => {
    const instance = createRuntime();
    const ctx = instance.createContext({ cwd: projectDir });
    await instance.emit("session_start", {}, ctx);

    await instance.emit(
      "agent_end",
      {
        messages: [
          userMessage("Remember that failed tool output should never become a project learning candidate."),
          assistantMessage("I will inspect the project and save a reusable workflow."),
          failedToolResultMessage("bash failed: permission denied while trying to inspect secrets"),
        ],
      },
      ctx,
    );

    const snapshot = await new LearningStore(projectDir).getSnapshot();
    expect(snapshot.candidates).toHaveLength(0);
  });
});
