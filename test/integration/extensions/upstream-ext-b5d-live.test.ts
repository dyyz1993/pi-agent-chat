/**
 * @vitest-environment node
 *
 * goal-vendor 扩展 × 真实上游 CLI 的集成测试（ext-b5d）：
 *  - spawn 上游 CLI（-ne -e extensions/goal-vendor/index.ts）+ fd3 桥
 *    + 本地假模型 + 隔离 PI_CODING_AGENT_DIR；
 *  - getChannelCapabilities 里 goal channel available；
 *  - 建立"最小 goal"（channel startSetup + 等待 setup turn 收尾）后，app 会调
 *    的每个只读方法（getStatus / getPendingContract / getTaskReport /
 *    getTriggerHistory / checkToolStatus）形状与 fork 录制一致
 *    （logs/pi-contract/*.goal-shapes.json，probe-goal-channel.mjs 录制）；
 *  - 一条真实 turn（假模型）→ state.json / appendEntry（pi-goal-state-v1）落盘
 *    条目形状（schemaVersion/goalId/status 关键字段 + 布尔化字段）；
 *  - 隔离评估子会话：goal 的 IsolatedModelRunner 以 noExtensions 等隔离选项
 *    起进程内子会话——用"评估器在假模型上跑通一次评估决策"证明子会话可用，
 *    并用扩展加载探针证明没有第二个 fd3 读流（隔离子会话若加载 _compat 会出现
 *    第二个 fd3 桥副本 → 桥 hello 重发/错乱）；
 *  - 结束按 PID 清理、SIGKILL 兜底、断言无残留子进程。
 *
 * 上游包或扩展不可达时整文件跳过。完全离线（假模型走本地 127.0.0.1），不消耗
 * token；全程使用临时目录，不读写真实的 ~/.pi/agent 与 ~/.claude。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../src/shared/agent/upstream-backend/upstream-rpc-client";
import { isolatedCliEnv } from "../../helpers/extensions/isolated-runtime-env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const GOAL_ENTRY = path.join(repoRoot, "extensions/goal-vendor/index.ts");
const FORK_SHAPE_LOG = path.join(repoRoot, "logs/pi-contract/goal-fork.goal-shapes.json");
const UPSTREAM_AVAILABLE = existsSync(UPSTREAM_CLI) && existsSync(GOAL_ENTRY);
/** fork 录制存在时做逐形状对账（缺文件不失败——录制由 probe-goal-channel.mjs 生成）。 */
const FORK_SHAPES: Record<string, { dataShape?: string; raw?: Record<string, unknown> }> = (() => {
  try {
    const parsed = JSON.parse(readFileSync(FORK_SHAPE_LOG, "utf8")) as {
      probes?: Array<{ method: string; params: Record<string, unknown>; dataShape?: string; raw?: Record<string, unknown> }>;
    };
    const byKey: Record<string, { dataShape?: string; raw?: Record<string, unknown> }> = {};
    for (const probe of parsed.probes ?? []) {
      byKey[`${probe.method}:${JSON.stringify(probe.params)}`] = { dataShape: probe.dataShape, raw: probe.raw };
    }
    return byKey;
  } catch {
    return {};
  }
})();

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-goal-live-${label}-`));
  workDirs.push(dir);
  return dir;
}

function makeAgentDir(root: string, mockBaseUrl: string): string {
  const agentDir = path.join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: mockBaseUrl,
          apiKey: "mock-key",
          api: "openai-completions",
          models: [
            {
              id: "mock-1",
              name: "Mock Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        },
      },
    }),
  );
  return agentDir;
}

function makeSessionFile(root: string, projectPath: string): string {
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, "session-goal.jsonl");
  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: `goal-live-${Date.now()}`,
      timestamp: new Date().toISOString(),
      cwd: projectPath,
    })}\n`,
  );
  return sessionPath;
}

function trackClient(client: UpstreamRpcClient): void {
  const pid = client.getProcessSnapshot().pid;
  if (pid) spawnedPids.push(pid);
}

