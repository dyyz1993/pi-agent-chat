/**
 * @vitest-environment node
 *
 * goal-vendor 加载测试（fork test/suite/goal-vendor-load.test.ts 全量迁移）：
 * 源码加载零错误、注册全部 9 个 pi_goal_* 工具、注册 /goal 命令、
 * session_start → session_shutdown 不抛。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createGoalHarness, type GoalHarness } from "./goal-harness";

const EXPECTED_TOOLS = [
  "pi_goal_submit_contract",
  "pi_goal_update_plan",
  "pi_goal_request_authority_amendment",
  "pi_goal_record_evidence",
  "pi_goal_apply_steering",
  "pi_goal_request_interrupt",
  "pi_goal_submit_completion_candidate",
  "pi_goal_run_check",
  "pi_goal_status",
] as const;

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

describe("goal-vendor load（fork goal-vendor-load.test.ts 迁移）", () => {
  it("loads from source without errors（工厂可执行、注册面非空）", () => {
    expect(harness!.runtime.tools.size).toBeGreaterThanOrEqual(EXPECTED_TOOLS.length);
    expect(harness!.runtime.commands.has("goal")).toBe(true);
  });

  it("registers all 9 pi_goal_* tools", async () => {
    // fork 用例在 session_start 后核对注册表；getAllTools 缺省与 fork harness 一致（[]）。
    vi.mocked(harness!.runtime.pi.getAllTools).mockReturnValue([]);
    await harness!.runtime.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
    const names = [...harness!.runtime.tools.keys()];
    for (const expected of EXPECTED_TOOLS) {
      expect(names, `missing tool: ${expected}`).toContain(expected);
    }
    expect(names.length).toBeGreaterThanOrEqual(EXPECTED_TOOLS.length);
  });

  it("registers the /goal command", () => {
    expect(harness!.runtime.commands.has("goal")).toBe(true);
    expect(harness!.runtime.commands.get("goal")?.description).toBe(
      "Start or inspect fire-and-forget goal mode",
    );
  });

  it("survives session_start then session_shutdown without throwing", async () => {
    const ctx = makeCtx();
    await harness!.runtime.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    await harness!.runtime.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
    // No throw == pass.
  });
});
