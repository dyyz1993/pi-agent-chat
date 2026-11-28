/**
 * @vitest-environment node
 *
 * goal authorities 自愈（弱模型漏掉 authorities 字段时的确定性推导；
 * fork test/suite/goal-vendor-authorities-selfheal.test.ts 全量迁移，纯单测）。
 *
 * 弱模型（如 glm-5.3-flash 起草超大契约时）调用 pi_goal_submit_contract 会整
 * 个漏掉 authorities 数组，即使契约本身的 phases[].commands 已带完整
 * executable/args/cwd/actionClasses。框架级 schema 校验在扩展自愈之前就拒绝
 * 调用、烧掉重试预算并锁死 setup。自愈契约（沿用 save_memory 先例）：
 * - authorities 缺失/为空 且 phases[].commands 存在
 *     → 从 commands + verificationChecks + workspaceRoots 推导 authorities
 * - 完全没有 commands 也没有 authorities
 *     → 保持 draft 合法、authorities 为空（后续校验阶段用可操作的报错拒绝）
 */
import { describe, expect, it } from "vitest";

import { validateDraftCommandAuthorities } from "../../../../extensions/goal-vendor/authority.ts";
import { normalizeDraft } from "../../../../extensions/goal-vendor/evaluator.ts";
import { normalizeWorkspaceRoots } from "../../../../extensions/goal-vendor/state.ts";

describe("goal authorities self-healing（fork authorities-selfheal 迁移）", () => {
  const workspace = "/tmp/goal-authorities-heal";

  function largeDraftBase(): Record<string, unknown> {
    return {
      outcome: "Deliver a browser-playable classic tank battle game",
      criteria: [
        "index.html exists and opens",
        "player tank moves with WASD and shoots",
        "brick walls destructible, steel walls immune",
      ],
      phases: [
        {
          id: "P1",
          title: "core engine",
          criterionIds: ["AC1", "AC2"],
          commands: [
            {
              executable: "ls",
              args: ["-la", workspace],
              cwd: workspace,
              actionClasses: ["workspace_read"],
            },
          ],
        },
        {
          id: "P2",
          title: "terrain and enemy AI",
          criterionIds: ["AC3"],
          dependsOn: ["P1"],
        },
      ],
      verificationChecks: [
        { id: "V1", kind: "file_exists", label: "main file", path: `${workspace}/index.html` },
        { id: "V2", kind: "file_contains", label: "title", path: `${workspace}/index.html`, pattern: "坦克大战" },
      ],
      workspaceRoots: [workspace],
      constraints: ["single-file implementation"],
      nonGoals: ["multiplayer"],
    };
  }

  it("derives authorities from phase commands when authorities are missing", () => {
    const draft = normalizeDraft(largeDraftBase(), "tank battle", workspace);
    draft.workspaceRoots = normalizeWorkspaceRoots(workspace, draft.workspaceRoots);

    // 自愈：每个（command × 所需 actionClass）一条 bash authority。
    // 声明的 workspace_read 与推导的 local_process 都要出现。
    expect(draft.authorities.length).toBeGreaterThanOrEqual(2);
    const lsByClass = new Map(
      draft.authorities
        .filter((authority) => authority.command?.executable === "ls")
        .map((authority) => [authority.actionClass, authority]),
    );
    expect(lsByClass.get("local_process")).toBeDefined();
    expect(lsByClass.get("workspace_read")).toBeDefined();
    const lsAuthority = lsByClass.get("local_process")!;
    expect(lsAuthority.toolName).toBe("bash");
    // 精确 command policy：完整字面 argv 成为 argsPrefix、trailingArgs "none"
    // ——推导的 authority 只覆盖这一条命令。
    expect(lsAuthority.command?.argsPrefix).toEqual(["-la", workspace]);
    expect(lsAuthority.command?.trailingArgs).toBe("none");
    expect(lsAuthority.maxUses).toBeGreaterThanOrEqual(1);

    // 推导出的 envelope 必须通过与提交相同的校验管线
    expect(validateDraftCommandAuthorities(draft, workspace, draft.workspaceRoots)).toEqual([]);
  });

  it("does not invent authorities when the contract has no phase commands", () => {
    const base = largeDraftBase();
    base.phases = [{ id: "P1", title: "core", criterionIds: ["AC1"] }];
    base.verificationChecks = [
      { id: "V1", kind: "file_exists", label: "main file", path: `${workspace}/index.html` },
    ];
    const draft = normalizeDraft(base, "tank battle", workspace);
    // file/git 检查由校验器内部执行：没有 phase commands → 不推导，
    // 与历史上的空 envelope 行为一致。
    expect(draft.authorities).toEqual([]);
  });

  it("targets every derived authority at an approved workspace root", () => {
    const draft = normalizeDraft(largeDraftBase(), "tank battle", workspace);
    draft.workspaceRoots = normalizeWorkspaceRoots(workspace, draft.workspaceRoots);
    for (const authority of draft.authorities) {
      expect(authority.targets.length).toBe(1);
      expect(authority.targets[0]!.path).toBe("cwd");
      expect(String(authority.targets[0]!.equals)).toContain(workspace);
    }
  });

  it("preserves explicitly provided authorities unchanged", () => {
    const base = largeDraftBase();
    base.authorities = [
      {
        id: "A_WRITE",
        label: "write game file",
        toolName: "write",
        actionClass: "workspace_write",
        targets: [{ path: `${workspace}/index.html`, equals: `${workspace}/index.html` }],
        maxUses: 50,
      },
    ];
    const draft = normalizeDraft(base, "tank battle", workspace);
    expect(draft.authorities.some((a) => a.id === "A_WRITE")).toBe(true);
    // 显式 envelope 直接胜出：完全跳过推导，不会在旁边追加推导的 ls authority。
    expect(draft.authorities.filter((a) => a.command?.executable === "ls").length).toBe(0);
    expect(draft.authorities.every((a) => !a.id.startsWith("A_DERIVED_"))).toBe(true);
  });

  it("tolerates authorities: [] same as missing (derivation still applies)", () => {
    const base = largeDraftBase();
    base.authorities = [];
    const draft = normalizeDraft(base, "tank battle", workspace);
    expect(draft.authorities.length).toBeGreaterThanOrEqual(1);
  });
});