async function stopClientHard(client: UpstreamRpcClient): Promise<void> {
  await client.stop().catch(() => {});
  const pid = client.getProcessSnapshot().pid;
  if (pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

// ── 本地假模型：记录每轮请求里最后一条 user 文本；固定短文本回答 ──

interface LocalMockModelServer {
  baseUrl: string;
  userTexts: string[];
  close: () => Promise<void>;
}

function startLocalMockModelServer(): Promise<LocalMockModelServer> {
  let counter = 0;
  const userTexts: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === "GET" && /\/models$/.test(req.url ?? "")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url ?? "")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `no route for ${req.method} ${req.url}` } }));
      return;
    }
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      let lastUserText = "";
      try {
        const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
          messages?: Array<{ role: string; content: unknown }>;
        };
        const messages = Array.isArray(body.messages) ? body.messages : [];
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = messages[i];
          if (!message || message.role !== "user") continue;
          const content = message.content;
          lastUserText =
            typeof content === "string"
              ? content
              : Array.isArray(content)
                ? content
                    .map((block) =>
                      block && typeof block === "object" && (block as { text?: string }).text
                        ? String((block as { text?: string }).text)
                        : "",
                    )
                    .join("")
                : "";
          break;
        }
      } catch {
        lastUserText = "";
      }
      userTexts.push(lastUserText);
      (globalThis as { __goalLiveMockTexts?: string[] }).__goalLiveMockTexts = userTexts;
      const id = `chatcmpl-goal-${++counter}`;
      const created = Math.floor(Date.now() / 1000);
      const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: "mock-1",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(chunk({ role: "assistant", content: "" }));
      res.write(chunk({ content: "Goal live mock acknowledges the goal setup." }));
      res.write(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("mock model server: no port"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        userTexts,
        close: async () => {
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        },
      });
    });
  });
}

// ── 桥 call 辅助（fork channel.call 语义走 app 桥）──────────────────

