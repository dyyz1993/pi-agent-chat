/**
 * @vitest-environment node
 *
 * goal store 双进程收敛（fork test/suite/goal-vendor-store-convergence.test.ts
 * 全量迁移，纯 state.ts 单测）：
 *  1. active 状态（setting_up / awaiting_approval / running...）绕过本进程
 *     load 缓存，任何进程都能看到对方的进展；
 *  2. terminal 状态保留缓存（perf 语义不变）；
 *  3. 跨进程 setup 锁防止并发 createGoalSetupState。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { acquireGoalSetupLock, createGoalSetupState, GoalStore } from "../../../../extensions/goal-vendor/state.ts";

describe("goal store dual-process convergence（fork store-convergence 迁移）", () => {
  let agentDir: string;
  const sessionId = "sess-convergence-test";
  const cwd = "/tmp/convergence-workspace";

  function makeCtx(branch: unknown[] = []) {
    return {
      cwd,
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => branch,
      },
    } as never;
  }

  // GoalStore.persist 也会经 pi.appendEntry 写分支 custom 条目；
  // 纯 stub 让 store 层测试与扩展 runner 解耦（fork 同款）。
  const pi = { appendEntry: () => {} } as never;

  beforeEach(() => {
    agentDir = mkdtempSync(path.join(tmpdir(), "pi-goal-store-conv-"));
  });

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("second process sees an active setup persisted by the first (bypasses cache)", () => {
    const storeA = new GoalStore(pi, agentDir);
    const storeB = new GoalStore(pi, agentDir);

    // 进程 B 先启动（并缓存空结果）——对应真实预热池时序：两个进程都先启动、
    // 之后才有人落盘。
    expect(storeB.load(makeCtx())).toBeUndefined();

    const stateA = createGoalSetupState("build the tank battle game", makeCtx());
    storeA.set(stateA);
    storeA.persist(makeCtx(), "setup_started", "process A started setup");

    // B 对 active session 的读取绝不能拿陈旧的 undefined 缓存。
    const seen = storeB.load(makeCtx());
    expect(seen).toBeDefined();
    expect(seen!.goalId).toBe(stateA.goalId);
    expect(seen!.status).toBe("setting_up");
  });

  it("keeps cache semantics for terminal states", () => {
    const storeA = new GoalStore(pi, agentDir);
    const storeB = new GoalStore(pi, agentDir);
    const ctx = makeCtx();

    const stateA = createGoalSetupState("done thing", ctx as never);
    stateA.status = "completed";
    storeA.set(stateA);
    storeA.persist(ctx, "goal_completed", "completed");

    const first = storeB.load(ctx);
    expect(first?.status).toBe("completed");

    // B 的 terminal 缓存命中后，A 又写了新 revision：B 仍用缓存
    // （terminal 链不在每次 load 时读盘）。
    storeA.persist(ctx, "observation", "late observation");
    const second = storeB.load(ctx);
    expect(second).toBe(first);
  });

  it("setup lock is exclusive per session and releasable", async () => {
    const first = acquireGoalSetupLock(agentDir, sessionId);
    expect(first.acquired).toBe(true);

    const second = acquireGoalSetupLock(agentDir, sessionId);
    expect(second.acquired).toBe(false);

    first.release?.();
    const third = acquireGoalSetupLock(agentDir, sessionId);
    expect(third.acquired).toBe(true);
    third.release?.();
  });

  it("setup lock tolerates stale locks from crashed processes", async () => {
    const lockDir = path.join(agentDir, "pi-goal", "sessions");
    mkdirSync(lockDir, { recursive: true });
    const stale = path.join(lockDir, "setup.lock");
    writeFileSync(stale, "{}");
    // age it beyond any plausible negotiation
    const old = new Date(Date.now() - 30 * 60_000);
    utimesSync(stale, old, old);

    const attempt = acquireGoalSetupLock(agentDir, sessionId);
    expect(attempt.acquired).toBe(true);
    attempt.release?.();
  });
});
