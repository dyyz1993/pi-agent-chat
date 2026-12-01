/**
 * @vitest-environment node
 *
 * loop-scheduler 扩展迁移测试。
 *
 * 来源：
 *  - fork test/suite/loop-scheduler-sync.test.ts（becomeScheduler settings-sync
 *    回归：预热进程 adopt 早于前端 persist，becomeScheduler 必须强制拿锁并从
 *    settings 补齐 jobs）——用 _compat/testing 工具包重写（内存桥替代 fork 的
 *    ChannelManager/ExtensionRunner；锁目录经 PI_CODING_AGENT_DIR 隔离，fork 是
 *    setContextDirFns 接管 getGlobalDataDir）；
 *  - 补充 channel CRUD / 工具 / settings 加载 / cron 校验的基本覆盖（fork 目录
 *    内没有针对本扩展的其他测试）。
 *
 * 单测全程 PI_WARM_STANDBY=1（fork 同款）：工厂不参与锁竞争、不启动心跳，
 * cron 触发延迟到下一分钟——不会在测试窗口内真实触发 sendUserMessage。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import loopSchedulerExtension, {
  abortableSleep,
} from "../../../../extensions/loop-scheduler/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

interface TestLoopConfig {
  id: string;
  name: string;
  enabled: boolean;
  cron: string;
  prompt: string;
  deliverAs: "followUp" | "steer";
}

function makeLoop(id: string): TestLoopConfig {
  return {
    id,
    name: `loop-${id}`,
    enabled: true,
    cron: "* * * * *",
    prompt: "test prompt",
    deliverAs: "followUp",
  };
}

let runtime: ExtensionTestRuntime | undefined;
let agentDirRoot: string | undefined;
let settingsState: Record<string, unknown>;
let savedWarmStandby: string | undefined;
let savedAgentDir: string | undefined;

function lockPath(): string {
  return path.join(
    agentDirRoot!,
    "agent",
    "extensions-data",
    "loop-scheduler",
    "loop-scheduler.lock",
  );
}

/** Pre-write a fresh lock held by a foreign pid — simulates a zombie/other CLI process heartbeating the scheduler lease. */
function writeForeignLock(): void {
  const lockDir = path.dirname(lockPath());
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(lockPath(), JSON.stringify({ pid: 999999, ts: Date.now() }));
}

function setup(): ExtensionTestRuntime {
  runtime = createExtensionTestRuntime({ settings: settingsState });
  loopSchedulerExtension(runtime.pi);
  return runtime;
}

async function callChannel(
  rt: ExtensionTestRuntime,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return (await rt.host!.call("loop-scheduler", method, params, 5_000)) as Record<string, unknown>;
}

/** fork 的 settings 读取是 live getter；fake pi 返回 runtime.settings（同一对象），
 *  这里就地改写（重新赋值外层变量不会生效）。 */
function updateSettings(rt: ExtensionTestRuntime, loopScheduler: unknown): void {
  Object.assign(rt.settings, { loopScheduler });
}

