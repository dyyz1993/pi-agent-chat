/**
 * @vitest-environment node
 *
 * 需求流水线的推进逻辑：一条需求从录入到发版的每一步，都用真实的工具 + 真实的 git 仓库走一遍；
 * 模型的部分用「总控会话里的条目」模拟——coordinator 记下的派发条目、子会话回给总控的回报。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { createExtensionTestRuntime } from "../../../../extensions/_compat/testing";
import { createIsolatedWorktree } from "../../../../extensions/coordinator/worktree-isolation.ts";
import type { DelegateTaskParams } from "../../../../extensions/coordinator/types.ts";
import requirementsExtension from "../../../../extensions/requirements/index.ts";
import {
  executorTask,
  reworkMessage,
  type SessionEntryLike,
} from "../../../../extensions/requirements/pipeline.ts";
import {
  RequirementStore,
  loadConfig,
  storeDirFor,
} from "../../../../extensions/requirements/store.ts";

const roots: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalWorktreeRoot = process.env.PI_WORKTREE_ROOT;
const globalApi = globalThis as typeof globalThis & { __piAgentChat?: Record<string, unknown> };
const originalGlobalApi = globalApi.__piAgentChat;

afterEach(() => {
  if (originalGlobalApi === undefined) delete globalApi.__piAgentChat;
  else globalApi.__piAgentChat = originalGlobalApi;
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalWorktreeRoot === undefined) delete process.env.PI_WORKTREE_ROOT;
  else process.env.PI_WORKTREE_ROOT = originalWorktreeRoot;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// CI 机器上没有全局 git 身份：凡是会落提交的 git 命令都要带上（漏带时 git 报 128，看着像别的问题）
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, args: string[]): string {
  const proc = spawnSync("git", args, { cwd, encoding: "utf-8", env: GIT_ENV });
  if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout);
  return proc.stdout.trim();
}

const FINAL_REPORT =
  "【状态】done\n【需求】REQ-1\n【分支/worktree】req/1-1\n【做了什么】\n- 改了\n【提交】abc work\n【测试】\n- node app.js：通过\n【没做 / 没把握】\n- 无";
const REFINED_REPORT =
  "【状态】done\n【需求】REQ-1\n【做了什么】\n- 改好了\n【测试】\n- node app.js：通过\n【没做 / 没把握】\n- 无";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-requirements-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "app.js"), "console.log(1)\n");
  // 项目里写了 .pi/requirements.json 才启用这条流水线；它随项目一起提交
  mkdirSync(join(repo, ".pi"));
  writeFileSync(join(repo, ".pi", "requirements.json"), "{}\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"]);
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WORKTREE_ROOT = join(root, "worktrees");

  const entries: SessionEntryLike[] = [];
  // 会话条目的时间戳：严格递增，并且比"此刻"至少晚 1 毫秒（工具写进文档的时间用的是不加偏移的真实时钟），
  // 这样"只看某个时刻之后的回报"不会因为同一毫秒而漏掉，又保持真实的时间先后
  let last = 0;
  const stamp = () => {
    last = Math.max(last + 1, Date.now() + 1);
    return new Date(last).toISOString();
  };
  let n = 0;

  const rt = createExtensionTestRuntime({ cwd: repo });
  requirementsExtension(rt.pi, { cwd: repo });
  const ctx = rt.createContext({
    cwd: repo,
    sessionManager: {
      getSessionId: () => "coordinator",
      getSessionDir: () => root,
      getSessionName: () => undefined,
      getEntries: () => entries,
      getBranch: () => [],
    },
  });
  const call = async (name: string, params: Record<string, unknown> = {}) => {
    const result = (await rt.callTool(name, params, ctx)) as { content: { text: string }[] };
    return result.content[0].text;
  };
  // coordinator 扩展的进程内入口（真 CLI 里由它装；这里装一个假的：派活时顺手把活干了，并像它一样记一条派发条目）
  const dispatched: (DelegateTaskParams & { context?: { sessionId?: string; cwd?: string } })[] =
    [];
  const sent: { targetSessionId: string; message: string }[] = [];
  globalApi.__piAgentChat = {
    delegateTask: async (
      params: DelegateTaskParams,
      context?: { sessionId?: string; cwd?: string },
    ) => {
      dispatched.push({ ...params, context });
      const sessionId = `sess_coord_${(n += 1)}`;
      if (params.agent !== "验收机器人") {
        const worktree = createIsolatedWorktree(
          repo,
          params.worktree!.branch,
          params.worktree!.sourceBranch,
        );
        writeFileSync(join(worktree, "app.js"), "console.log(2)\n");
        git(worktree, ["add", "."]);
        git(worktree, ["commit", "-q", "-m", "REQ work"]);
      }
      entries.push({
        type: "custom",
        customType: "coordinator_delegate",
        timestamp: stamp(),
        data: { sessionId, task: params.task, agent: params.agent },
      });
      return {
        ok: true,
        sessionId,
        status: "started",
        projectPath: repo,
        agent: params.agent,
        model: params.model,
        replyMode: "auto" as const,
      };
    },
    sendToSession: async (targetSessionId: string, message: string) => {
      sent.push({ targetSessionId, message });
      return { delivered: true, targetStatus: "active" };
    },
  };
  const store = () => new RequirementStore(storeDirFor(repo), repo, loadConfig(repo));
  /** 总控派了一个子会话：coordinator 扩展会在总控会话里记一条派发条目。 */
  const dispatch = (agent: string, task: string) => {
    const sessionId = `sess_coord_${(n += 1)}`;
    entries.push({
      type: "custom",
      customType: "coordinator_delegate",
      timestamp: stamp(),
      data: { sessionId, task, agent },
    });
    return sessionId;
  };
  /** 子会话回给总控的话。 */
  const reply = (sessionId: string, message: string) =>
    entries.push({
      type: "message",
      timestamp: stamp(),
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: `<delegate-reply from="${sessionId}" sessionId="${sessionId}" targetSessionId="coordinator">\n${message}\n</delegate-reply>`,
          },
        ],
      },
    });
  /** 执行 Agent 开工：在隔离空间里把 app.js 改掉并提交。 */
  const executorWorks = (id: string, change = "console.log(2)\n") => {
    const r = store().get(id);
    const worktree = createIsolatedWorktree(repo, r.exec!.branch, "main");
    writeFileSync(join(worktree, "app.js"), change);
    git(worktree, ["add", "."]);
    git(worktree, ["commit", "-q", "-m", `${id}: work`]);
    return dispatch("执行者", executorTask(store(), r));
  };
  const acceptanceStarts = (id: string) => dispatch("验收机器人", `验收 ${id}`);
  const intake = (inboxId: string, title: string, points: string[] = []) =>
    call("requirement_intake", { inboxId, action: "create", title, points });
  /** 录入 → 拉取 → 梳理 → 移交 → 派执行 → 执行回报，停在「该派验收」。 */
  const toChecking = async (change?: string) => {
    store().collect([{ source: "反馈表单", who: "用户甲", text: "按钮太小了，点不到" }]);
    await intake("IN-1", "加大按钮", ["按钮不小于 44px"]);
    expect(await call("requirement_due")).toContain("[sort] REQ-1");
    await call("requirement_sort", { id: "REQ-1", action: "develop" });
    await call("requirement_handover", {
      id: "REQ-1",
      summary: "按钮太小",
      changes: ["app.js：按钮尺寸"],
      tests: ["node app.js"],
      criteria: ["按钮不小于 44px"],
    });
    const due = await call("requirement_due");
    expect(due).toContain('参数 {"id":"REQ-1"}');
    // 派活在代码里做：待办只报需求编号，任务原文（含验收标准）由 requirement_dispatch 带上
    expect(executorTask(store(), store().get("REQ-1"))).toContain(
      "验收标准（逐条都要满足）：\n1. 按钮不小于 44px",
    );
    const executor = executorWorks("REQ-1", change);
    expect(await call("requirement_due")).toContain("执行 Agent 已开工");
    reply(executor, "我先看一下代码");
    expect(await call("requirement_due")).toContain("没有新的变化");
    reply(executor, FINAL_REPORT);
    expect(await call("requirement_due")).toContain("进入验收");
    expect(await call("requirement_due")).toContain('参数 {"id":"REQ-1","kind":"acceptance"}');
    return { executor };
  };
  const verdict = (pass: boolean, needsUser = true, problems: string[] = []) =>
    JSON.stringify({
      req: "REQ-1",
      pass,
      needs_user: needsUser,
      summary: pass ? "做完了" : "没改",
      criteria: [{ text: "按钮不小于 44px", pass, evidence: pass ? "app.js:2" : "app.js 没动" }],
      problems,
    });
  /** 验收机器人开始检查并给出结论，返回套用结论后的 due 文本。 */
  const check = async (verdictText: string) => {
    const checker = acceptanceStarts("REQ-1");
    await call("requirement_due");
    reply(checker, verdictText);
    return call("requirement_due");
  };

  return {
    repo,
    rt,
    call,
    store,
    reply,
    dispatch,
    executorWorks,
    acceptanceStarts,
    intake,
    toChecking,
    verdict,
    check,
    dispatched,
    sent,
  };
}

