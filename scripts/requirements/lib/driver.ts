/**
 * 需求流水线实验的驱动：只干产品里本来由「别人」干的三件事——
 *   1. 代替「定时任务」：到点把那句话发给对应的机器人（需求录入 / 总控 / 发版）；
 *   2. 代替「用户」：待定的需求由它做验收决定（原话记进需求文档）；
 *   3. 留证：每一步之后的看板、时间线、每个会话的用量、最后的 git 记录。
 * 机器人之间怎么合作（派活、回报、验收、合并、回收空间）全是流水线自己的，这里不插手。
 *
 * 既给命令行（run.ts）用，也给集成测试用（测试把 quietMs 调小）。
 */

import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { PiConnection } from "../../../cli/lib/client.mjs";
import { decide } from "../../../extensions/requirements/pipeline.ts";
import {
  RequirementStore,
  loadConfig,
  storeDirFor,
} from "../../../extensions/requirements/store.ts";

export interface DriveOptions {
  project: string;
  /** 隔离的 agent 目录（需求文档就存在它下面）。 */
  agentDir: string;
  url: string;
  /** 只从环境变量来，不打印、不落盘。 */
  token: string;
  evidence: string;
  scenario?: "main" | "lazy" | "conflict";
  /** 跑到发版前就停：不叫发版机器人（拿真项目试跑、又不想真发版时用）。做完的需求停在「已合并、待发版」。 */
  stopBeforeRelease?: boolean;
  maxTicks?: number;
  /** 多久没有动静算这一轮结束了（真实模型要留够冷启动的时间）。 */
  quietMs?: number;
  tickTimeoutMs?: number;
  /** 等着的时候多久按点叫总控一次（产品里的定时任务；回报落在总控忙碌时被排队、事后不会把它叫醒，靠这个兜底）。 */
  tickEveryMs?: number;
  /** 代替用户验收时说的话。 */
  userNote?: string;
  log?: (line: string) => void;
}

export interface SessionFacts {
  sessionId: string;
  label: string;
  turns: number;
  tools: number;
  toolErrors: number;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  ui: number;
}

export interface DriveResult {
  seconds: number;
  scenario: string;
  usage: {
    sessions: number;
    requests: number;
    input: number;
    output: number;
    cacheRead: number;
    tools: number;
    toolErrors: number;
    userAsks: number;
  };
  sessions: SessionFacts[];
  requirements: {
    id: string;
    title: string;
    status: string;
    source: string;
    rawCount: number;
    needsUser: boolean | null;
    verdict: string | null;
    reworks: number;
    mergeConflict: boolean;
    blocked: string | null;
    merge: string | null;
    release: string | null;
    history: string[];
  }[];
}

interface SessionInfo {
  label: string;
  streaming: boolean;
  turns: number;
  tools: { name: string; ms?: number; error: boolean }[];
  usage: { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number };
  ui: number;
  lastAt: number;
}

const TICK_COORDINATOR =
  "【定时任务】总控巡检：调用 requirement_due，按它给的待办逐项处理，最后用三句话汇报。";

