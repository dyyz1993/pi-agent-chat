/**
 * @vitest-environment node
 *
 * goal-vendor 审计崩溃恢复 + provider-error turn 自动续跑
 * （fork test/suite/goal-vendor-audit-resume.test.ts 全量迁移）。
 *
 * finishAudit 在跑检查与隔离审计前先把 status 落盘为 "auditing"；进程死在
 * 中途（crash/kill/restart）时 in-flight 审计链丢失，session_start 必须重新
 * 进入 finishAudit，否则 goal 永远卡在 "auditing"、所有 run 阶段工具都以
 * "No running goal" 拒绝。
 *
 * fork 的"新 ExtensionRunner 实例"在这里是"同一磁盘 + 重新执行扩展工厂"
 * （agent.reload / 新 CLI 进程的进程内等价物）：两个 harness 共享同一
 * projectDir（含同一 PI_CODING_AGENT_DIR），第一个 cleanup 只还 env、不删盘。
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sha256 } from "../../../../extensions/goal-vendor/state.ts";
import { createGoalHarness, type GoalHarness } from "./goal-harness";

let harness: GoalHarness | undefined;
let sharedProjectDir: string | undefined;

beforeEach(() => {
  // realpath 避免 macOS /tmp → /private/tmp 拼写在 workspace 路径检查里不一致
  // （fork 同款处理）。
  sharedProjectDir = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-goal-resume-")));
  harness = createGoalHarness({ projectDir: sharedProjectDir, cleanupProjectDir: false });
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
  if (sharedProjectDir) {
    rmSync(sharedProjectDir, { recursive: true, force: true });
    sharedProjectDir = undefined;
  }
});

function rt() {
  return harness!.runtime;
}

function makeCtx(options: { noModel?: boolean } = {}) {
  return rt().createContext({
    cwd: sharedProjectDir!,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
    ...(options.noModel ? { model: undefined, modelRegistry: undefined } : {}),
  });
}

async function callGoal(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return (await rt().host!.call("goal", method, params)) as Record<string, unknown>;
}

function mirrorStatePath(): string {
  const id = sha256("test-session").slice(0, 24);
  return path.join(harness!.agentDir, "pi-goal", "sessions", id, "state.json");
}

async function driveToRunningGoal(agent: GoalHarness): Promise<void> {
  await agent.runtime.emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
  const started = (await agent.runtime.host!.call("goal", "startSetup", {
    objective: "create report.txt in the workspace",
  })) as Record<string, unknown>;
  expect(started.started).toBe(true);
  const submitted = (await agent.runtime.host!.call("goal", "submitContract", {
    outcome: "create report.txt in the workspace",
    criteria: ["report.txt exists in the workspace"],
    phases: [{ id: "P1", title: "create the report", criterionIds: ["AC1"] }],
    verificationChecks: [
      {
        id: "V1",
        kind: "file_exists",
        path: path.join(sharedProjectDir!, "report.txt"),
        label: "report exists",
      },
    ],
    authorities: [],
  })) as Record<string, unknown>;
  expect(submitted.submitted, `submitContract failed: ${JSON.stringify(submitted)}`).toBe(true);
  const approved = (await agent.runtime.host!.call("goal", "approveContract")) as Record<string, unknown>;
  expect(approved.approved).toBe(true);
}

describe("goal-vendor auditing crash resume（fork audit-resume 第一组迁移）", () => {
  it("re-enters the audit pipeline after a restart instead of staying stuck in auditing", async () => {
    await driveToRunningGoal(harness!);

    // 模拟进程死在 finishAudit 中途：落盘状态是 "auditing" 但已无在跑审计。
    const statePath = mirrorStatePath();
    expect(existsSync(statePath)).toBe(true);
    const crashed = JSON.parse(readFileSync(statePath, "utf8")) as { status: string; revision: number };
    expect(crashed.status).toBe("running");
    crashed.status = "auditing";
    crashed.revision += 1;
    writeFileSync(statePath, JSON.stringify(crashed));

    // 全新"进程"：新扩展实例、空内存 store、同一磁盘。
    harness!.cleanup();
    harness = createGoalHarness({ projectDir: sharedProjectDir, cleanupProjectDir: false });
    await rt().emit("session_start", { type: "session_start", reason: "startup" }, makeCtx({ noModel: true }));
    // finishAudit 是异步链（file_exists 对不存在的 report.txt 失败 →
    // verification-failure 恢复路径 → running），等它落完盘。
    for (let i = 0; i < 50; i += 1) {
      const status = await callGoal("getStatus");
      if (status.rawStatus !== "auditing") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const status = await callGoal("getStatus");
    expect(status.rawStatus).not.toBe("auditing");
    // 失败的 file_exists 检查走 verification-failure 恢复（status "running"），
    // 即 goal 的正常自治路径。
    expect(status.rawStatus).toBe("running");
  });

  it("does not lose a healthy running goal across restart", async () => {
    await driveToRunningGoal(harness!);

    harness!.cleanup();
    harness = createGoalHarness({ projectDir: sharedProjectDir, cleanupProjectDir: false });
    await rt().emit("session_start", { type: "session_start", reason: "startup" }, makeCtx({ noModel: true }));
    const status = await callGoal("getStatus");
    expect(status.rawStatus).toBe("running");
  });
});

describe("goal-vendor provider-error turn resume（fork audit-resume 第二组迁移）", () => {
  function errorTurn(): { type: "agent_end"; messages: unknown[] } {
    return {
      type: "agent_end",
      messages: [
        { role: "assistant", stopReason: "error", errorMessage: "HTTP 400: messages parameter is illegal" },
      ],
    };
  }

  async function driveToRunningGoalWithCapture(): Promise<void> {
    await driveToRunningGoal(harness!);
    rt().sendMessage.mockClear();
  }

  function continuations(): Array<Record<string, unknown>> {
    return rt().sendMessage.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((message) => message.customType === "pi-goal-continuation-v1");
  }

  it("auto-resumes a running goal when the turn ends with a provider error", async () => {
    await driveToRunningGoalWithCapture();
    await rt().emit("agent_end", errorTurn(), makeCtx({ noModel: true }));
    await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, makeCtx({ noModel: true }));
    expect(continuations()).toHaveLength(1);
    const status = await callGoal("getStatus");
    expect(status.rawStatus).toBe("running");
    expect(status.interrupt).toBeUndefined();
  });

  it("resets the consecutive-error counter after a clean turn", async () => {
    await driveToRunningGoalWithCapture();
    await rt().emit("agent_end", errorTurn(), makeCtx({ noModel: true }));
    await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, makeCtx({ noModel: true }));
    await rt().emit("agent_end", errorTurn(), makeCtx({ noModel: true }));
    await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, makeCtx({ noModel: true }));
    // clean turn 重置有界计数器
    await rt().emit(
      "agent_end",
      { type: "agent_end", messages: [{ role: "assistant", stopReason: "toolUse" }] },
      makeCtx({ noModel: true }),
    );
    await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, makeCtx({ noModel: true }));
    await rt().emit("agent_end", errorTurn(), makeCtx({ noModel: true }));
    await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, makeCtx({ noModel: true }));
    await rt().emit("agent_end", errorTurn(), makeCtx({ noModel: true }));
    await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, makeCtx({ noModel: true }));
    // 重置后只连续 2 次：仍在自动续跑、无 interrupt
    const status = await callGoal("getStatus");
    expect(status.rawStatus).toBe("running");
    expect(status.interrupt).toBeUndefined();
  });

  it("escalates to a BLOCKER interrupt after more than three consecutive error turns", async () => {
    await driveToRunningGoalWithCapture();
    for (let i = 0; i < 4; i += 1) {
      await rt().emit("agent_end", errorTurn(), makeCtx({ noModel: true }));
      await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, makeCtx({ noModel: true }));
    }
    // 3 次续跑 + 1 次封顶
    expect(continuations()).toHaveLength(3);
    const status = await callGoal("getStatus");
    expect(status.rawStatus).toBe("interrupted");
    expect((status.interrupt as { class?: string } | undefined)?.class).toBe("BLOCKER");
  });
});
