/**
 * @vitest-environment node
 *
 * goal authority targets 绝对路径归一化（fork
 * test/suite/goal-vendor-authority-targets.test.ts 全量迁移，纯函数单测）。
 *
 * 模型经常把 bash authority 的 targets 写成绝对路径形式
 * （{path: "/workspace", equals: "/workspace"}）而不是规范的
 * {path: "cwd", equals: "<workspace root>"}。normalizeAuthority 必须改写
 * 绝对路径形式（含符号链接拼写），让 command-authority 校验接受而不是让
 * 每次契约提交都失败。
 */
import { describe, expect, it } from "vitest";

import {
  validateCommandAuthorityDefinition,
  validateDraftCommandAuthorities,
} from "../../../../extensions/goal-vendor/authority.ts";
import { normalizeDraft } from "../../../../extensions/goal-vendor/evaluator.ts";
import {
  createGoalState,
  normalizeDraftAuthorityTargets,
  normalizeWorkspaceRoots,
} from "../../../../extensions/goal-vendor/state.ts";

describe("goal authority target normalization（fork authority-targets 迁移）", () => {
  it("rewrites absolute-path targets equal to the workspace root as cwd targets", () => {
    const draft = {
      outcome: "build a hello page",
      criteria: ["index.html exists"],
      phases: [{ id: "P1", title: "build", criterionIds: ["AC1"] }],
      verificationChecks: [{ id: "V1", kind: "bash" as const, label: "check", command: "node check.mjs" }],
      authorities: [
        {
          id: "A_NODE_CHECK",
          label: "node check",
          toolName: "bash",
          actionClass: "local_process",
          targets: [{ equals: "/tmp/goal-targets-test", path: "/tmp/goal-targets-test" }],
          command: { executable: "node", argsPrefix: ["check.mjs"], trailingArgs: "none" },
          maxUses: 10,
        },
      ],
      workspaceRoots: [],
      constraints: [],
      nonGoals: [],
    };
    const ctx = {
      cwd: "/tmp/goal-targets-test",
      sessionManager: { getSessionId: () => "sess-targets-test" },
    };
    const state = createGoalState(draft as never, ctx as never, "test");
    expect(state.authorities[0]!.targets).toEqual([{ path: "cwd", equals: state.workspaceRoots[0] }]);
    const errors = state.authorities.flatMap((a) =>
      validateCommandAuthorityDefinition(a, state.cwd, state.workspaceRoots),
    );
    expect(errors).toEqual([]);
  });

  it("validator still rejects the raw absolute-path form before normalization", () => {
    const draft = normalizeDraft(
      {
        outcome: "build a hello page",
        criteria: ["index.html exists"],
        phases: [{ id: "P1", title: "build", criterionIds: ["AC1"] }],
        verificationChecks: [{ id: "V1", kind: "command_exit", label: "check", command: "node check.mjs" }],
        authorities: [
          {
            id: "A_NODE_CHECK",
            label: "node check",
            toolName: "bash",
            actionClass: "local_process",
            targets: [{ equals: "/tmp/goal-targets-test", path: "/tmp/goal-targets-test" }],
            command: { executable: "node", argsPrefix: ["check.mjs"], trailingArgs: "none" },
            maxUses: 10,
          },
        ],
      },
      "test",
      "/tmp/goal-targets-test",
    );
    draft.workspaceRoots = normalizeWorkspaceRoots("/tmp/goal-targets-test", draft.workspaceRoots);
    expect(
      validateDraftCommandAuthorities(draft, "/tmp/goal-targets-test", draft.workspaceRoots).length,
    ).toBeGreaterThan(0);
  });

  it("passes validateDraftCommandAuthorities after pre-validation normalization (real submit order)", () => {
    // 与 pi_goal_submit_contract 工具处理器的确切顺序一致：
    // normalizeDraft → normalizeWorkspaceRoots → normalizeAuthorityToolNames →
    // normalizeDraftAuthorityTargets → validateDraftCommandAuthorities，中间不插
    // createGoalState。只在 createGoalState 里归一化（最初的修复位置）会让
    // 校验器先拒绝原始形式。
    const draft = normalizeDraft(
      {
        outcome: "build a hello page",
        criteria: ["index.html exists"],
        phases: [{ id: "P1", title: "build", criterionIds: ["AC1"] }],
        verificationChecks: [{ id: "V1", kind: "command_exit", label: "check", command: "node check.mjs" }],
        authorities: [
          {
            id: "A_NODE_CHECK",
            label: "node check",
            toolName: "bash",
            actionClass: "local_process",
            targets: [{ equals: "/tmp/goal-targets-test", path: "/tmp/goal-targets-test" }],
            command: { executable: "node", argsPrefix: ["check.mjs"], trailingArgs: "none" },
            maxUses: 10,
          },
        ],
      },
      "test",
      "/tmp/goal-targets-test",
    );
    draft.workspaceRoots = normalizeWorkspaceRoots("/tmp/goal-targets-test", draft.workspaceRoots);
    normalizeDraftAuthorityTargets(draft);
    expect(validateDraftCommandAuthorities(draft, "/tmp/goal-targets-test", draft.workspaceRoots)).toEqual([]);
  });
});
