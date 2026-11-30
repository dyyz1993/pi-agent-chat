/**
 * @vitest-environment node
 *
 * run-resume 扩展：事件接线（running 状态、收尾条目）+ `resume` channel 的三个方法。
 * 不起 CLI 进程：会话分支由测试直接喂给假 sessionManager。
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import runResume from "../../../../extensions/run-resume/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;
let branch: SessionEntry[] = [];

const HOUR = 60 * 60 * 1000;

function entry(partial: Record<string, unknown>, ageMs = 0): SessionEntry {
  return {
    id: `e${Math.random().toString(36).slice(2, 8)}`,
    parentId: null,
    timestamp: new Date(Date.now() - ageMs).toISOString(),
    ...partial,
  } as unknown as SessionEntry;
}

const user = (text = "TOOLCALL please run the slow job") =>
  entry({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });

function assistant(options: {
  stopReason?: string;
  toolCalls?: string[];
  errorMessage?: string;
}): SessionEntry {
  const content: Array<Record<string, unknown>> = [];
  for (const id of options.toolCalls ?? []) {
    content.push({ type: "toolCall", id, name: "bash", arguments: { command: "sleep 40" } });
  }
  return entry({
    type: "message",
    message: {
      role: "assistant",
      content,
      stopReason: options.stopReason ?? (options.toolCalls ? "toolUse" : "stop"),
      ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    },
  });
}

const toolResult = (toolCallId: string) =>
  entry({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text: "aborted" }],
      isError: true,
    },
  });

const settledEntry = (outcome: string, errorDetail?: string) =>
  entry({
    type: "custom",
    customType: "run_resume_settled",
    data: { outcome, at: Date.now(), ...(errorDetail ? { errorDetail } : {}) },
  });

const startedEntry = () =>
  entry({ type: "custom", customType: "run_resume_started", data: { at: Date.now() } });

const autoMarker = (ageMs = 0) =>
  entry(
    {
      type: "custom_message",
      customType: "run_resume",
      content: "[system notice] ...",
      display: true,
      details: { trigger: "auto", kind: "crash", toolCalls: [] },
    },
    ageMs,
  );

/** 一个 sessionManager 读取 `branch` 的 ctx；`getBranchThrows` 用来测处理器出错。 */
function ctxWith(
  entries: SessionEntry[],
  options: { getBranchThrows?: boolean } = {},
): ExtensionContext {
  branch = entries;
  return runtime!.createContext({
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionDir: () => "/tmp/test-session-dir",
      getSessionFile: () => undefined,
      getSessionName: () => undefined,
      getEntries: () => branch,
      getLeafId: () => branch.at(-1)?.id ?? null,
      getBranch: () => {
        if (options.getBranchThrows) throw new Error("boom");
        return branch;
      },
    },
  });
}

function setup(settings: Record<string, unknown> = {}): ExtensionTestRuntime {
  runtime = createExtensionTestRuntime({ settings });
  branch = [];
  runResume(runtime.pi);
  return runtime;
}

/** 宿主 call：桥的回包是 `{ ...结果, invokeId }`，断言前去掉 invokeId。 */
async function call(
  method: "status" | "continue" | "autoResume",
): Promise<Record<string, unknown>> {
  const raw = (await runtime!.host!.call("resume", method, {})) as Record<string, unknown>;
  delete raw.invokeId;
  return raw;
}

/** 一个「工具执行中被杀」的会话：用户消息 → 带 toolCall 的助手消息，没有结果。 */
const crashedBranch = (ageMs = 0): SessionEntry[] =>
  [user(), assistant({ toolCalls: ["c1"] })].map(
    (item) =>
      (ageMs > 0
        ? { ...item, timestamp: new Date(Date.now() - ageMs).toISOString() }
        : item) as SessionEntry,
  );

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
});