beforeEach(() => {
  savedWarmStandby = process.env.PI_WARM_STANDBY;
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  // 模拟预热池进程：init 时不抢锁（fork 同款）；锁竞争推迟到 becomeScheduler——
  // 正是生产上 "adopt 早于 persist" 的问题路径。
  process.env.PI_WARM_STANDBY = "1";
  agentDirRoot = mkdtempSync(path.join(tmpdir(), "pi-loop-scheduler-test-"));
  mkdirSync(path.join(agentDirRoot, "agent"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = path.join(agentDirRoot, "agent");
  settingsState = {};
});

afterEach(async () => {
  // 停掉可能的心跳/任务（fork afterEach 同款 session_shutdown）
  if (runtime) {
    try {
      await runtime.emit("session_shutdown", { type: "session_shutdown" });
    } catch {
      // already shut down
    }
  }
  runtime?.cleanup();
  runtime = undefined;
  if (savedWarmStandby === undefined) delete process.env.PI_WARM_STANDBY;
  else process.env.PI_WARM_STANDBY = savedWarmStandby;
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (agentDirRoot) {
    rmSync(agentDirRoot, { recursive: true, force: true });
    agentDirRoot = undefined;
  }
});

describe("loop-scheduler registration", () => {
  it("registers the loop-scheduler channel, loop_manage tool and /loops command", async () => {
    const rt = setup();
    await rt.host!.waitForFrame((frame) => frame.t === "hello", 2_000, "hello");
    expect(rt.host!.channels.has("loop-scheduler")).toBe(true);
    expect(rt.tools.has("loop_manage")).toBe(true);
    expect(rt.commands.has("loops")).toBe(true);
  });

  it("list/getStatus shapes match the fork contract (empty state)", async () => {
    const rt = setup();
    const list = await callChannel(rt, "list");
    expect(list.loops).toEqual([]);
    expect(list.isScheduler).toBe(false);

    const status = await callChannel(rt, "getStatus");
    expect(status.type).toBe("status");
    expect(status.loops).toEqual([]);
  });

  it("create → list 可见；toggle 停止；update 改 cron；remove 删除；非法 cron 拒绝", async () => {
    const rt = setup();

    const created = await callChannel(rt, "create", {
      name: "每天跑测试",
      cron: "0 9 * * *",
      prompt: "运行项目测试",
    });
    expect(created.ok).toBe(true);
    expect(created.id).toBeTypeOf("string");

    const list = await callChannel(rt, "list");
    expect((list.loops as Array<{ id: string }>).map((l) => l.id)).toEqual([created.id]);

    // 非 scheduler（PI_WARM_STANDBY=1）时 create 记录配置但不启动 cron
    const status = await callChannel(rt, "getStatus");
    expect((status.loops as Array<{ isRunning: boolean }>)[0]!.isRunning).toBe(false);

    const toggled = await callChannel(rt, "toggle", { id: created.id, enabled: false });
    expect(toggled.ok).toBe(true);
    const afterToggle = await callChannel(rt, "getStatus");
    expect((afterToggle.loops as Array<{ isRunning: boolean }>)[0]!.isRunning).toBe(false);

    const updated = await callChannel(rt, "update", { id: created.id, cron: "*/5 * * * *" });
    expect(updated.ok).toBe(true);
    const afterUpdate = await callChannel(rt, "list");
    expect((afterUpdate.loops as Array<{ cron: string }>)[0]!.cron).toBe("*/5 * * * *");

    const removed = await callChannel(rt, "remove", { id: created.id });
    expect(removed.ok).toBe(true);
    const afterRemove = await callChannel(rt, "list");
    expect(afterRemove.loops).toEqual([]);

    const invalid = await callChannel(rt, "create", {
      name: "bad",
      cron: "not-a-cron",
      prompt: "x",
    });
    expect(invalid.ok).toBe(false);
    expect(String(invalid.error)).toContain("无效的 cron 表达式");

    const missing = await callChannel(rt, "toggle", { id: "loop-nope", enabled: true });
    expect(missing.ok).toBe(false);
    expect(String(missing.error)).toContain("Loop not found");
  });

  it("session_start loads loops from pi.getSettings() and becomes visible over the channel", async () => {
    const loop = makeLoop("loop-1");
    const rt = setup();
    updateSettings(rt, { loops: [loop] });

    await rt.emit("session_start", { type: "session_start", reason: "startup" });

    const list = await callChannel(rt, "list");
    expect(list.loops as Array<{ id: string; enabled: boolean }>).toEqual([
      { ...loop, enabled: true },
    ]);
  });

  it("loop_manage tool: create/list/toggle/remove round trip", async () => {
    const rt = setup();

    const create = (await rt.callTool("loop_manage", {
      action: "create",
      name: "工具建的任务",
      cron: "0 12 * * *",
      prompt: "午间检查",
    })) as { content: Array<{ text: string }>; details: { ok: boolean; id: string } };
    expect(create.details.ok).toBe(true);
    expect(create.content[0]!.text).toContain("已创建定时任务");

    const list = (await rt.callTool("loop_manage", { action: "list" })) as {
      details: { loops: Array<{ id: string; name: string; cron: string }> };
    };
    expect(list.details.loops).toHaveLength(1);
    expect(list.details.loops[0]!.cron).toBe("0 12 * * *");

    const badCron = (await rt.callTool("loop_manage", {
      action: "create",
      name: "bad",
      cron: "99 99 * * *",
      prompt: "x",
    })) as { details: { ok: boolean; error?: string } };
    expect(badCron.details.ok).toBe(false);
    expect(badCron.details.error).toBe("invalid cron");

    const toggled = (await rt.callTool("loop_manage", {
      action: "toggle",
      id: create.details.id,
      enabled: false,
    })) as { details: { ok: boolean } };
    expect(toggled.details.ok).toBe(true);

    const removed = (await rt.callTool("loop_manage", {
      action: "remove",
      id: create.details.id,
    })) as { details: { ok: boolean } };
    expect(removed.details.ok).toBe(true);

    const empty = (await rt.callTool("loop_manage", { action: "list" })) as {
      details: { loops: unknown[] };
    };
    expect(empty.details.loops).toHaveLength(0);
  });

  it("/loops 命令经 ctx.ui.notify 输出状态（fork 返回 {text} 的上游等价物）", async () => {
    const rt = setup();
    updateSettings(rt, { loops: [makeLoop("loop-1")] });
    await rt.emit("session_start", { type: "session_start", reason: "startup" });
    const ctx = rt.createContext();

    await rt.callCommand("loops", "", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    const message = ctx.ui.notify.mock.calls[0]![0] as string;
    expect(message).toContain("loop-1");
    expect(message).toContain("cron: * * * * *");

    // 空状态提示
    const rt2 = setup();
    updateSettings(rt2, { loops: [] });
    await rt2.emit("session_start", { type: "session_start", reason: "startup" });
    const ctx2 = rt2.createContext();
    await rt2.callCommand("loops", "", ctx2);
    expect(ctx2.ui.notify.mock.calls[0]![0]).toContain("暂无定时任务");
  });
});

describe("loop-scheduler becomeScheduler settings sync (fork 回归)", () => {
  it("becomeScheduler syncs loops from settings when jobs map was empty (adopt-before-persist)", async () => {
    writeForeignLock();
    const rt = setup();
    await rt.emit("session_start", { type: "session_start", reason: "startup" });

    // settings empty at session_start → jobs empty
    const statusBefore = await callChannel(rt, "getStatus");
    expect(statusBefore.loops).toEqual([]);

    // frontend persists the loop AFTER our session_start already ran
    const loopA = makeLoop("loop-a");
    updateSettings(rt, { loops: [loopA] });

    // becomeScheduler must force-acquire the lock and sync from settings
    const become = await callChannel(rt, "becomeScheduler");
    expect(become.ok).toBe(true);

    const status = await callChannel(rt, "getStatus");
    const loops = status.loops as Array<{ id: string; isRunning: boolean; nextRun: number | null }>;
    expect(loops).toHaveLength(1);
    expect(loops[0]!.id).toBe("loop-a");
    expect(loops[0]!.isRunning).toBe(true);
    expect(loops[0]!.nextRun).not.toBeNull();

    const list = await callChannel(rt, "list");
    expect(list.isScheduler).toBe(true);

    // 锁文件已归本进程
    const lock = JSON.parse(
      await import("node:fs").then((fs) => fs.readFileSync(lockPath(), "utf-8")),
    ) as {
      pid: number;
    };
    expect(lock.pid).toBe(process.pid);
  });

  it("context hook appends a read-only summary of the running loops (never injected by the fork)", async () => {
    writeForeignLock();
    const rt = setup();
    updateSettings(rt, {
      loops: [makeLoop("loop-ctx"), { ...makeLoop("loop-paused"), enabled: false }],
    });
    await rt.emit("session_start", { type: "session_start", reason: "startup" });
    await callChannel(rt, "becomeScheduler");

    const base = [
      { role: "user", content: "hello", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
    ];
    const results = (await rt.emit("context", { type: "context", messages: base })) as Array<
      | {
          messages: unknown[];
        }
      | undefined
    >;
    expect(results).toHaveLength(1);
    const messages = results[0]!.messages;
    // 原消息原样保留，摘要只追加在末尾
    expect(messages.slice(0, 2)).toEqual(base);
    expect(messages).toHaveLength(3);
    const appended = messages[2] as {
      role: string;
      content: Array<{ type: string; text: string }>;
    };
    expect(appended.role).toBe("user");
    const text = appended.content[0]!.text;
    expect(text).toContain("1 个活跃定时任务");
    expect(text).toContain("loop-ctx");
    // 已暂停的 loop 不计入
    expect(text).not.toContain("loop-paused");
  });

  it("context hook leaves the messages untouched when no loop is running", async () => {
    const rt = setup();
    updateSettings(rt, { loops: [makeLoop("loop-idle")] });
    await rt.emit("session_start", { type: "session_start", reason: "startup" });
    // 非 scheduler（PI_WARM_STANDBY=1）：loop 已记录但没有运行中的任务
    const base = [{ role: "user", content: "hello", timestamp: 1 }];
    const results = (await rt.emit("context", { type: "context", messages: base })) as Array<
      { messages: unknown[] } | undefined
    >;
    expect(results[0]).toBeUndefined();
  });

  it("abortableSleep：远于 24.8 天的延时不会因 setTimeout 溢出而立即醒来；中途 abort 立即返回", async () => {
    // Node 把 > 2^31-1 ms 的单次延时当成 1ms：fork 里就是这个写法
    const controller = new AbortController();
    let woke = false;
    const far = abortableSleep(3_000_000_000, controller.signal).then(() => {
      woke = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(woke).toBe(false);

    controller.abort();
    await far;
    expect(woke).toBe(true);

    // 短延时照常到点
    const started = Date.now();
    await abortableSleep(25, new AbortController().signal);
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);

    // 已 abort 的 signal 立即返回、不挂定时器
    const aborted = new AbortController();
    aborted.abort();
    const spy = vi.spyOn(globalThis, "setTimeout");
    await abortableSleep(60_000, aborted.signal);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("远期 cron（下次触发在 24.8 天以后）不会空转刷 prompt（fork 回归）", async () => {
    writeForeignLock();
    const rt = setup();
    await rt.emit("session_start", { type: "session_start", reason: "startup" });
    const become = await callChannel(rt, "becomeScheduler");
    expect(become.ok).toBe(true);

    // 闰日 2 月 29 日：到点时间距今至少两年，远超单次 setTimeout 上限。
    // 别用"每年 1 月 1 日"——那是个定时炸弹：临近年底时"下次触发 > 现在 + 30 天"的断言会翻红
    // （2026-12-02 本机先红，UTC 的 CI 从 2026-12-02 00:00Z 起必红）
    const created = await callChannel(rt, "create", {
      name: "leap-day-loop",
      cron: "0 0 29 2 *",
      prompt: "must not be sent now",
    });
    expect(created.ok).toBe(true);

    // fork 写法下这里 100ms 内 runCount 已经涨了好几次；修复后必须一次都没触发
    await new Promise((resolve) => setTimeout(resolve, 300));
    const status = await callChannel(rt, "getStatus");
    const entry = (
      status.loops as Array<{ isRunning: boolean; runCount: number; nextRun: number }>
    )[0]!;
    expect(entry.isRunning).toBe(true);
    expect(entry.runCount).toBe(0);
    expect(entry.nextRun).toBeGreaterThan(Date.now() + 30 * 24 * 3_600_000);
    expect(rt.sendUserMessage).not.toHaveBeenCalled();

    const removed = await callChannel(rt, "remove", { id: created.id });
    expect(removed.ok).toBe(true);
  });

  it("becomeScheduler does not duplicate loops already in jobs (additive sync)", async () => {
    writeForeignLock();
    const rt = setup();
    await rt.emit("session_start", { type: "session_start", reason: "startup" });

    // create while NOT scheduler → recorded but unscheduled
    const loopB = makeLoop("loop-b");
    const created = await callChannel(rt, "create", {
      name: loopB.name,
      cron: loopB.cron,
      prompt: loopB.prompt,
      deliverAs: loopB.deliverAs,
    });
    expect(created.ok).toBe(true);

    // frontend persists; settings now contain the same loop
    updateSettings(rt, { loops: [{ ...loopB, id: created.id as string }] });

    const become = await callChannel(rt, "becomeScheduler");
    expect(become.ok).toBe(true);

    const status = await callChannel(rt, "getStatus");
    const loops = status.loops as Array<{ id: string; isRunning: boolean }>;
    expect(loops).toHaveLength(1);
    expect(loops[0]!.id).toBe(created.id);
    expect(loops[0]!.isRunning).toBe(true);
  });
});