describe("requirements pipeline", () => {
  it("registers the tools only in a project that opted in", () => {
    const idle = createExtensionTestRuntime({
      cwd: mkdtempSync(join(tmpdir(), "pi-requirements-idle-")),
    });
    requirementsExtension(idle.pi, { cwd: idle.createContext().cwd as string });
    expect([...idle.tools.keys()]).toEqual([]);
  });

  it("registers the tools the bots need", () => {
    expect([...setup().rt.tools.keys()]).toEqual([
      "requirement_inbox",
      "requirement_intake",
      "requirement_list",
      "requirement_read",
      "requirement_due",
      "requirement_sort",
      "requirement_handover",
      "requirement_dispatch",
      "requirement_rework",
      "requirement_assign",
      "requirement_decide",
      "requirement_release",
    ]);
  });

  it("intakes the three entries: new, merge into an existing one, drop", async () => {
    const h = setup();
    expect(await h.call("requirement_inbox")).toContain("空的");
    h.store().collect([
      {
        source: "GitHub issue",
        who: "@contrib",
        at: "2 小时前",
        text: "按钮太小了，点不到",
        trace: "https://github.com/a/b/issues/88",
      },
      { source: "反馈表单", who: "用户乙", at: "昨天", text: "按钮要大一点，手指按不到" },
      { source: "X（推特）", who: "@spam", text: "加我微信" },
    ]);
    expect(await h.call("requirement_inbox")).toContain("IN-3");
    expect(
      await h.call("requirement_intake", {
        inboxId: "IN-1",
        action: "create",
        title: "加大按钮",
        points: ["按钮不小于 44px"],
      }),
    ).toContain("REQ-1");
    expect(
      await h.call("requirement_intake", {
        inboxId: "IN-2",
        action: "merge",
        mergeInto: "req-1",
        note: "同一件事",
      }),
    ).toContain("已并入");
    expect(
      await h.call("requirement_intake", { inboxId: "IN-3", action: "drop", note: "广告" }),
    ).toContain("已丢弃");
    expect(await h.call("requirement_intake", { action: "create", title: "没有原文" })).toContain(
      "要么给 inboxId",
    );
    expect(
      await h.call("requirement_intake", {
        action: "create",
        text: "开发者直接说的",
        source: "手动输入",
        title: "补个测试",
      }),
    ).toContain("REQ-2");
    expect(h.store().listInbox("new")).toEqual([]);

    const doc = h.store().get("REQ-1");
    expect(doc.status).toBe("queued");
    expect(doc.points).toEqual(["按钮不小于 44px"]);
    expect(doc.raw).toHaveLength(2);
    expect(doc.raw[0].text).toBe("按钮太小了，点不到");
    expect(doc.trace).toBe("https://github.com/a/b/issues/88");
    const file = readFileSync(h.store().pathOf("REQ-1"), "utf-8");
    expect(file).toContain("## 原始反馈");
    expect(file).toContain("https://github.com/a/b/issues/88");
    expect(await h.call("requirement_read", { id: "1" })).toBe(file);
    expect(await h.call("requirement_read", { id: "REQ-9" })).toContain("找不到需求");
    expect(await h.call("requirement_list")).toContain("待计划 2");
    expect(await h.call("requirement_list")).toContain("REQ-1 加大按钮");
  });

  it("waits for the user on a user-facing change, then merges on their word and releases", async () => {
    const h = setup();
    await h.toChecking();
    expect(await h.check(h.verdict(true, true))).toContain("等你验收");
    const r = h.store().get("REQ-1");
    expect(r.status).toBe("verify");
    expect(r.needs_user).toBe(true);
    expect(r.history.some((line) => line.what.includes("小模型验收：通过，需要你验收"))).toBe(true);
    // 没合并：主分支还是 1 个提交
    expect(git(h.repo, ["rev-list", "--count", "HEAD"])).toBe("1");
    expect(await h.call("requirement_due")).toContain("【等你处理】");

    // 用户的原话记进文档；下一次到点合并并回收隔离空间
    const worktree = r.exec!.worktree!;
    expect(existsSync(worktree)).toBe(true);
    await h.call("requirement_decide", { id: "REQ-1", decision: "accept", note: "可以，合并吧" });
    expect(h.store().get("REQ-1").history.at(-1)).toMatchObject({
      by: "user",
      what: "验收通过，同意合并",
      note: "可以，合并吧",
    });
    expect(await h.call("requirement_due")).toContain("按你的决定");
    const done = h.store().get("REQ-1");
    expect(done.status).toBe("done");
    expect(done.merge?.commit).toBeTruthy();
    expect(done.history.at(-1)?.note).toContain("合并到主分支");
    expect(existsSync(worktree)).toBe(false);
    expect(readFileSync(join(h.repo, "app.js"), "utf-8")).toBe("console.log(2)\n");
    expect(await h.call("requirement_due")).toContain("没有要你动脑的");
    expect(await h.call("requirement_due")).not.toContain("按你的决定");

    // 发版巡检
    expect(await h.call("requirement_release", { notes: "按钮更好点了" })).toContain("v0.1.0");
    expect(h.store().get("REQ-1").status).toBe("released");
    expect(git(h.repo, ["tag"])).toBe("v0.1.0");
    expect(await h.call("requirement_release")).toContain("没有待发版");
  });

  it("merges by itself when the small model says the user is not needed", async () => {
    const h = setup();
    await h.toChecking();
    await h.check(h.verdict(true, false));
    const done = h.store().get("REQ-1");
    expect(done.status).toBe("done");
    expect(done.acceptance?.needs_user).toBe(false);
    expect(done.history.some((line) => line.by === "user")).toBe(false);
    expect(readFileSync(join(h.repo, "app.js"), "utf-8")).toBe("console.log(2)\n");
  });

  it("sends the executor back when acceptance fails, then continues", async () => {
    const h = setup();
    const { executor } = await h.toChecking();
    expect(await h.check(h.verdict(false, false, ["验收标准没过：按钮不小于 44px"]))).toContain(
      '调用 requirement_rework，参数 {"id":"REQ-1"}',
    );
    expect(h.store().get("REQ-1").phase).toBe("rework");

    // 总控还没登记：每次到点都还在待办里；登记之后不再催
    expect(await h.call("requirement_due")).toContain(
      '调用 requirement_rework，参数 {"id":"REQ-1"}',
    );
    // 返工要求由流水线写好、自己发给执行 Agent
    expect(await h.call("requirement_rework", { id: "REQ-1" })).toContain("返工要求已经发给 REQ-1");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.targetSessionId).toBe(executor);
    expect(h.sent[0]!.message).toContain(
      "验收标准没过：按钮不小于 44px（验收看到的：app.js 没动）",
    );
    expect(await h.call("requirement_due")).not.toContain(
      '调用 requirement_rework，参数 {"id":"REQ-1"}',
    );

    h.reply(executor, "在改了");
    expect(await h.call("requirement_due")).toContain("没有新的变化");
    h.reply(executor, REFINED_REPORT);
    expect(await h.check(h.verdict(true, false))).toContain("不需要你验收，已合并");
    expect(h.store().get("REQ-1").status).toBe("done");
    expect(h.store().get("REQ-1").exec?.reworks).toBe(1);
  });

  it("blocks after the allowed reworks instead of looping", async () => {
    const h = setup();
    const { executor } = await h.toChecking();
    await h.check(h.verdict(false, false, ["没改"]));
    await h.call("requirement_rework", { id: "REQ-1" });
    h.reply(executor, REFINED_REPORT);
    await h.check(h.verdict(false, false, ["还是没改"]));
    const r = h.store().get("REQ-1");
    expect(r.status).toBe("blocked");
    expect(r.blocked_reason).toContain("验收没过");
    expect(await h.call("requirement_due")).toContain("【等你处理】");

    // 用户说「通过」可以越过卡住：直接合并
    await h.call("requirement_decide", { id: "REQ-1", decision: "accept" });
    await h.call("requirement_due");
    expect(h.store().get("REQ-1").status).toBe("done");
  });

  it("claims an executor whose report has already arrived (the real coordinator only wakes on the report)", async () => {
    const h = setup();
    h.store().collect([{ source: "手动输入", text: "按钮太小" }]);
    await h.intake("IN-1", "加大按钮", ["按钮不小于 44px"]);
    await h.call("requirement_due");
    await h.call("requirement_sort", { id: "REQ-1", action: "develop" });
    await h.call("requirement_handover", {
      id: "REQ-1",
      summary: "按钮太小",
      changes: ["app.js：按钮尺寸"],
      tests: ["node app.js"],
      criteria: ["按钮不小于 44px"],
    });
    await h.call("requirement_due");
    // 总控派了活就结束这一轮去等回报；执行 Agent 做完回报，总控这才被叫醒、才第一次调用 requirement_due
    const executor = h.executorWorks("REQ-1");
    h.reply(executor, FINAL_REPORT);
    await new Promise((resolve) => setTimeout(resolve, 8)); // 回报先到，总控过了一会儿才醒
    const due = await h.call("requirement_due");
    expect(due).toContain("REQ-1：执行 Agent 做完了，进入验收");
    expect(due).toContain('参数 {"id":"REQ-1","kind":"acceptance"}');
    // 验收也一样：派出去之后总控不再查询，验收回报到了才醒
    const checker = h.acceptanceStarts("REQ-1");
    h.reply(checker, h.verdict(true, true));
    await new Promise((resolve) => setTimeout(resolve, 8));
    expect(await h.call("requirement_due")).toContain("等你验收");
    expect(h.store().get("REQ-1").status).toBe("verify");
  });

  it("dispatches in code: the coordinator only names the requirement; agent, model and isolated space come from the project config", async () => {
    const h = setup();
    h.store().collect([{ source: "手动输入", text: "按钮太小" }]);
    await h.intake("IN-1", "加大按钮", ["按钮不小于 44px"]);
    // 还没写移交文档就不能派
    expect(await h.call("requirement_dispatch", { id: "REQ-1" })).toContain("现在不该派执行");
    await h.call("requirement_due");
    await h.call("requirement_sort", { id: "REQ-1", action: "develop" });
    await h.call("requirement_handover", {
      id: "REQ-1",
      summary: "按钮太小",
      changes: ["app.js：按钮尺寸"],
      tests: ["node app.js"],
      criteria: ["按钮不小于 44px"],
    });
    expect(await h.call("requirement_due")).toContain('参数 {"id":"REQ-1"}');

    expect(await h.call("requirement_dispatch", { id: "REQ-1" })).toContain(
      "已为 REQ-1 派出执行 Agent",
    );
    expect(h.dispatched).toHaveLength(1);
    expect(h.dispatched[0]).toMatchObject({
      title: "REQ-1",
      agent: "执行者",
      worktree: { branch: "req/1-1", sourceBranch: "main" },
      replyMode: "auto",
      timeoutMs: 2_700_000,
      context: { sessionId: "coordinator", cwd: h.repo },
    });
    expect(h.dispatched[0]!.task.startsWith("REQ-1 执行任务")).toBe(true);
    // 项目没配模型：不传，用会话默认的
    expect(h.dispatched[0]!.model).toBeUndefined();
    // 派过一次就不能再派
    expect(await h.call("requirement_dispatch", { id: "REQ-1" })).toContain("刚派过了");
    expect(h.dispatched).toHaveLength(1);
    expect(await h.call("requirement_due")).toContain("执行 Agent 已开工");
    // 执行 Agent 还没回报：不能派验收
    expect(await h.call("requirement_dispatch", { id: "REQ-1", kind: "acceptance" })).toContain(
      "现在不该派验收",
    );

    // 执行回报之后：同一个工具派验收，不加隔离空间
    h.reply(h.store().get("REQ-1").exec!.sessionId!, FINAL_REPORT);
    expect(await h.call("requirement_due")).toContain('参数 {"id":"REQ-1","kind":"acceptance"}');
    await h.call("requirement_dispatch", { id: "REQ-1", kind: "acceptance" });
    expect(h.dispatched[1]).toMatchObject({
      title: "REQ-1",
      agent: "验收机器人",
      replyMode: "auto",
    });
    expect(h.dispatched[1]!.worktree).toBeUndefined();
    expect(h.dispatched[1]!.task.startsWith("REQ-1 验收检查")).toBe(true);
    // 派过一次就不能再派
    expect(await h.call("requirement_dispatch", { id: "REQ-1", kind: "acceptance" })).toContain(
      "刚派过验收了",
    );
    expect(h.dispatched).toHaveLength(2);
  });

  it("without the in-process entry the to-do falls back to the model calling session_delegate itself", async () => {
    const h = setup();
    delete globalApi.__piAgentChat;
    h.store().collect([{ source: "手动输入", text: "按钮太小" }]);
    await h.intake("IN-1", "加大按钮", ["按钮不小于 44px"]);
    await h.call("requirement_due");
    await h.call("requirement_sort", { id: "REQ-1", action: "develop" });
    await h.call("requirement_handover", {
      id: "REQ-1",
      summary: "按钮太小",
      changes: ["app.js：按钮尺寸"],
      tests: ["node app.js"],
      criteria: ["按钮不小于 44px"],
    });
    const due = await h.call("requirement_due");
    expect(due).toContain("用 session_delegate 派给执行 Agent");
    expect(due).toContain('worktree: {"branch":"req/1-1","sourceBranch":"main"}');
    expect(await h.call("requirement_dispatch", { id: "REQ-1" })).toContain(
      "没有 coordinator 的进程内入口",
    );
  });

  it("nudges an executor that ended without a report, and blocks after three", async () => {
    const h = setup();
    h.store().collect([{ source: "手动输入", text: "按钮太小" }]);
    await h.intake("IN-1", "加大按钮", ["按钮不小于 44px"]);
    await h.call("requirement_due");
    await h.call("requirement_sort", { id: "REQ-1", action: "develop" });
    await h.call("requirement_handover", {
      id: "REQ-1",
      summary: "按钮太小",
      changes: ["app.js：按钮尺寸"],
      tests: ["node app.js"],
      criteria: ["按钮不小于 44px"],
    });
    await h.call("requirement_due");
    const executor = h.executorWorks("REQ-1");
    await h.call("requirement_due");
    // 执行 Agent 这一轮结束了，但没按格式回报：app 给总控一条兜底回执
    const receipt = () =>
      h.reply(
        executor,
        "委派任务「REQ-1」已结束，但子会话没有主动回传最终结果。\n\n这是一条系统兜底回执，不代表任务成功或失败。",
      );

    receipt();
    const first = await h.call("requirement_due");
    expect(first).toContain("执行 Agent 结束了但没有回报");
    expect(reworkMessage(h.store(), h.store().get("REQ-1"))).toContain(
      "你上一轮结束了，但没有按要求回报",
    );
    expect(h.store().get("REQ-1").exec?.nudges).toBe(1);
    await h.call("requirement_rework", { id: "REQ-1" });

    // 催过之后补上了正式回报 → 正常进入验收
    h.reply(executor, REFINED_REPORT);
    expect(await h.call("requirement_due")).toContain("进入验收");
    expect(h.store().get("REQ-1").exec?.silentEnd).toBe(false);

    // 连续三次只结束不回报 → 卡住，不再催
    await h.check(h.verdict(false, false, ["没改"]));
    await h.call("requirement_rework", { id: "REQ-1" });
    for (const expected of [2, 3]) {
      receipt();
      await h.call("requirement_due");
      if (expected < 3) await h.call("requirement_rework", { id: "REQ-1" });
    }
    const r = h.store().get("REQ-1");
    expect(r.status).toBe("blocked");
    expect(r.blocked_reason).toContain("没有按要求回报");
    expect(r.exec?.nudges).toBe(3);
  });

  it("hands a merge conflict to the executor and merges once it is resolved", async () => {
    const h = setup();
    const { executor } = await h.toChecking("console.log(2) // feature\n");
    // 期间用户在主分支改了同一行
    writeFileSync(join(h.repo, "app.js"), "console.log(9) // user\n");
    git(h.repo, ["commit", "-qam", "user change"]);
    const due = await h.check(h.verdict(true, false));
    expect(due).toContain("和主分支有冲突");
    const r = h.store().get("REQ-1");
    expect(r.status).toBe("running");
    expect(r.phase).toBe("rework");
    expect(r.exec?.mergeConflict).toBe(true);
    // 主分支上没留半截合并，用户自己的改动还在
    expect(readFileSync(join(h.repo, "app.js"), "utf-8")).toBe("console.log(9) // user\n");
    expect(git(h.repo, ["status", "--porcelain"])).toBe("");
    await h.call("requirement_due");
    expect(reworkMessage(h.store(), h.store().get("REQ-1"))).toContain(
      "把主分支 main 合并进你的分支",
    );

    await h.call("requirement_rework", { id: "REQ-1" });
    const worktree = r.exec!.worktree!;
    // 这里要的是"冲突"（退出码 1）；带上 git 身份，并把 git 的话放进断言信息——CI 机器上环境不同时要能看出它为什么没冲突
    const attempt = spawnSync("git", ["merge", "main"], {
      cwd: worktree,
      encoding: "utf-8",
      env: GIT_ENV,
    });
    expect(attempt.status, `git merge main 说：${attempt.stderr}${attempt.stdout}`).toBe(1);
    writeFileSync(join(worktree, "app.js"), "console.log(9) // user + feature\n");
    git(worktree, ["add", "."]);
    git(worktree, ["commit", "-q", "-m", "resolve"]);
    h.reply(executor, REFINED_REPORT);
    await h.check(h.verdict(true, false));
    const done = h.store().get("REQ-1");
    expect(done.status).toBe("done");
    expect(done.exec?.mergeRetries).toBe(1);
    expect(readFileSync(join(h.repo, "app.js"), "utf-8")).toBe(
      "console.log(9) // user + feature\n",
    );
  });

  it("asks the acceptance bot again when its reply is unreadable, then blocks", async () => {
    const h = setup();
    await h.toChecking();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const due = await h.check("我觉得还行");
      if (attempt < 3) expect(due).toContain("回报读不懂");
    }
    const r = h.store().get("REQ-1");
    expect(r.status).toBe("blocked");
    expect(r.blocked_reason).toContain("回报读不懂");
  });

  it("lets the user reject, cancel and sort: merge into another requirement or drop", async () => {
    const h = setup();
    h.store().collect([
      { source: "手动输入", text: "不要这个了" },
      { source: "手动输入", text: "要那个" },
      { source: "手动输入", text: "是一件事" },
    ]);
    await h.intake("IN-1", "需求甲");
    await h.intake("IN-2", "需求乙");
    await h.intake("IN-3", "需求丙");
    await h.call("requirement_decide", { id: "REQ-1", decision: "cancel", note: "不要了" });
    expect(h.store().get("REQ-1").status).toBe("dropped");
    expect(await h.call("requirement_list")).not.toContain("需求甲");
    expect(await h.call("requirement_decide", { id: "REQ-9", decision: "accept" })).toContain(
      "找不到需求",
    );

    await h.call("requirement_due");
    expect(
      await h.call("requirement_sort", {
        id: "REQ-2",
        action: "merge",
        mergeInto: "REQ-3",
        note: "同一件事",
      }),
    ).toContain("已并入");
    expect(h.store().get("REQ-2").status).toBe("merged");
    expect(h.store().get("REQ-3").raw).toHaveLength(2);
    expect(await h.call("requirement_due")).toContain("[sort] REQ-3");
    expect(
      await h.call("requirement_sort", { id: "REQ-3", action: "drop", note: "不是需求" }),
    ).toContain("已丢弃");
    expect(await h.call("requirement_due")).toContain("没有要你动脑的");

    // 待定的需求被用户打回 → 回到返工
    const other = setup();
    const { executor } = await other.toChecking();
    await other.check(other.verdict(true, true));
    await other.call("requirement_decide", {
      id: "REQ-1",
      decision: "reject",
      note: "颜色不对，改成蓝色",
    });
    const due = await other.call("requirement_due");
    expect(due).toContain("按你的决定");
    expect(due).toContain('调用 requirement_rework，参数 {"id":"REQ-1"}');
    expect(reworkMessage(other.store(), other.store().get("REQ-1"))).toContain(
      "用户的原话：「颜色不对，改成蓝色」",
    );
    expect(other.store().get("REQ-1").exec?.sessionId).toBe(executor);
  });

  it("respects the parallel limit and the pull window", async () => {
    const h = setup();
    const config = join(h.repo, ".pi", "requirements.json");
    const writeConfig = (limits: Record<string, unknown>) =>
      writeFileSync(config, JSON.stringify({ limits }));
    writeConfig({ jobs: 2 });
    h.store().collect([
      { source: "手动输入", text: "一" },
      { source: "手动输入", text: "二" },
      { source: "手动输入", text: "三" },
    ]);
    for (const [index, title] of ["甲", "乙", "丙"].entries())
      await h.intake(`IN-${index + 1}`, title);
    const due = await h.call("requirement_due");
    expect(due.split("[sort]")).toHaveLength(3);
    expect(h.store().kanbanText()).toContain("进行中 2 · 额度 2/2");
    expect(h.store().kanbanText()).toContain("待计划 1");

    // 额度空出来才拉第三条；不在拉取时段就一条也不拉
    const [from, to] = new Date().getHours() < 12 ? ["22:00", "23:00"] : ["01:00", "02:00"];
    writeConfig({ jobs: 2, from, to });
    await h.call("requirement_decide", { id: "REQ-1", decision: "cancel" });
    await h.call("requirement_sort", { id: "REQ-2", action: "drop" });
    expect(await h.call("requirement_due")).not.toContain("已拉取");
    expect(h.store().get("REQ-3").status).toBe("queued");
    expect(await h.call("requirement_list")).toContain("现在不在时段内");
    writeConfig({ jobs: 2 });
    expect(await h.call("requirement_due")).toContain("REQ-3：已拉取");
  });

  it("assigns a session by hand when the task text lost its requirement number", async () => {
    const h = setup();
    h.store().collect([{ source: "手动输入", text: "按钮太小" }]);
    await h.intake("IN-1", "加大按钮", ["按钮不小于 44px"]);
    await h.call("requirement_due");
    await h.call("requirement_sort", { id: "REQ-1", action: "develop" });
    await h.call("requirement_handover", {
      id: "REQ-1",
      summary: "按钮太小",
      changes: ["app.js"],
      tests: ["node app.js"],
      criteria: ["按钮不小于 44px"],
    });
    // 模型把任务改写了一遍，需求编号丢了：流水线对不上号，待办还在
    const worktree = createIsolatedWorktree(h.repo, "req/1-1", "main");
    const executor = h.dispatch("执行者", "把按钮改大一点");
    expect(await h.call("requirement_due")).toContain('参数 {"id":"REQ-1"}');
    await h.call("requirement_assign", { id: "REQ-1", sessionId: executor, kind: "executor" });
    expect(await h.call("requirement_due")).toContain("没有要你动脑的");
    const r = h.store().get("REQ-1");
    expect(r.exec?.sessionId).toBe(executor);
    expect(r.exec?.worktree).toBe(worktree);
  });
});
