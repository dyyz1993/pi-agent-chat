/**
 * @vitest-environment node
 *
 * goal-vendor "goal" channel 单测（fork test/suite/goal-vendor-channel.test.ts
 * 的全量迁移；fork 的 ExtensionRunner + ChannelManager harness → _compat/testing
 * 工具包 + 内存桥）。
 *
 * 对账基线：fork-full 契约夹具（test/fixtures/pi-contract/fork-full.summary.json）
 * 里 goal channel 的空会话只读探测形状（getStatus / getPendingContract /
 * getTaskReport / getTriggerHistory / checkToolStatus）。
 *
 * 与 fork harness 的语义差异（行为保持一致）：
 *  - fork 的无 UI askUserQuestion（noOpUIContext → undefined）由"对 __ui 请求
 *    注入 {action:"cancelled"} 回答"等价模拟（compat 的 parseResponse 语义下
 *    非 responded 回答落定 undefined）；
 *  - fork harness 的 ctx 无模型 → 评估/审计隔离子会话立即抛 "requires an
 *    active model"；这里显式覆盖 ctx.model = undefined 保持同一路径（避免
 *    假模型真的去连 127.0.0.1:1）。
 */
import { realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionTestRuntime } from "../../../../extensions/_compat/testing";
import {
  createGoalHarness,
  makeToolInfo,
  type GoalHarness,
} from "./goal-harness";

let harness: GoalHarness | undefined;