describe("run-resume extension", () => {
  it("registers the resume channel over the bridge", () => {
    const rt = setup();
    expect(rt.host!.channels.has("resume")).toBe(true);
  });

  it("answers status with no_session before any session event arrived", async () => {
    setup();
    expect(await call("status")).toEqual({
      supported: true,
      canContinue: false,
      interrupted: null,
      reason: "no_session",
    });
  });

  it("reports a crash left by a dead process and resumes it with a visible notice", async () => {
    const rt = setup();
    await rt.emit("session_start", { reason: "startup" }, ctxWith(crashedBranch()));

    const status = (await call("status")) as Record<string, unknown>;
    expect(status).toMatchObject({
      supported: true,
      canContinue: true,
      interrupted: { kind: "crash", toolCalls: [{ id: "c1", name: "bash" }], autoResumes: 0 },
    });
    expect((status.interrupted as { at: number }).at).toBeGreaterThan(0);

    expect(await call("continue")).toEqual({ started: true });
    expect(rt.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = rt.sendMessage.mock.calls[0] as [
      { customType: string; display: boolean; content: string; details: Record<string, unknown> },
      { triggerTurn?: boolean },
    ];
    expect(message.customType).toBe("run_resume");
    expect(message.display).toBe(true);
    expect(message.details).toMatchObject({ trigger: "manual", kind: "crash" });
    expect(message.content).toContain("MAY have run partially");
    expect(message.content).toContain("bash(");
    expect(options).toEqual({ triggerTurn: true });

    // 界面的「已继续」胶囊读的是普通 custom 条目（上游不把 custom_message 投影给界面）：
    // 先写条目、再发标记，胶囊才排在续跑的回答之前
    const [noticeCall] = rt.appendEntry.mock.calls.filter((args) => args[0] === "run_resume");
    expect(noticeCall?.[1]).toEqual(message.details);
    const noticeOrder = rt.appendEntry.mock.invocationCallOrder[
      rt.appendEntry.mock.calls.findIndex((args) => args[0] === "run_resume")
    ];
    expect(noticeOrder).toBeLessThan(rt.sendMessage.mock.invocationCallOrder[0]);

    // 续跑已发起：这一轮算在跑，重复的 continue / autoResume 不会再拉起
    expect(await call("status")).toMatchObject({ canContinue: false, reason: "busy" });
    expect(await call("continue")).toEqual({ started: false, reason: "busy" });
    expect(await call("autoResume")).toEqual({ started: false, reason: "busy" });
    expect(rt.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("writes a completed settled entry and clears the resume state when the run finishes", async () => {
    const rt = setup();
    await rt.emit("session_start", { reason: "startup" }, ctxWith(crashedBranch()));
    await call("continue");

    const ctx = ctxWith([...crashedBranch(), autoMarker(), assistant({ stopReason: "stop" })]);
    await rt.emit("agent_start", {}, ctx);
    expect(await call("status")).toMatchObject({ canContinue: false, reason: "busy" });
    await rt.emit("agent_settled", { aborted: false }, ctx);

    expect(rt.appendEntry).toHaveBeenCalledWith(
      "run_resume_settled",
      expect.objectContaining({ outcome: "completed", at: expect.any(Number) }),
    );
    const after = [...branch, settledEntry("completed")];
    await rt.emit("session_start", { reason: "startup" }, ctxWith(after));
    expect(await call("status")).toMatchObject({ canContinue: false, interrupted: null });
    expect(await call("continue")).toEqual({ started: false, reason: "not_interrupted" });
  });

  it("records a user stop as aborted and leaves it to the continue button", async () => {
    const rt = setup();
    const ctx = ctxWith([user()]);
    await rt.emit("session_start", { reason: "startup" }, ctx);
    await rt.emit("agent_start", {}, ctx);
    await rt.emit("agent_settled", { aborted: true }, ctx);

    expect(rt.appendEntry).toHaveBeenCalledWith(
      "run_resume_settled",
      expect.objectContaining({ outcome: "aborted" }),
    );

    const stopped = [...branch, settledEntry("aborted")];
    await rt.emit("session_start", { reason: "startup" }, ctxWith(stopped));
    expect(await call("status")).toMatchObject({
      canContinue: true,
      interrupted: { kind: "aborted" },
    });
    expect(await call("autoResume")).toEqual({ started: false, reason: "manual_only" });

    expect(await call("continue")).toEqual({ started: true });
    const [message] = rt.sendMessage.mock.calls[0] as [
      { content: string; details: { trigger: string } },
    ];
    expect(message.content).toContain("The user stopped the previous run");
    expect(message.details.trigger).toBe("manual");
  });

  it("writes a started entry on agent_start, so an app death (shutdown-abort without settle) is a crash that auto-resumes", async () => {
    // 2026-11-30 实测：SIGKILL 整个 app server → CLI 的 stdin 断开 → 上游 shutdown 把正在跑的一轮
    // 正常中止（落 toolResult + assistant(aborted)）后直接退出，收尾条目写不上。
    const rt = setup();
    const ctx = ctxWith([user()]);
    await rt.emit("session_start", { reason: "startup" }, ctx);
    await rt.emit("agent_start", {}, ctx);
    expect(rt.appendEntry).toHaveBeenCalledWith(
      "run_resume_started",
      expect.objectContaining({ at: expect.any(Number) }),
    );

    const appDied = [
      user(),
      startedEntry(),
      assistant({ toolCalls: [{ id: "c1", name: "bash" }] }),
      toolResult("c1"),
      assistant({ stopReason: "aborted" }),
    ];
    await rt.emit("session_start", { reason: "startup" }, ctxWith(appDied));
    expect(await call("status")).toMatchObject({
      canContinue: true,
      interrupted: { kind: "crash" },
    });

    expect(await call("autoResume")).toEqual({ started: true });
    const [message] = rt.sendMessage.mock.calls[0] as [
      { content: string; details: { trigger: string; kind: string } },
    ];
    expect(message.details).toMatchObject({ trigger: "auto", kind: "crash" });
    expect(message.content).toContain("the agent process died");
    expect(message.content).not.toContain("This operation was aborted");
  });

  it("records a failed run with its error detail", async () => {
    const rt = setup();
    const ctx = ctxWith([
      user(),
      assistant({ stopReason: "error", errorMessage: "rate limited (429)" }),
    ]);
    await rt.emit("session_start", { reason: "startup" }, ctx);
    await rt.emit("agent_start", {}, ctx);
    await rt.emit("agent_before_settle", { outcome: "error" }, ctx);
    await rt.emit("agent_settled", { aborted: false }, ctx);

    expect(rt.appendEntry).toHaveBeenCalledWith(
      "run_resume_settled",
      expect.objectContaining({ outcome: "error", errorDetail: "rate limited (429)" }),
    );

    const failed = [...branch, settledEntry("error", "rate limited (429)")];
    await rt.emit("session_start", { reason: "startup" }, ctxWith(failed));
    expect(await call("status")).toMatchObject({
      canContinue: true,
      interrupted: { kind: "error", errorDetail: "rate limited (429)" },
    });
    expect(await call("autoResume")).toEqual({ started: false, reason: "manual_only" });
    await call("continue");
    const [message] = rt.sendMessage.mock.calls[0] as [
      { content: string; details: { trigger: string } },
    ];
    expect(message.content).toContain("rate limited (429)");
  });

  it("auto-resumes a fresh crash once, marking the trigger as auto", async () => {
    const rt = setup();
    await rt.emit("session_start", { reason: "startup" }, ctxWith(crashedBranch()));

    expect(await call("autoResume")).toEqual({ started: true });
    const [message] = rt.sendMessage.mock.calls[0] as [
      { content: string; details: { trigger: string } },
    ];
    expect(message.details.trigger).toBe("auto");
    expect(message.content).toContain("MAY have run partially");
    expect(await call("autoResume")).toEqual({ started: false, reason: "busy" });
  });

  it("refuses to auto-resume when disabled, too old, or over the attempt limit", async () => {
    const off = setup({ runResume: { auto: false } });
    await off.emit("session_start", { reason: "startup" }, ctxWith(crashedBranch()));
    expect(await call("autoResume")).toEqual({ started: false, reason: "disabled" });
    expect(await call("continue")).toEqual({ started: true });
    off.cleanup();

    const old = setup();
    await old.emit("session_start", { reason: "startup" }, ctxWith(crashedBranch(25 * HOUR)));
    expect(await call("autoResume")).toEqual({ started: false, reason: "window_elapsed" });
    // 手动续跑不受时间窗限制
    expect(await call("continue")).toEqual({ started: true });
    old.cleanup();

    const exhausted = setup();
    await exhausted.emit(
      "session_start",
      { reason: "startup" },
      ctxWith([user(), autoMarker(), autoMarker(), autoMarker(), assistant({ toolCalls: ["c9"] })]),
    );
    expect(await call("autoResume")).toEqual({ started: false, reason: "max_auto_resumes" });
    expect(await call("continue")).toEqual({ started: true });
  });

  it("degrades to explicit answers when the session cannot be read", async () => {
    setup();
    await runtime!.emit(
      "session_start",
      { reason: "startup" },
      ctxWith([], { getBranchThrows: true }),
    );
    // 读不到分支 = 不知道有没有中断：不声称可续跑，也不抛错让宿主等到超时
    expect(await call("status")).toEqual({
      supported: true,
      canContinue: false,
      interrupted: null,
      reason: "not_interrupted",
    });
    expect(await call("continue")).toEqual({ started: false, reason: "not_interrupted" });
    expect(await call("autoResume")).toEqual({ started: false, reason: "not_interrupted" });
  });

  it("does not register the channel when the bridge is unavailable", () => {
    const rt = createExtensionTestRuntime({ bridge: false });
    try {
      expect(() => runResume(rt.pi)).not.toThrow();
      expect(rt.host).toBeNull();
    } finally {
      rt.cleanup();
    }
  });
});