function brief(value: unknown, max = 110): string {
  const out = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return out.length > max ? `${out.slice(0, max)}…` : out;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function drive(options: DriveOptions): Promise<DriveResult> {
  const { project, agentDir, evidence } = options;
  const scenario = options.scenario ?? "main";
  const maxTicks = options.maxTicks ?? 14;
  const quietMs = options.quietMs ?? 30_000;
  const tickTimeoutMs = options.tickTimeoutMs ?? 45 * 60_000;
  const tickEveryMs = options.tickEveryMs ?? 150_000;
  let coordinatorId = "";
  const userNote = options.userNote ?? "我看了，可以合并";
  const log = options.log ?? (() => undefined);

  // 需求文档的位置按 agent 目录算（扩展里也是这么找的）
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await run();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }

  async function run(): Promise<DriveResult> {
    const config = loadConfig(project);
    const store = new RequirementStore(storeDirFor(project), project, config);
    mkdirSync(evidence, { recursive: true });

    // ---------- 留证 ----------
    const t0 = Date.now();
    const clock = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
    const timeline: Record<string, unknown>[] = [];
    function note(kind: string, text: string, extra: Record<string, unknown> = {}): void {
      const row = { t: clock(), at: new Date().toISOString(), kind, text, ...extra };
      timeline.push(row);
      appendFileSync(join(evidence, "timeline.jsonl"), JSON.stringify(row) + "\n");
      log(`[${row.t}] ${kind}：${text}`);
    }
    let snapshotCount = 0;
    function snapshot(step: string): void {
      snapshotCount += 1;
      writeFileSync(
        join(evidence, `看板-${String(snapshotCount).padStart(2, "0")}-${step}.txt`),
        `${store.kanbanText()}\n`,
      );
    }

    // ---------- 会话跟踪 ----------
    const sessions = new Map<string, SessionInfo>();
    let lastEventAt = Date.now();
    const agentCounts = new Map<string, number>();
    function info(sessionId: string): SessionInfo {
      let s = sessions.get(sessionId);
      if (!s) {
        s = {
          label: sessionId.slice(0, 14),
          streaming: false,
          turns: 0,
          tools: [],
          usage: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          ui: 0,
          lastAt: 0,
        };
        sessions.set(sessionId, s);
      }
      return s;
    }
    const label = (sessionId: string | undefined) =>
      sessionId ? (sessions.get(sessionId)?.label ?? sessionId) : "？";

    const connection = new PiConnection({
      url: options.url,
      token: options.token,
      callTimeoutMs: 240_000,
    });
    await connection.connect();
    note("连接", "已连上 app server");

    async function answerUi(sessionId: string, event: Record<string, unknown>): Promise<void> {
      const s = info(sessionId);
      s.ui += 1;
      const questions = (Array.isArray(event.questions) ? event.questions : []) as {
        id?: string;
        question?: string;
        options?: { label?: string }[];
      }[];
      const permission = questions.find((q) => q?.id === "permission");
      const allow = permission?.options
        ?.map((o) => o.label)
        .find((candidate) => typeof candidate === "string" && /Allow once/.test(candidate));
      note(
        "要你出手",
        `${s.label}：${permission?.question ?? questions[0]?.question ?? String(event.type)} → ${allow ? "允许一次" : "取消"}`,
      );
      const response = allow
        ? { action: "responded", answers: { permission: { selected: [allow] } } }
        : { cancelled: true };
      await connection
        .call("agent.respondUI", { sessionId, requestId: event.id, response })
        .catch((err: Error) => note("应答失败", err.message));
    }

    connection.onEvent(
      "agent.event",
      (payload: { sessionId?: string; event?: Record<string, unknown> } | undefined) => {
        const sessionId = payload?.sessionId;
        const event = (payload?.event ?? payload) as Record<string, unknown> | undefined;
        if (!sessionId || !event?.type) return;
        const s = info(sessionId);
        lastEventAt = Date.now();
        s.lastAt = lastEventAt;
        switch (event.type) {
          case "agent_start":
            s.streaming = true;
            s.turns += 1;
            note("会话", `${s.label} 开始第 ${s.turns} 轮`);
            break;
          case "agent_settled":
            s.streaming = false;
            note("会话", `${s.label} 这一轮结束`);
            break;
          case "tool_execution_start":
            note("工具", `${s.label} → ${String(event.toolName)} ${brief(event.args, 90)}`);
            break;
          case "tool_execution_end":
            s.tools.push({
              name: String(event.toolName),
              ms: event.durationMs as number | undefined,
              error: event.isError === true,
            });
            if (event.isError === true)
              note("工具失败", `${s.label} → ${String(event.toolName)}：${brief(event.result)}`);
            break;
          case "message_end": {
            const message = event.message as
              | { role?: string; usage?: Record<string, number>; content?: unknown }
              | undefined;
            if (message?.role === "assistant") {
              const usage = message.usage ?? {};
              s.usage.requests += 1;
              for (const key of ["input", "output", "cacheRead", "cacheWrite"])
                s.usage[key as keyof SessionInfo["usage"]] += usage[key] ?? 0;
            }
            break;
          }
          case "extension_ui_request":
            void answerUi(sessionId, event);
            break;
          case "auto_retry_start":
            note("模型重试", `${s.label}：${String(event.errorMessage ?? "")}`);
            break;
          case "extension_error":
            note("扩展错误", String(event.error ?? ""));
            break;
          default:
            break;
        }
      },
      {},
    );

    let conflictMade = false;
    function makeConflict(): void {
      if (conflictMade) return;
      conflictMade = true;
      const file = join(project, "cart.js");
      const before = readFileSync(file, "utf-8");
      const after = before
        .replace("const FLAT_SHIPPING = 10;\n\n", "")
        .replace(
          "return subtotalAmount > 0 ? FLAT_SHIPPING : 0;",
          "return subtotalAmount > 0 ? 8 : 0;",
        )
        .replace("const cart = { FLAT_SHIPPING, subtotal,", "const cart = { subtotal,");
      if (after === before) throw new Error("冲突场景：没改到 cart.js");
      writeFileSync(file, after);
      const proc = spawnSync("git", ["commit", "-qam", "dev: 运费改成 8 元，去掉常量"], {
        cwd: project,
        encoding: "utf-8",
      });
      if (proc.status !== 0) throw new Error(`冲突场景提交失败：${proc.stderr}`);
      note("用户", "开发者在主分支上改了运费（和正在执行的需求改同一处）");
    }

    connection.onEvent(
      "coordinator.session_created",
      (payload: {
        parentSessionId?: string;
        session?: { sessionId?: string; agent?: string; name?: string };
      }) => {
        const child = payload?.session;
        if (!child?.sessionId) return;
        const agent = child.agent || child.name || "子会话";
        agentCounts.set(agent, (agentCounts.get(agent) ?? 0) + 1);
        const count = agentCounts.get(agent) ?? 1;
        info(child.sessionId).label = count > 1 ? `${agent}#${count}` : agent;
        note("派活", `${label(payload.parentSessionId)} 派出 ${info(child.sessionId).label}`);
        if (scenario === "conflict" && agent === config.agents.executor) makeConflict();
      },
    );

    // ---------- 代替定时任务 ----------
    async function open(labelText: string, agent: string): Promise<string> {
      const created = (await connection.call("session.create", { projectPath: project })) as {
        sessionId: string;
        sessionPath: string;
      };
      info(created.sessionId).label = labelText;
      await connection.call("agent.start", {
        sessionId: created.sessionId,
        projectPath: project,
        sessionPath: created.sessionPath,
        agent,
      });
      if (config.models.bot)
        await connection.call("agent.setModel", {
          sessionId: created.sessionId,
          model: config.models.bot,
        });
      return created.sessionId;
    }

    async function waitQuiet(): Promise<void> {
      const start = Date.now();
      for (;;) {
        await sleep(1000);
        const busy = [...sessions.values()].some((s) => s.streaming);
        if (!busy && Date.now() - lastEventAt >= quietMs) return;
        if (Date.now() - start > tickTimeoutMs)
          throw new Error(`等了 ${Math.round(tickTimeoutMs / 60000)} 分钟还没安静下来`);
        // 定时任务不停：总控有一阵子没动静就按点叫它一次。子会话的回报如果恰好落在总控忙碌的那几秒，
        // 会被排队而不会在它空闲后把它叫醒——真模型实跑里一条验收结论因此等了 25 分钟才被处理。
        const coordinatorInfo = coordinatorId ? sessions.get(coordinatorId) : undefined;
        if (
          coordinatorInfo &&
          !coordinatorInfo.streaming &&
          Date.now() - Math.max(coordinatorInfo.lastAt, start) >= tickEveryMs
        ) {
          note("定时任务", "总控有一阵子没被叫醒了，按点叫它一次");
          await connection.call("agent.send", {
            sessionId: coordinatorId,
            content: TICK_COORDINATOR,
          });
        }
      }
    }
    async function tick(sessionId: string, prompt: string): Promise<void> {
      lastEventAt = Date.now();
      await connection.call("agent.send", { sessionId, content: prompt });
      await waitQuiet();
    }

    const counts = () =>
      store
        .active()
        .reduce<
          Record<string, number>
        >((out, r) => ({ ...out, [r.status]: (out[r.status] ?? 0) + 1 }), {});

    // ---------- 跑 ----------
    const coordinator = await open(config.agents.coordinator, config.agents.coordinator);
    coordinatorId = coordinator;
    // 执行 Agent 要在隔离空间里跑命令；权限档位由子会话继承
    await connection.call("agent.setPermissionMode", {
      sessionId: coordinator,
      mode: "always-allow",
    });
    const intake = await open(config.agents.intake, config.agents.intake);
    // 停在发版前就不用起发版机器人
    const release = options.stopBeforeRelease
      ? ""
      : await open(config.agents.release, config.agents.release);
    snapshot("0-开始前");

    note("步骤", "① 需求入口：定时任务叫醒需求录入机器人");
    await tick(intake, "【定时任务】需求入口巡检：把收件箱里还没处理的反馈处理掉，然后汇报。");
    snapshot("1-录入之后");

    try {
      let i = 0;
      while (i < maxTicks) {
        // 总控还在忙（比如上一次叫醒后要合并几条）：先等它做完，不占巡检次数。
        // 机器慢的时候「安静」会被误判，不等的话几轮巡检很快就被耗掉，合并还没做完就被停掉了。
        if (sessions.get(coordinatorId)?.streaming) {
          note("等待", "总控还在忙，等它把这一轮做完");
          await waitQuiet();
          continue;
        }
        const before = counts();
        if (!before.queued && !before.running && !before.verify) break;
        i += 1;
        const summary =
          Object.entries(before)
            .map(([k, v]) => `${k} ${v}`)
            .join("，") || "没有在途的";
        note("步骤", `② 总控第 ${i} 次巡检（${summary}）`);
        await tick(coordinator, TICK_COORDINATOR);
        snapshot(`2-${String(i).padStart(2, "0")}-总控第${i}次巡检之后`);

        // 代替用户：待定的需求逐条看（实验里一律通过，原话记进文档）。先把「流水线停在这里等人」记下来。
        // 已经答过、总控还没来得及照办的不重复答
        const waiting = store
          .active()
          .filter((r) => r.status === "verify" && !(r.decision && !r.decision.appliedAt));
        for (const r of waiting) {
          note(
            "要你出手",
            `${r.id} ${r.title}：验收机器人查过了（${r.acceptance?.pass ? "通过" : "没通过"}），停在这里等你验收。${r.acceptance?.summary ?? ""}`,
          );
          decide(store, r.id, { what: "accept", note: userNote });
          note("用户决定", `${r.id} ${r.title}：验收通过，同意合并（「${userNote}」）`);
        }
        if (waiting.length) {
          snapshot(`3-${String(i).padStart(2, "0")}-用户验收之后`);
          await tick(coordinator, TICK_COORDINATOR);
          snapshot(`4-${String(i).padStart(2, "0")}-总控套用决定之后`);
        }
      }
    } finally {
      if (options.stopBeforeRelease) {
        note("步骤", "③ 发版巡检：这一轮停在发版前，没叫发版机器人");
        snapshot("9-停在发版前");
      } else {
        note("步骤", "③ 发版巡检");
        await tick(release, "【定时任务】发版巡检：检查已完成的任务，该发版就发版，然后汇报。");
        snapshot("9-发版之后");
      }
      for (const sessionId of sessions.keys()) {
        await connection.call("agent.stop", { sessionId }).catch(() => undefined);
      }
      await connection.close();
    }

    // ---------- 收尾：证据 ----------
    const docsDir = join(evidence, "需求文档");
    mkdirSync(docsDir, { recursive: true });
    for (const file of readdirSync(store.dir).filter((name) => /^REQ-\d+\.md$/.test(name))) {
      cpSync(join(store.dir, file), join(docsDir, file));
    }
    const gitOut = (args: string[]) =>
      spawnSync("git", args, { cwd: project, encoding: "utf-8" }).stdout;
    writeFileSync(
      join(evidence, "git.txt"),
      [
        "$ git log --oneline --graph --all",
        gitOut(["log", "--oneline", "--graph", "--all", "--date-order"]),
        "$ git tag -n1",
        gitOut(["tag", "-n1"]),
        "$ git worktree list",
        gitOut(["worktree", "list"]),
      ].join("\n"),
    );
    const facts: SessionFacts[] = [...sessions].map(([sessionId, s]) => ({
      sessionId,
      label: s.label,
      turns: s.turns,
      tools: s.tools.length,
      toolErrors: s.tools.filter((t) => t.error).length,
      requests: s.usage.requests,
      input: s.usage.input,
      output: s.usage.output,
      cacheRead: s.usage.cacheRead,
      ui: s.ui,
    }));
    writeFileSync(join(evidence, "sessions.json"), JSON.stringify(facts, null, 2));
    const sum = (pick: (s: SessionFacts) => number) =>
      facts.reduce((total, s) => total + pick(s), 0);
    const requirements = store.list().map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      source: r.source,
      rawCount: r.raw.length,
      needsUser: r.acceptance?.needs_user ?? null,
      verdict: r.acceptance
        ? `${r.acceptance.pass ? "通过" : "不通过"}：${r.acceptance.summary}`
        : null,
      reworks: r.exec?.reworks ?? 0,
      mergeConflict: Boolean(r.exec?.mergeConflict || (r.exec?.mergeRetries ?? 0) > 0),
      blocked: r.blocked_reason ?? null,
      merge: r.merge?.commit ?? null,
      release: r.release ?? null,
      // 每条需求的节点时间在它自己的 history 里（需求文档的「全部记录」）
      history: r.history.map(
        (h) => `${h.at.slice(11, 19)} ${h.who} ${h.what}${h.note ? `（${h.note}）` : ""}`,
      ),
    }));
    const result: DriveResult = {
      seconds: (Date.now() - t0) / 1000,
      scenario,
      usage: {
        sessions: facts.length,
        requests: sum((s) => s.requests),
        input: sum((s) => s.input),
        output: sum((s) => s.output),
        cacheRead: sum((s) => s.cacheRead),
        tools: sum((s) => s.tools),
        toolErrors: sum((s) => s.toolErrors),
        userAsks: sum((s) => s.ui),
      },
      sessions: facts,
      requirements,
    };
    writeFileSync(join(evidence, "result.json"), JSON.stringify(result, null, 2));
    log(`\n===== 看板 =====\n${store.kanbanText()}`);
    log(
      `\n===== 用量 =====\n${facts.length} 个会话 · ${result.usage.requests} 次模型请求 · 输入 ${result.usage.input}（缓存读 ${result.usage.cacheRead}）· 输出 ${result.usage.output} tokens · ${result.usage.tools} 次工具调用（失败 ${result.usage.toolErrors}）· 问用户 ${result.usage.userAsks} 次 · 用时 ${clock()}`,
    );
    return result;
  }
}