beforeEach(() => {
  harness = createGoalHarness();
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

function rt(): ExtensionTestRuntime {
  return harness!.runtime;
}

/** fork mockToolSourceInfo 的上游等价物（见 goal-harness.makeToolInfo）。 */
function setMockTools(tools: Array<{ name: string; description: string }>): void {
  vi.mocked(rt().pi.getAllTools).mockReturnValue(tools.map((tool) => makeToolInfo(tool.name, tool.description)));
}

const READ_TOOL = { name: "read", description: "Read a file from the workspace." };
const BASH_TOOL = { name: "bash", description: "Run shell commands." };
const BASH_BACKGROUND_TOOL = {
  name: "bash",
  description: "Run shell commands and optionally manage background jobs.",
};

function projectRoot(): string {
  // 与 fork 相同：realpath 避免 macOS /tmp → /private/tmp 符号链接不匹配
  return realpathSync(harness!.projectDir);
}

function makeCtx() {
  // fork harness 的 extensionContextActions 等价物：idle、无排队、abort 可调。
  return rt().createContext({
    cwd: harness!.projectDir,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
  });
}

async function startSession(): Promise<void> {
  await rt().emit("session_start", { type: "session_start", reason: "startup" }, makeCtx());
}

/** fork 的 invokeChannelMethod → 内存桥宿主侧 call。 */
async function callGoal(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return (await rt().host!.call("goal", method, params)) as Record<string, unknown>;
}

/** 等待下一个 fork 形状 UI 请求（requestGoalApproval 的 askUserQuestion）。 */
async function waitForUiRequest(): Promise<{ id: string; method?: string }> {
  const frame = await rt().host!.waitForFrame(
    (candidate) =>
      candidate.t === "push" &&
      candidate.channel === "__ui" &&
      typeof candidate.data === "object" &&
      candidate.data !== null &&
      (candidate.data as { type?: string }).type === "extension_ui_request",
    5_000,
    "extension_ui_request",
  );
  return frame.data as { id: string; method?: string };
}

async function submitRunningContract(): Promise<Record<string, unknown>> {
  const root = projectRoot();
  writeFileSync(path.join(root, "README.md"), "# Tetris\n");
  writeFileSync(path.join(root, "QUICK_CREATE_DELIVERY.md"), "# Delivery\n");
  const submitted = await callGoal("submitContract", {
    outcome: "Create a dependency-free Tetris game",
    workspaceRoots: [root],
    criteria: ["Playable dependency-free Tetris page exists"],
    phases: [{ id: "P1", title: "Implement game", criterionIds: ["AC1"] }],
    verificationChecks: [
      { id: "VC1", kind: "file_exists", label: "README exists", path: path.join(root, "README.md") },
    ],
    authorities: [],
    constraints: ["Do not require dependency installation"],
    nonGoals: [],
  });
  expect(submitted).toMatchObject({ submitted: true });
  const approved = await callGoal("approveContract");
  expect(approved).toMatchObject({ approved: true });
  return callGoal("getStatus");
}

describe("goal-vendor channel（fork goal-vendor-channel.test.ts 迁移）", () => {
  it("registers a 'goal' channel", async () => {
    await startSession();
    const hello = await rt().host!.waitForFrame((frame) => frame.t === "hello");
    expect(hello.channels).toContain("goal");
  });

  it("getStatus returns idle status when no goal is active（fork 契约夹具形状）", async () => {
    await startSession();
    const response = await callGoal("getStatus");
    expect(response.state).toBe("idle");
    expect(response.enabled).toBe(true);
    expect(response.rawStatus).toBe("none");
  });

  it("disable sets enabled=false and state=disabled", async () => {
    await startSession();
    await callGoal("disable");
    const status = await callGoal("getStatus");
    expect(status.enabled).toBe(false);
    expect(status.state).toBe("disabled");
  });

  it("enable restores enabled=true", async () => {
    await startSession();
    await callGoal("disable");
    await callGoal("enable");
    const status = await callGoal("getStatus");
    expect(status.enabled).toBe(true);
  });

  it("getTaskReport returns empty tasks when no goal is active", async () => {
    await startSession();
    const response = await callGoal("getTaskReport");
    expect(response.tasks).toEqual([]);
  });

  it("getTriggerHistory returns empty triggers when no events logged", async () => {
    await startSession();
    const response = await callGoal("getTriggerHistory");
    expect(response.triggers).toEqual([]);
  });

  it("refineGoal returns a refined objective", async () => {
    await startSession();
    rt().llm.responses.push("refined objective");
    const response = await callGoal("refineGoal", { objective: "build a feature" });
    expect(response.success).toBe(true);
    expect(response.objective).toBe("refined objective");
  });

  it("refineGoal rejects empty objective", async () => {
    await startSession();
    const response = await callGoal("refineGoal", { objective: "" });
    expect(response.success).toBe(false);
    expect(response.error).toBeDefined();
  });

  it("approveContract fails when no goal is awaiting approval", async () => {
    await startSession();
    const response = await callGoal("approveContract");
    expect(response.approved).toBe(false);
  });

  it("rejectAuthorityAmendment fails when no amendment is pending", async () => {
    await startSession();
    const response = await callGoal("rejectAuthorityAmendment");
    expect(response.rejected).toBe(false);
    expect(response.error).toBeDefined();
  });

  it("submitContract records a validated channel contract for approval", async () => {
    await startSession();
    const root = projectRoot();
    writeFileSync(path.join(root, "README.md"), "# Tetris\n");
    writeFileSync(path.join(root, "QUICK_CREATE_DELIVERY.md"), "# Delivery\n");
    const response = await callGoal("submitContract", {
      outcome: "Create a dependency-free Tetris game",
      workspaceRoots: [root],
      criteria: [
        "Playable dependency-free Tetris page exists",
        "Validation packet records automated and manual checks",
      ],
      phases: [
        { id: "P1", title: "Implement game", criterionIds: ["AC1"] },
        { id: "P2", title: "Validate delivery", dependsOn: ["P1"], criterionIds: ["AC2"] },
      ],
      verificationChecks: [
        { id: "VC1", kind: "file_exists", label: "README exists", path: path.join(root, "README.md") },
        {
          id: "VC2",
          kind: "file_exists",
          label: "Quick-create delivery protocol exists",
          path: path.join(root, "QUICK_CREATE_DELIVERY.md"),
        },
      ],
      authorities: [],
      constraints: ["Do not require dependency installation"],
      nonGoals: ["Publishing or deployment"],
    });
    expect(response).toMatchObject({ submitted: true });
    expect(response.status).toBe("awaiting_approval");

    const status = await callGoal("getStatus");
    expect(status.rawStatus).toBe("awaiting_approval");

    const approval = await callGoal("approveContract");
    expect(approval.approved).toBe(true);

    const running = await callGoal("getStatus");
    expect(running.state).toBe("running");
  });

  it("keeps safe tools available during authority approval and resolves rejection through the channel", async () => {
    setMockTools([READ_TOOL, BASH_TOOL]);
    await startSession();
    const root = projectRoot();
    const readmePath = path.join(root, "README.md");
    writeFileSync(readmePath, "# Goal\n");
    await callGoal("submitContract", {
      outcome: "Inspect and validate the workspace",
      workspaceRoots: [root],
      criteria: ["README exists"],
      phases: [{ id: "P1", title: "Inspect workspace", criterionIds: ["AC1"] }],
      verificationChecks: [{ id: "VC1", kind: "file_exists", label: "README exists", path: readmePath }],
      authorities: [],
      constraints: [],
      nonGoals: [],
    });
    await callGoal("approveContract");
    const running = await callGoal("getStatus");

    // fork：无 UI 的 askUserQuestion → undefined → amendment 保持 pending。
    const execution = rt().callTool(
      "pi_goal_request_authority_amendment",
      {
        goalId: running.goalId,
        generation: running.generation,
        rationale: "Need the generated preview server for UI validation",
        authorities: [
          {
            id: "AUTH_NODE_PREVIEW",
            label: "Start exact preview server",
            actionClass: "local_process",
            toolName: "bash",
            targets: [
              { path: "command.executable", equals: "node" },
              { path: "cwd", equals: root },
            ],
            command: { executable: "node", argsPrefix: ["scripts/preview-server.mjs"], trailingArgs: "none" },
            maxUses: 1,
          },
        ],
      },
      makeCtx(),
    );
    const request = await waitForUiRequest();
    expect(request.method).toBe("askUserQuestion");
    rt().host!.respondUI(request.id, { action: "cancelled" });
    const result = (await execution) as { content?: Array<{ text?: string }> };
    expect(JSON.stringify(result.content)).toContain("remains pending");

    const toolCallResult = async (toolName: string, input: Record<string, unknown>): Promise<unknown> => {
      const results = await rt().emit(
        "tool_call",
        { type: "tool_call", toolCallId: `call-${toolName}-${Math.random()}`, toolName, input },
        makeCtx(),
      );
      return results[0];
    };
    expect(await toolCallResult("read", { path: readmePath })).toBeUndefined();
    expect(await toolCallResult("ask-user-question", { question: "Need clarification" })).toBeUndefined();
    const deniedDecision = await toolCallResult("bash", { command: "node scripts/preview-server.mjs" });
    expect((deniedDecision as { block?: boolean } | undefined)?.block).toBe(true);

    const rejection = await callGoal("rejectAuthorityAmendment", {
      reason: "Use the already generated file instead",
    });
    expect(rejection).toMatchObject({ rejected: true });
    const resumed = await callGoal("getStatus");
    expect(resumed.rawStatus).toBe("running");
    expect(resumed.interrupt).toBeUndefined();
  });

  it("keeps running after a synchronous tool result from a background-capable tool", async () => {
    setMockTools([BASH_BACKGROUND_TOOL]);
    await startSession();
    await submitRunningContract();

    await rt().emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "call-bash-sync",
        toolName: "bash",
        input: { command: "ls -la" },
        content: [{ type: "text", text: "total 0" }],
        details: { exitCode: 0 },
        isError: false,
      },
      makeCtx(),
    );

    const status = await callGoal("getStatus");
    expect(status.state).toBe("running");
    expect(status.rawStatus).toBe("running");
  });

  it("does not treat nested rule status metadata as background work", async () => {
    setMockTools([READ_TOOL]);
    await startSession();
    await submitRunningContract();
    const root = projectRoot();

    await rt().emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "call-read-rules",
        toolName: "read",
        input: { path: path.join(root, "README.md") },
        content: [{ type: "text", text: "# Tetris" }],
        details: {
          rulesMatched: [{ name: "documentation-standard", severity: "medium", status: "loaded" }],
        },
        isError: false,
      },
      makeCtx(),
    );

    const status = await callGoal("getStatus");
    expect(status.state).toBe("running");
    expect(status.rawStatus).toBe("running");
  });

  it("records evidence when toolCallIds contains a tool name alias", async () => {
    await startSession();
    const root = projectRoot();
    const readmePath = path.join(root, "README.md");
    writeFileSync(readmePath, "# Tetris\n");
    await callGoal("submitContract", {
      outcome: "Create a dependency-free Tetris game",
      workspaceRoots: [root],
      criteria: ["Playable dependency-free Tetris page exists"],
      phases: [{ id: "P1", title: "Implement game", criterionIds: ["AC1"] }],
      verificationChecks: [{ id: "VC1", kind: "file_exists", label: "README exists", path: readmePath }],
      authorities: [],
      constraints: [],
      nonGoals: [],
    });
    await callGoal("approveContract");

    await rt().emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "call-read-latest",
        toolName: "read",
        input: { path: readmePath },
        content: [{ type: "text", text: "# Tetris" }],
        details: {},
        isError: false,
      },
      makeCtx(),
    );

    const status = await callGoal("getStatus");
    await rt().callTool(
      "pi_goal_record_evidence",
      {
        goalId: status.goalId,
        generation: status.generation,
        summary: "README was read successfully",
        toolCallIds: ["read"],
        criterionIds: ["AC1"],
        nodeId: "P1",
      },
      makeCtx(),
    );

    const report = await callGoal("getTaskReport");
    expect(report.tasks).toEqual([expect.objectContaining({ id: "AC1", hasEvidence: true })]);
  });

  it("settles after a goal tool result clears its active tool marker", async () => {
    await startSession();
    const root = projectRoot();
    const readmePath = path.join(root, "README.md");
    writeFileSync(readmePath, "# Tetris\n");
    await callGoal("submitContract", {
      outcome: "Create a dependency-free Tetris game",
      workspaceRoots: [root],
      criteria: ["Playable dependency-free Tetris page exists"],
      phases: [{ id: "P1", title: "Implement game", criterionIds: ["AC1"] }],
      verificationChecks: [{ id: "VC1", kind: "file_exists", label: "README exists", path: readmePath }],
      authorities: [],
      constraints: [],
      nonGoals: [],
    });
    await callGoal("approveContract");

    const ctx = makeCtx();
    // fork harness 的 ctx 无模型：这里同样抹掉 model，评估器走
    // "requires an active model" 的快速失败路径（不连假 baseUrl）。
    await rt().emit(
      "tool_execution_start",
      { type: "tool_execution_start", toolCallId: "call-goal-status", toolName: "pi_goal_status", args: {} },
      { ...ctx, model: undefined },
    );
    await rt().emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "call-goal-status",
        toolName: "pi_goal_status",
        input: {},
        content: [{ type: "text", text: "status" }],
        details: {},
        isError: false,
      },
      { ...ctx, model: undefined },
    );
    await rt().emit("agent_end", { type: "agent_end", messages: [] }, { ...ctx, model: undefined });
    // 上游运行时序列：agent_end（带 messages）→ agent_settled（全部落定后发）。
    await rt().emit("agent_settled", { type: "agent_settled", aborted: false }, { ...ctx, model: undefined });

    const history = await callGoal("getTriggerHistory");
    const eventTypes = (history.triggers as Array<{ eventType: string }>).map((trigger) => trigger.eventType);
    expect(eventTypes).toContain("evaluation_started");
  });

  it("resumes a pending completion audit on session_start", async () => {
    await startSession();
    const root = projectRoot();
    const readmePath = path.join(root, "README.md");
    writeFileSync(readmePath, "# Tetris\n");
    await callGoal("submitContract", {
      outcome: "Create a dependency-free Tetris game",
      workspaceRoots: [root],
      criteria: ["Playable dependency-free Tetris page exists"],
      phases: [{ id: "P1", title: "Implement game", criterionIds: ["AC1"] }],
      verificationChecks: [{ id: "VC1", kind: "file_exists", label: "README exists", path: readmePath }],
      authorities: [],
      constraints: [],
      nonGoals: [],
    });
    await callGoal("approveContract");
    const ctx = makeCtx();
    await rt().emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "call-read-latest",
        toolName: "read",
        input: { path: readmePath },
        content: [{ type: "text", text: "# Tetris" }],
        details: {},
        isError: false,
      },
      ctx,
    );

    const status = await callGoal("getStatus");
    await rt().callTool(
      "pi_goal_record_evidence",
      {
        goalId: status.goalId,
        generation: status.generation,
        summary: "README proves the deliverable exists",
        toolCallIds: ["read"],
        criterionIds: ["AC1"],
        nodeId: "P1",
      },
      ctx,
    );
    await rt().callTool(
      "pi_goal_submit_completion_candidate",
      { goalId: status.goalId, generation: status.generation, summary: "Ready for final audit" },
      ctx,
    );

    await rt().emit("session_start", { type: "session_start", reason: "startup" }, { ...ctx, model: undefined });
    // finishAudit 经 setTimeout(0) 异步跑完（file_exists 通过 → 隔离审计在
    // 无模型 ctx 上快速失败 → audit_error）。
    await new Promise((resolve) => setTimeout(resolve, 250));

    const history = await callGoal("getTriggerHistory");
    const eventTypes = (history.triggers as Array<{ eventType: string }>).map((trigger) => trigger.eventType);
    expect(eventTypes).toContain("audit_started");
    expect(eventTypes).toContain("audit_error");
  });

  it("clearGoal returns cleared=false when no goal exists", async () => {
    await startSession();
    const response = await callGoal("clearGoal");
    expect(response.cleared).toBe(false);
  });

  it("forceContinue returns triggered=false when no active goal", async () => {
    await startSession();
    const response = await callGoal("forceContinue");
    expect(response.triggered).toBe(false);
  });

  it("rewrites an executable-name toolName with a typed command policy into a bash authority", async () => {
    setMockTools([READ_TOOL, BASH_TOOL]);
    await startSession();
    const root = projectRoot();
    await callGoal("startSetup", { objective: "verify report.txt with node --check" });
    const submitted = await callGoal("submitContract", {
      outcome: "verify report.txt with node --check",
      criteria: ["report.txt exists in the workspace and is valid"],
      phases: [{ id: "P1", title: "verify the report", criterionIds: ["AC1"] }],
      verificationChecks: [{ id: "V1", kind: "command_exit", label: "node check", command: "node --check report.txt" }],
      authorities: [
        {
          id: "A_NODE_CHECK",
          label: "node check",
          toolName: "node",
          actionClass: "local_process",
          targets: [{ path: root, equals: root }],
          command: { executable: "node", argsPrefix: ["--check"], trailingArgs: "single_value" },
          maxUses: 10,
        },
      ],
    });
    expect(submitted.submitted).toBe(true);
    const pending = await callGoal("getPendingContract");
    expect((pending.authorities as Array<{ toolName: string }>)[0]?.toolName).toBe("bash");
  });

  it("rejects a contract that restates an earlier goal's outcome instead of the active objective", async () => {
    setMockTools([READ_TOOL, BASH_TOOL]);
    await startSession();
    const root = projectRoot();
    await callGoal("startSetup", {
      objective:
        "写一个 hello world 网页：goalweb/index.html 显示 Hello Goal Web，配套 script.js 内容含 console.log，用 node --check goalweb/script.js 验证语法通过。",
    });
    const hijacked = await callGoal("submitContract", {
      outcome:
        "在 /tmp/replay-test/voxelcraft/ 交付一个零依赖、离线可玩的类 Minecraft 体素沙盒网页游戏：原生 WebGL 渲染程序化噪声地形，第一人称控制，程序化纹理",
      criteria: ["voxelcraft project structure is complete", "all modules pass node --check"],
      phases: [{ id: "P1", title: "build the voxel engine", criterionIds: ["AC1", "AC2"] }],
      verificationChecks: [
        {
          id: "V1",
          kind: "file_exists",
          path: path.join(projectRoot(), "voxelcraft/index.html"),
          label: "game page exists",
        },
      ],
      authorities: [
        {
          id: "A_WRITE",
          label: "write sources",
          toolName: "bash",
          actionClass: "workspace_write",
          targets: [{ path: "cwd", equals: root }],
          command: { executable: "node", argsPrefix: ["--check"], trailingArgs: "workspace_paths" },
          maxUses: 10,
        },
      ],
    });
    expect(hijacked.submitted).toBe(false);
    expect(String(hijacked.error)).toContain("does not restate the active objective");
    const status = await callGoal("getStatus");
    expect(status.rawStatus).toBe("setting_up");
  });

  it("accepts a faithful restatement of the active objective", async () => {
    setMockTools([READ_TOOL, BASH_TOOL]);
    await startSession();
    const root = projectRoot();
    await callGoal("startSetup", {
      objective:
        "写一个 hello world 网页：goalweb/index.html 显示 Hello Goal Web，配套 script.js 内容含 console.log，用 node --check goalweb/script.js 验证语法通过。",
    });
    const submitted = await callGoal("submitContract", {
      outcome:
        "创建 goalweb/index.html 页面，页面显示 Hello Goal Web，并包含 script.js（内容含 console.log），用 node --check goalweb/script.js 校验语法通过",
      criteria: ["goalweb/index.html 显示 Hello Goal Web", "node --check goalweb/script.js 通过"],
      phases: [{ id: "P1", title: "create the page and script", criterionIds: ["AC1", "AC2"] }],
      verificationChecks: [
        {
          id: "V1",
          kind: "file_contains",
          path: path.join(root, "goalweb/index.html"),
          pattern: "Hello Goal Web",
          label: "page greets",
        },
      ],
      authorities: [],
    });
    expect(submitted.submitted).toBe(true);
  });
});

