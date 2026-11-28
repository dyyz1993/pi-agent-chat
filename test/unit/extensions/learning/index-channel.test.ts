/**
 * @vitest-environment node
 *
 * learning 扩展 channel 处理器迁移测试（fork
 * `extensions/learning/__tests__/index-channel.test.ts` 的等价迁移）。
 *
 * fork 的 fake-pi/fake-channel 手写桩换成 `_compat/testing` 工具包：内存桥 +
 * `runtime.host.call("learning", method, params)`（fork channel.call 语义）。
 * store / 全局目录经 PI_CODING_AGENT_DIR + HOME 隔离（helpers.ts）。
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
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

let tempDir: string;
let projectDir: string;
let isolation: IsolationHandle;
let runtime: ExtensionTestRuntime | undefined;

let channelCounter = 0;

function createChannelRuntime(): ExtensionTestRuntime {
  channelCounter += 1;
  const sessionId = `session-channel-${channelCounter}`;
  const instance = createExtensionTestRuntime({ cwd: projectDir });
  const originalCreateContext = instance.createContext.bind(instance);
  instance.createContext = ((overrides: Record<string, unknown> = {}) =>
    originalCreateContext({
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionDir: () => join(tempDir, `session-data-${channelCounter}`),
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
      ...overrides,
    })) as typeof instance.createContext;
  learningExtension(instance.pi);
  return instance;
}

beforeEach(() => {
  isolation = installIsolation("channel");
  tempDir = mkdtempSync(join(tmpdir(), "learning-channel-"));
  projectDir = join(tempDir, "project");
  mkdirSync(projectDir, { recursive: true });
  runtime = createChannelRuntime();
});

afterEach(async () => {
  runtime?.cleanup();
  runtime = undefined;
  await rm(tempDir, { recursive: true, force: true });
  isolation.restore();
});

describe("learning extension channel handlers（_compat/testing 内存桥）", () => {
  it("learning.getSnapshot returns a valid snapshot", async () => {
    await runtime!.emit("session_start", {}, runtime!.createContext({ cwd: projectDir }));
    const snapshot = (await runtime!.host!.call("learning", "learning.getSnapshot")) as LearningSnapshot;
    expect(snapshot.version).toBe(1);
    // resolveProjectIdentity uses realpath; compare via realpath to handle /var → /private/var on macOS
    expect(realpathSync(snapshot.projectRoot)).toBe(realpathSync(projectDir));
    expect(snapshot.overview.memoryFiles).toBe(0);
    expect(snapshot.overview.pendingCandidates).toBe(0);
  });

  it("learning.setConfig updates and returns snapshot", async () => {
    await runtime!.emit("session_start", {}, runtime!.createContext({ cwd: projectDir }));
    const snapshot = (await runtime!.host!.call("learning", "learning.setConfig", {
      config: { enabled: false },
    })) as LearningSnapshot;
    expect(snapshot.config.enabled).toBe(false);
  });

  it("approveCandidate flow: pending → applied memory file", async () => {
    await runtime!.emit("session_start", {}, runtime!.createContext({ cwd: projectDir }));
    const paths = getLearningPaths(projectDir);
    const store = new LearningStore(projectDir);
    const candidate = await store.createMemoryCandidate({
      title: "test memory",
      summary: "summary",
      payload: {
        type: "memory",
        filename: "test.md",
        description: "desc",
        memoryType: "user",
        content: "test content",
      },
    });

    let snapshot = (await runtime!.host!.call("learning", "learning.getSnapshot")) as LearningSnapshot;
    expect(snapshot.overview.pendingCandidates).toBe(1);

    snapshot = (await runtime!.host!.call("learning", "learning.approveCandidate", {
      candidateId: candidate.id,
    })) as LearningSnapshot;
    expect(snapshot.overview.pendingCandidates).toBe(0);
    expect(snapshot.overview.memoryFiles).toBe(1);
    expect(existsSync(join(paths.memoryDir, "test.md"))).toBe(true);
  });

  it("rejectCandidate: pending → 0, no memory file created", async () => {
    await runtime!.emit("session_start", {}, runtime!.createContext({ cwd: projectDir }));
    const paths = getLearningPaths(projectDir);
    const store = new LearningStore(projectDir);
    const candidate = await store.createMemoryCandidate({
      title: "rejected",
      summary: "x",
      payload: {
        type: "memory",
        filename: "rejected.md",
        description: "r",
        memoryType: "user",
        content: "x",
      },
    });

    const snapshot = (await runtime!.host!.call("learning", "learning.rejectCandidate", {
      candidateId: candidate.id,
    })) as LearningSnapshot;
    expect(snapshot.overview.pendingCandidates).toBe(0);
    expect(snapshot.overview.memoryFiles).toBe(0);
    expect(existsSync(join(paths.memoryDir, "rejected.md"))).toBe(false);
  });

  it("runCurator with domain=memory returns a LearningRun", async () => {
    await runtime!.emit("session_start", {}, runtime!.createContext({ cwd: projectDir }));
    const run = (await runtime!.host!.call("learning", "learning.runCurator", {
      domain: "memory",
      mode: "dry-run",
    })) as LearningRun;
    expect(run).toBeDefined();
    expect(run.domain).toBe("memory");
    expect(run.type).toMatch(/curator/);
    expect(run.id).toBeTruthy();
  });

  it("listCandidates returns the pending candidates", async () => {
    await runtime!.emit("session_start", {}, runtime!.createContext({ cwd: projectDir }));
    const store = new LearningStore(projectDir);
    await store.createMemoryCandidate({
      title: "c1",
      summary: "s",
      payload: {
        type: "memory",
        filename: "c1.md",
        description: "d",
        memoryType: "user",
        content: "c",
      },
    });

    const result = (await runtime!.host!.call("learning", "learning.listCandidates")) as {
      candidates: unknown[];
    };
    expect(result.candidates).toHaveLength(1);
  });
});
