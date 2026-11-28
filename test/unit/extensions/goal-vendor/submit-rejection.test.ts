/**
 * @vitest-environment node
 *
 * pi_goal_submit_contract 拒绝原因（fork
 * test/suite/goal-vendor-submit-rejection.test.ts 全量迁移，纯单测）。
 *
 * 弱模型容忍：pi_goal_submit_contract 以干巴巴的
 * "No goal setup is awaiting a contract" 失败时模型无从知道下一步——生产中
 * （2026-09-14）它对一个已取消的 goal 连续重试了 12 次。拒绝原因必须对每个
 * 非 setting_up 状态给出真实处境与下一步动作。
 */
import { describe, expect, it } from "vitest";

import { setupRejectionReason } from "../../../../extensions/goal-vendor/index.ts";
import type { GoalState } from "../../../../extensions/goal-vendor/types.ts";

function stateWith(status: GoalState["status"]): GoalState {
  return { status, goalId: "goal-x", generation: 1 } as unknown as GoalState;
}

describe("pi_goal_submit_contract rejection reasons（fork submit-rejection 迁移）", () => {
  it("no goal: tells the model setup must be started, not retried", () => {
    const reason = setupRejectionReason(undefined);
    expect(reason.toLowerCase()).toContain("no goal exists");
    expect(reason).toContain("start goal setup");
    expect(reason).not.toContain("retry");
  });

  it("cancelled: names cancellation and restart, not resubmission", () => {
    const reason = setupRejectionReason(stateWith("cancelled"));
    expect(reason).toContain("cancelled");
    expect(reason).toContain("restart");
    expect(reason.toLowerCase()).toContain("do not resubmit");
  });

  it("awaiting_approval: points to waiting on the user decision", () => {
    const reason = setupRejectionReason(stateWith("awaiting_approval"));
    expect(reason).toContain("awaiting approval");
    expect(reason).toContain("pi_goal_status");
  });

  it("running: submit is setup-only", () => {
    const reason = setupRejectionReason(stateWith("running"));
    expect(reason).toContain("running");
    expect(reason).toContain("setup");
  });
});