describe("goal-vendor checkToolStatus（app 硬依赖：带 channelName/method 的带外探测）", () => {
  it("forwards to the target channel and reports reachable=true", async () => {
    await startSession();
    const pending = callGoal("checkToolStatus", {
      toolName: "goal",
      channelName: "goal",
      method: "getStatus",
    });
    // checkToolStatus 经 rawChannel.call 自调用 goal.getStatus：桥上是 push 帧
    // （data.__call = "goal.getStatus"）。内存桥的宿主侧需要按 ServerChannel 的
    // 方法名（剥掉 channel 前缀）回灌一条 call 帧（真实 app 侧由 bridge
    // handler 承担这个路由）。
    const echo = await rt().host!.waitForFrame(
      (candidate) =>
        candidate.t === "push" &&
        candidate.channel === "goal" &&
        typeof candidate.data === "object" &&
        candidate.data !== null &&
        (candidate.data as { __call?: string }).__call === "goal.getStatus",
      5_000,
      "extension self-call",
    );
    const echoData = echo.data as { __call: string; invokeId: string };
    rt().host!.inbound.write(
      `${JSON.stringify({
        t: "call",
        id: "echo",
        channel: "goal",
        data: { __call: "getStatus", invokeId: echoData.invokeId },
      })}\n`,
    );
    const response = (await pending) as Record<string, unknown>;
    expect(response.reachable).toBe(true);
    expect(typeof response.status).toBe("string");
  });

  it("rejects missing channelName/toolName（fork 契约夹具同文案）", async () => {
    await startSession();
    const response = await callGoal("checkToolStatus", {});
    expect(response.reachable).toBe(false);
    expect(response.error).toBe("channelName or toolName is required");
  });
});
