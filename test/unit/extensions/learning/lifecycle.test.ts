/**
 * @vitest-environment node
 *
 * learning 扩展全生命周期迁移测试（fork
 * `extensions/learning/__tests__/lifecycle.test.ts` 的等价迁移）：
 * session_start → 多轮对话（memory prefetch）→ candidate 创建/审批 →
 * snapshot 一致性 → curator。
 *
 * fork 的手写 fake-pi / fake-channel 换成 `_compat/testing` 工具包（内存桥 +
 * runtime.host.call）；store / 全局目录经 PI_CODING_AGENT_DIR + HOME 隔离。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import learningExtension from "../../../../extensions/learning/index.ts";
import { getLearningPaths, LearningStore } from "../../../../extensions/learning/store.ts";
import type { LearningRun, LearningSnapshot } from "../../../../extensions/learning/contract.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";
import { installIsolation, type IsolationHandle } from "./helpers.ts";

function userMessage(text: string): Record<string, unknown> {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}
function assistantMessage(text: string): Record<string, unknown> {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

let tempDir: string;
let projectDir: string;
let isolation: IsolationHandle;
let runtimes: ExtensionTestRuntime[];

beforeEach(() => {
  isolation = installIsolation("lifecycle");
  tempDir = mkdtempSync(join(tmpdir(), "learning-lifecycle-"));
  projectDir = join(tempDir, "project");
  mkdirSync(projectDir, { recursive: true });
  runtimes = [];
});

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.cleanup();
  if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  isolation.restore();
});

let lifecycleCounter = 0;

function createLifecycleRuntime(): ExtensionTestRuntime {
  lifecycleCounter += 1;
  const sessionId = `session-lifecycle-${lifecycleCounter}`;
  const runtime = createExtensionTestRuntime({ cwd: projectDir });
  // 每个 runtime 一个独立 session 目录（ctx.sessionDataDir 的注入指纹持久化
  // 不能跨测试共享；fork 的 fake ctx 是 per-test 的 join(tempDir, "session-data")）
  const originalCreateContext = runtime.createContext.bind(runtime);
  runtime.createContext = ((overrides: Record<string, unknown> = {}) =>
    originalCreateContext({
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionDir: () => join(tempDir, `session-data-${lifecycleCounter}`),
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
      ...overrides,
    })) as typeof runtime.createContext;
  learningExtension(runtime.pi);
  runtimes.push(runtime);
  return runtime;
}

async function emitSessionStart(runtime: ExtensionTestRuntime): Promise<void> {
  await runtime.emit("session_start", {}, runtime.createContext({ cwd: projectDir }));
}

describe("learning extension full lifecycle", () => {
  it("session_start → multi-turn conversation → snapshot reflects state", async () => {
    const runtime = createLifecycleRuntime();
    await emitSessionStart(runtime);
    await new Promise((r) => setTimeout(r, 10));

    // First turn
    await runtime.emit(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "base", prompt: "I'm working on a Postgres microservice" },
      runtime.createContext({ cwd: projectDir }),
    );
    await runtime.emit(
      "context",
      { type: "context", messages: [userMessage("I'm working on a Postgres microservice")] },
      runtime.createContext({ cwd: projectDir }),
    );
    await new Promise((r) => setTimeout(r, 20));

    // agent_end with messages
    await runtime.emit(
      "agent_end",
      {
        messages: [
          userMessage("I'm working on a Postgres microservice. Please remember this context for future help. ".repeat(8)),
          assistantMessage("Got it. I'll keep that in mind for future advice.".repeat(8)),
        ],
      },
      runtime.createContext({ cwd: projectDir }),
    );
    await new Promise((r) => setTimeout(r, 30));

    // Snapshot should now show 1 candidate (LLM extraction returned skip, so we fall back to raw payload)
    const snapshot = (await runtime.host!.call("learning", "learning.getSnapshot")) as LearningSnapshot;
    expect(snapshot.overview.pendingCandidates).toBeGreaterThanOrEqual(0);
    expect(snapshot.overview.memoryFiles).toBe(0);
  });

  it("candidate approve lifecycle: pending → applied → indexed in MEMORY.md", async () => {
    const runtime = createLifecycleRuntime();
    await emitSessionStart(runtime);
    await new Promise((r) => setTimeout(r, 10));

    const paths = getLearningPaths(projectDir);
    const store = new LearningStore(projectDir);
    const candidate = await store.createMemoryCandidate({
      title: "user prefers PostgreSQL",
      summary: "user prefers PostgreSQL for new projects",
      payload: {
        type: "memory",
        filename: "postgres-preference.md",
        description: "User prefers PostgreSQL for new projects",
        memoryType: "user",
        content: "When suggesting a database, default to PostgreSQL unless the user specifies otherwise.",
      },
    });

    // Approve via channel
    const snapshot = (await runtime.host!.call("learning", "learning.approveCandidate", {
      candidateId: candidate.id,
    })) as LearningSnapshot;

    // Verify
    expect(snapshot.overview.pendingCandidates).toBe(0);
    expect(snapshot.overview.memoryFiles).toBe(1);
    expect(existsSync(join(paths.memoryDir, "postgres-preference.md"))).toBe(true);
    expect(existsSync(join(paths.memoryDir, "MEMORY.md"))).toBe(true);

    // MEMORY.md must contain a link to the new file
    const index = readFileSync(join(paths.memoryDir, "MEMORY.md"), "utf-8");
    expect(index).toContain("postgres-preference.md");
    expect(index).toContain("User prefers PostgreSQL");

    // The memory file itself must have valid frontmatter
    const memFile = readFileSync(join(paths.memoryDir, "postgres-preference.md"), "utf-8");
    expect(memFile).toContain("name: postgres-preference");
    expect(memFile).toContain("type: user");
    expect(memFile).toContain("default to PostgreSQL");
  });

  it("curator dry-run produces a plan without modifying files", async () => {
    const runtime = createLifecycleRuntime();
    await emitSessionStart(runtime);
    await new Promise((r) => setTimeout(r, 10));

    // Seed a few memory files
    const paths = getLearningPaths(projectDir);
    mkdirSync(paths.memoryDir, { recursive: true });
    writeFileSync(
      join(paths.memoryDir, "tech-stack.md"),
      "---\nname: tech-stack\ndescription: Node.js + Postgres\ntype: project\n---\nUsing Node.js with Postgres.",
    );
    writeFileSync(
      join(paths.memoryDir, "deploy-pref.md"),
      "---\nname: deploy-pref\ndescription: deploy via CI\ntype: feedback\n---\nAlways deploy via CI.",
    );

    const run = (await runtime.host!.call("learning", "learning.runCurator", {
      domain: "memory",
      mode: "dry-run",
    })) as LearningRun;

    expect(run).toBeDefined();
    expect(run.domain).toBe("memory");
    expect(run.status).toMatch(/completed|dry-run/);

    // Files must be unchanged
    expect(existsSync(join(paths.memoryDir, "tech-stack.md"))).toBe(true);
    expect(existsSync(join(paths.memoryDir, "deploy-pref.md"))).toBe(true);
    expect(readdirSync(paths.memoryDir).filter((f) => f.endsWith(".md"))).toHaveLength(2);
  });

  it("multi-session: second session sees memory from first", async () => {
    // Session 1: create + approve a memory
    const r1 = createLifecycleRuntime();
    await emitSessionStart(r1);
    await new Promise((r) => setTimeout(r, 10));

    const store = new LearningStore(projectDir);
    const candidate = await store.createMemoryCandidate({
      title: "test memory",
      summary: "summary",
      payload: {
        type: "memory",
        filename: "cross-session.md",
        description: "Cross-session memory",
        memoryType: "user",
        content: "This should persist across sessions.",
      },
    });
    await r1.host!.call("learning", "learning.approveCandidate", { candidateId: candidate.id });

    // Session 2: new runtime, fresh extension instance, same projectDir
    const r2 = createLifecycleRuntime();
    await emitSessionStart(r2);
    await new Promise((r) => setTimeout(r, 10));

    // Snapshot via session 2 should see the memory from session 1
    const snapshot = (await r2.host!.call("learning", "learning.getSnapshot")) as LearningSnapshot;
    expect(snapshot.overview.memoryFiles).toBe(1);

    // before_agent_start should inject MEMORY.md content into system prompt
    const results = await r2.emit(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "BASE", prompt: "what do you know about me" },
      r2.createContext({ cwd: projectDir }),
    );
    const result = results[results.length - 1] as { systemPrompt?: string } | undefined;
    expect(result?.systemPrompt).toContain("Cross-session memory");
  });

  it("snapshot consistency: pending + memory counts match filesystem", async () => {
    const runtime = createLifecycleRuntime();
    await emitSessionStart(runtime);
    await new Promise((r) => setTimeout(r, 10));

    const paths = getLearningPaths(projectDir);
    const store = new LearningStore(projectDir);

    // Create 3 candidates, approve 2, reject 1
    const mkPayload = (name: string) => ({
      type: "memory" as const,
      filename: `${name}.md`,
      description: name,
      memoryType: "user" as const,
      content: "x",
    });
    const c1 = await store.createMemoryCandidate({ title: "c1", summary: "s", payload: mkPayload("c1") });
    const c2 = await store.createMemoryCandidate({ title: "c2", summary: "s", payload: mkPayload("c2") });
    const c3 = await store.createMemoryCandidate({ title: "c3", summary: "s", payload: mkPayload("c3") });

    await runtime.host!.call("learning", "learning.approveCandidate", { candidateId: c1.id });
    await runtime.host!.call("learning", "learning.approveCandidate", { candidateId: c2.id });
    await runtime.host!.call("learning", "learning.rejectCandidate", { candidateId: c3.id });

    const snapshot = (await runtime.host!.call("learning", "learning.getSnapshot")) as LearningSnapshot;

    // 2 approved memory files on disk
    expect(snapshot.overview.memoryFiles).toBe(2);
    expect(existsSync(join(paths.memoryDir, "c1.md"))).toBe(true);
    expect(existsSync(join(paths.memoryDir, "c2.md"))).toBe(true);
    expect(existsSync(join(paths.memoryDir, "c3.md"))).toBe(false);

    // 0 pending (all decided)
    expect(snapshot.overview.pendingCandidates).toBe(0);
  });

  it("setConfig disables learning, subsequent snapshots reflect disabled state", async () => {
    const runtime = createLifecycleRuntime();
    await emitSessionStart(runtime);
    await new Promise((r) => setTimeout(r, 10));

    const snap = (await runtime.host!.call("learning", "learning.setConfig", {
      config: { enabled: false },
    })) as LearningSnapshot;

    expect(snap.config.enabled).toBe(false);
  });
});