function goalBridge(
  client: UpstreamRpcClient,
): (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>> {
  const channel = client.channel("goal");
  return async (method, params = {}, timeoutMs = 20_000) => {
    const result = (await channel.call(method, params, timeoutMs)) as Record<string, unknown>;
    // 桥回包是 { ...result, invokeId }（fork wire 形状）；断言形状时剥掉。
    const { invokeId: _invokeId, ...rest } = result;
    void _invokeId;
    return rest;
  };
}

/** 轮询 getTriggerHistory 直到出现指定事件（setup turn 异步收尾）。 */
async function waitForTrigger(
  call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>,
  eventType: string,
  timeoutMs = 120_000,
  client?: UpstreamRpcClient,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs;
  let lastTriggers: Array<Record<string, unknown>> = [];
  for (;;) {
    const response = await call("getTriggerHistory", {});
    lastTriggers = Array.isArray(response.triggers) ? (response.triggers as Array<Record<string, unknown>>) : [];
    if (lastTriggers.some((trigger) => trigger.eventType === eventType)) return lastTriggers;
    if (Date.now() > deadline) {
      throw new Error(
        `timeout waiting for trigger ${eventType}; seen: ${lastTriggers.map((trigger) => trigger.eventType).join(",")}${client ? `; stderr: ${client.getStderr().slice(-400)}` : ""}; mockCalls: ${JSON.stringify(
          (globalThis as { __goalLiveMockTexts?: string[] }).__goalLiveMockTexts ?? [],
        ).slice(0, 600)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

describe.skipIf(!UPSTREAM_AVAILABLE)(
  "upstream goal-vendor live（真实 CLI + fd3 桥 + goal channel）",
  () => {
    let mock: LocalMockModelServer;
    let root: string;
    let projectPath: string;
    let client: UpstreamRpcClient;
    let call: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;

    beforeAll(async () => {
      mock = await startLocalMockModelServer();
      root = makeWorkDir("main");
      projectPath = path.join(root, "project");
      mkdirSync(projectPath, { recursive: true });
      // canonical 拼写：goal 的 workspace 路径检查按 realpath 归一，
      // /var/folders 与 /private/var/folders 混拼会误判越界（fork 测试同款处理）。
      projectPath = realpathSync(projectPath);
      const agentDir = makeAgentDir(root, mock.baseUrl);
      const sessionPath = makeSessionFile(root, projectPath);
      client = new UpstreamRpcClient({
        cliPath: UPSTREAM_CLI,
        cwd: projectPath,
        sessionPath,
        // HOME 也必须隔离：node 在 HOME 未设置时回退到系统用户目录
        env: isolatedCliEnv(root, agentDir),
        extraArgs: ["-ne", "-e", GOAL_ENTRY],
        readyTimeoutMs: 90_000,
      });
      await client.start();
      trackClient(client);
      call = goalBridge(client);
    }, 300_000);

    afterAll(async () => {
      await stopClientHard(client);
      await mock.close().catch(() => {});
      for (const dir of workDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    it("goal channel 注册并在能力表 available", async () => {
      const caps = (await client.getChannelCapabilities()) as {
        backend: string;
        channels: Record<string, { available: boolean }>;
      };
      expect(caps.backend).toBe("upstream");
      expect(caps.channels.goal?.available).toBe(true);
    }, 60_000);

    it("空会话只读探测形状与 fork 录制一致", async () => {
      // fork-full 契约夹具的空会话 getStatus 形状（六字段，全等于）。
      const status = await call("getStatus");
      expect(status).toEqual({
        enabled: true,
        state: "idle",
        rawStatus: "none",
        rawPhase: "none",
        continuationSequence: 0,
        turnCount: 0,
      });

      const pending = await call("getPendingContract");
      expect(pending).toEqual({ hasPending: false });
      const report = await call("getTaskReport");
      expect(report).toEqual({ tasks: [] });
      const history = await call("getTriggerHistory");
      expect(history).toEqual({ triggers: [] });

      // checkToolStatus 无目标：fork 同文案的参数校验错误
      const probe = await call("checkToolStatus", {});
      expect(probe).toEqual({ reachable: false, error: "channelName or toolName is required" });
    }, 120_000);

    it("建立最小 goal 后只读探测形状与 fork 一致；setup turn 由假模型收尾", async () => {
      const started = await call("startSetup", {
        objective: "Create a single report.txt note in the workspace that says goal probe ok",
      });
      expect(started.started).toBe(true);
      expect(typeof started.goalId).toBe("string");

      // setup 续跑 turn（sendMessage triggerTurn）由假模型回答后，agent_end
      // 处理器落盘 setup_agent_settled。
      await waitForTrigger(call, "setup_agent_settled");

      const status = await call("getStatus");
      expect(status.enabled).toBe(true);
      expect(status.state).toBe("setup");
      expect(status.rawStatus).toBe("setting_up");
      expect(status.rawPhase).toBe("setup");
      expect(status.objective).toContain("report.txt");
      expect(typeof status.goalId).toBe("string");
      expect(status.generation).toBe(1);
      expect(status.interrupt).toBeUndefined();
      // fork 探针录制（goal-fork.goal-shapes.json，同一 objective/同一输入）：
      // setup 态 getStatus 的形状逐字段一致。
      const forkStatus = FORK_SHAPES[`getStatus:{}`];
      if (forkStatus?.raw) {
        expect(status).toMatchObject({
          enabled: forkStatus.raw.enabled,
          state: forkStatus.raw.state,
          rawStatus: forkStatus.raw.rawStatus,
          rawPhase: forkStatus.raw.rawPhase,
        });
      }

      const pending = await call("getPendingContract");
      expect(pending.hasPending).toBe(false);
      expect(pending.status).toBe("setting_up");
      const forkPending = FORK_SHAPES[`getPendingContract:{}`];
      if (forkPending?.raw) {
        expect(pending).toMatchObject({ hasPending: forkPending.raw.hasPending, status: forkPending.raw.status });
      }

      const report = await call("getTaskReport");
      expect(report).toEqual({ tasks: [] });

      const history = await call("getTriggerHistory");
      const eventTypes = (history.triggers as Array<{ eventType: string }>).map((trigger) => trigger.eventType);
      expect(eventTypes).toContain("setup_started");
      expect(eventTypes).toContain("setup_agent_settled");
      for (const trigger of history.triggers as Array<Record<string, unknown>>) {
        expect(typeof trigger.goalId).toBe("string");
        expect(typeof trigger.seq).toBe("number");
        expect(typeof trigger.eventType).toBe("string");
        expect(typeof trigger.summary).toBe("string");
        expect(typeof trigger.revision).toBe("number");
        expect(typeof trigger.timestamp).toBe("string");
      }

      // checkToolStatus 带目标：扩展经桥自调用 goal.getStatus。app 桥没有注册
      // goal channel 的宿主侧方法处理器（fork 同款），因此按 fork 语义超时 →
      // reachable:false + string error（转发逻辑本身由单测的 echo 用例覆盖）。
      const forwarded = await call(
        "checkToolStatus",
        { toolName: "goal", channelName: "goal", method: "getStatus" },
        30_000,
      );
      expect(forwarded.reachable).toBe(false);
      expect(typeof forwarded.error).toBe("string");
    }, 240_000);

    it("一条真实用户 turn：state.json 与 appendEntry 落盘条目形状", async () => {
      // 给 setup 会话发一条用户消息（turn 内 before_agent_start 注入 goal setup
      // 上下文；turn 落定（agent_settled）后 setup_handler 再落一版
      // setup_agent_settled → 事件日志里出现第二条）。
      await client.prompt("goal live: keep going with the setup");
      const deadline = Date.now() + 120_000;
      for (;;) {
        const history = await call("getTriggerHistory", {});
        const triggers = (history.triggers as Array<{ eventType: string }>) ?? [];
        const count = triggers.filter((trigger) => trigger.eventType === "setup_agent_settled").length;
        if (count >= 2 || Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      // 假模型确实收到了 turn（goal 的 setup 上下文注入了 system/user 消息）。
      expect(mock.userTexts.length).toBeGreaterThanOrEqual(1);

      // state.json 落盘形状（<PI_AGENT_DIR>/pi-goal/sessions/<hash24>/state.json）。
      const sessionsDir = path.join(root, "agent", "pi-goal", "sessions");
      const sessionDirs = existsSync(sessionsDir) ? readdirSafe(sessionsDir) : [];
      expect(sessionDirs.length).toBeGreaterThanOrEqual(1);
      const statePath = path.join(sessionsDir, sessionDirs[0]!, "state.json");
      expect(existsSync(statePath)).toBe(true);
      const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
      expect(state.schemaVersion).toBe(1);
      expect(typeof state.goalId).toBe("string");
      expect(state.status).toBe("setting_up");
      expect(state.phase).toBe("setup");
      expect(state.workspaceRoots).toEqual([realpathSafe(projectPath)]);
      expect(Array.isArray(state.criteria)).toBe(true);
      expect(Array.isArray(state.plan)).toBe(true);
      expect(state.activeToolCalls).toEqual({});
      expect(state.setupAwaitingUser).toBe(true);

      // 会话 JSONL 里的 appendEntry 形状（custom 条目 pi-goal-state-v1）。
      const sessionDirs2 = path.join(root, "agent", "sessions", "--bucket--");
      const sessionFile = readdirSafe(sessionDirs2)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => path.join(sessionDirs2, name))[0]!;
      expect(existsSync(sessionFile)).toBe(true);
      const entries = readFileSync(sessionFile, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const goalEntries = entries.filter(
        (entry) => entry.type === "custom" && entry.customType === "pi-goal-state-v1",
      );
      expect(goalEntries.length).toBeGreaterThanOrEqual(1);
      const latest = goalEntries.at(-1) as Record<string, unknown>;
      const data = latest.data as Record<string, unknown>;
      expect(data.schemaVersion).toBe(1);
      expect(data.goalId).toBe(state.goalId);
      expect(data.status).toBe("setting_up");
      expect(typeof data.revision).toBe("number");
      // 事件日志（events.jsonl）形状：GoalEventRecord 五元组。
      const eventsPath = path.join(sessionsDir, sessionDirs[0]!, "events.jsonl");
      expect(existsSync(eventsPath)).toBe(true);
      const events = readFileSync(eventsPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.length).toBeGreaterThanOrEqual(1);
      for (const event of events) {
        expect(event.schemaVersion).toBe(1);
        expect(typeof event.goalId).toBe("string");
        expect(typeof event.sessionId).toBe("string");
        expect(typeof event.revision).toBe("number");
        expect(typeof event.type).toBe("string");
        expect(typeof event.summary).toBe("string");
        expect(typeof event.at).toBe("string");
      }
      expect(events.some((event) => event.type === "setup_started")).toBe(true);
      expect(events.some((event) => event.type === "setup_agent_settled")).toBe(true);
    }, 300_000);

    it("隔离子会话（评估器）跑通一次评估决策且不加载扩展", async () => {
      // 推进到 running：channel submitContract + approveContract（假模型不参与
      // 契约起草；契约由测试直接给，评估器在续跑 turn 落定后跑隔离评估）。
      const statusBefore = await call("getStatus");
      expect(statusBefore.rawStatus).toBe("setting_up");
      const contract = {
        outcome: "Create a single report.txt note in the workspace that says goal probe ok",
        criteria: ["report.txt exists in the workspace"],
        phases: [{ id: "P1", title: "create the report", criterionIds: ["AC1"] }],
        verificationChecks: [
          {
            id: "V1",
            kind: "file_exists",
            path: "report.txt",
            label: "report exists",
          },
        ],
        authorities: [],
        constraints: [],
        nonGoals: [],
      };
      const submitted = await call("submitContract", contract);
      expect(submitted.submitted).toBe(true);
      const approved = await call("approveContract");
      expect(approved.approved).toBe(true);

      // approveContract 自带一条续跑消息（sendMessage triggerTurn）；该 turn 结束
      // → agent_end → evaluateSettled → 隔离子会话（noExtensions/noSkills/
      // noPromptTemplates/noThemes/noContextFiles + SessionManager.inMemory）向
      // 假模型发评估请求。不要在这个窗口里另发 prompt（会撞上 streaming 中的
      // 续跑 turn）。假模型返回非 JSON 文本 → 评估器抛
      // "isolated model returned malformed JSON" → evaluator_error 落盘 +
      // recoveryCount 有界续跑（≥3 次后 BLOCKER interrupt 收敛）——这条路径证明
      // 隔离子会话真实发起并完成了模型调用。
      await waitForTrigger(call, "evaluation_started", 240_000, client);
      const history = await call("getTriggerHistory", {});
      const types = ((history.triggers as Array<{ eventType: string }>) ?? []).map((trigger) => trigger.eventType);
      expect(types, `history types: ${types.join(",")}`).toContain("evaluation_started");
      // 隔离子会话的真实模型调用：假模型收到了评估 prompt（单行 JSON，
      // 以 {"goalId": 开头）——外层 turn 的 prompt 是 continuation 文本，不会
      // 以 {"goalId" 开头，只有隔离子会话的 evaluate() 会发这种请求。
      const deadline2 = Date.now() + 120_000;
      for (;;) {
        if (mock.userTexts.some((text) => text.startsWith('{"goalId"')) || Date.now() > deadline2) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(mock.userTexts.some((text) => text.startsWith('{"goalId"'))).toBe(true);

      // 没有加载扩展的副作用证明：隔离子会话如果加载了 _compat 会出现第二个
      // fd3 桥读流 → 桥 hello 重发 / 帧错乱；评估轮之后 channel 仍可用且
      // goal 注册集合稳定（能力表只有一份 goal 条目）。
      expect(await call("getStatus")).toMatchObject({ enabled: true });
      const caps = (await client.getChannelCapabilities()) as {
        channels: Record<string, { available: boolean }>;
      };
      expect(caps.channels.goal?.available).toBe(true);
    }, 420_000);

    it("getTaskReport 在契约提交后有任务形状；无残留进程", async () => {
      const report = await call("getTaskReport");
      const tasks = (report.tasks as Array<Record<string, unknown>>) ?? [];
      expect(tasks.length).toBe(1);
      expect(tasks[0]).toMatchObject({ id: "AC1", status: "pending", hasEvidence: false });
      expect(typeof tasks[0]!.label).toBe("string");
    }, 60_000);
  },
);

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function realpathSafe(pathValue: string): string {
  try {
    return realpathSync(pathValue);
  } catch {
    return pathValue;
  }
}

describe("upstream goal-vendor live 进程清理", () => {
  it("无残留子进程（按 PID 核对）", async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const leftover: number[] = [];
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 0);
        leftover.push(pid);
      } catch {
        // 进程已退出
      }
    }
    expect(leftover).toEqual([]);
  }, 15_000);
});
