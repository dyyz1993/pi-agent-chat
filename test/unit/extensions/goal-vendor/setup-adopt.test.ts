/**
 * @vitest-environment node
 *
 * goal startSetup 跨进程 adopt（fork test/suite/goal-vendor-setup-adopt.test.ts
 * 全量迁移）：另一个 CLI 进程持有 setup 锁且已落盘 setting_up 链时，并发的
 * goal.startSetup 绝不能创建第二条链——要么经绕缓存的 load 直接看到已有链
 * （started=false + 该 goalId），要么在落盘前的窄窗口里经锁拒绝
 * （2026-09-14 双链事故）。
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createGoalSetupState } from "../../../../extensions/goal-vendor/state.ts";
import { createGoalHarness, type GoalHarness } from "./goal-harness";

let harness: GoalHarness | undefined;

beforeEach(() => {
  harness = createGoalHarness();
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

function makeCtx() {
  return harness!.runtime.createContext({
    cwd: harness!.projectDir,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
  });
}

async function startSession(): Promise<void> {
  await harness!.runtime.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
}

function sessionHashDir(sessionId: string): string {
  const id = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  return path.join(harness!.agentDir, "pi-goal", "sessions", id);
}

describe("goal startSetup cross-process adoption（fork setup-adopt 迁移）", () => {
  it("adopts the on-disk setting_up chain when the lock is held by another process", async () => {
    await startSession();

    // 模拟另一个进程：已落盘 setting_up 链并仍持有新鮮 setup 锁。
    const sessionId = "test-session";
    const otherGoalId = "goal-other-process-1234";
    const hashDir = sessionHashDir(sessionId);
    mkdirSync(hashDir, { recursive: true });
    // 完整合法的 GoalState（normalizeState 拒绝裁剪变体）。
    const otherState = createGoalSetupState("other process objective", {
      cwd: harness!.projectDir,
      sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
    } as never);
    otherState.goalId = otherGoalId;
    writeFileSync(path.join(hashDir, "state.json"), JSON.stringify(otherState));
    writeFileSync(path.join(hashDir, "setup.lock"), "{}");

    const response = (await harness!.runtime.host!.call("goal", "startSetup", {
      objective: "duplicate concurrent setup attempt",
    })) as Record<string, unknown>;
    // active 状态绕过本进程缓存直接看到对方链：不建第二条 setup，
    // 返回已有 goalId 让调用方继续那条链。
    expect(response.started).toBe(false);
    expect(response.goalId).toBe(otherGoalId);
    expect(String(response.error)).toContain("already has an active goal");
  });

  it("still reports failure when the lock is held but no chain exists yet", async () => {
    await startSession();

    const hashDir = sessionHashDir("test-session");
    mkdirSync(hashDir, { recursive: true });
    writeFileSync(path.join(hashDir, "setup.lock"), "{}"); // 新鮮锁、无 state.json

    const response = (await harness!.runtime.host!.call("goal", "startSetup", {
      objective: "should not double-create",
    })) as Record<string, unknown>;
    expect(response.started).toBe(false);
    expect(typeof response.error).toBe("string");
  });
});
