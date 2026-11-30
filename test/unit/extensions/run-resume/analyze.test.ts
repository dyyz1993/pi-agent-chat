/**
 * @vitest-environment node
 *
 * run-resume 的分支分析（纯函数）：上一轮是「正常收尾」还是「被中断」、是哪一种。
 * 用例直接对应 analyze.ts 头注释里的四条规则。
 */
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { analyzeBranch } from "../../../../extensions/run-resume/analyze.ts";

const T0 = Date.parse("2026-11-30T00:00:00.000Z");
let seq = 0;

function entry(partial: Record<string, unknown>): SessionEntry {
  seq += 1;
  return {
    id: `e${seq}`,
    parentId: null,
    timestamp: new Date(T0 + seq * 1000).toISOString(),
    ...partial,
  } as unknown as SessionEntry;
}

function reset(): void {
  seq = 0;
}

const user = (text = "do it") =>
  entry({
    type: "message",
    message: { role: "user", content: [{ type: "text", text }] },
  });

function assistant(
  options: {
    text?: string;
    stopReason?: string;
    toolCalls?: Array<{ id: string; name: string; arguments?: unknown }>;
    errorMessage?: string;
  } = {},
): SessionEntry {
  const content: Array<Record<string, unknown>> = [];
  if (options.text) content.push({ type: "text", text: options.text });
  for (const call of options.toolCalls ?? []) {
    content.push({
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: call.arguments ?? {},
    });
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

const toolResult = (toolCallId: string, isError = false) =>
  entry({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text: isError ? "Command aborted" : "ok" }],
      ...(isError ? { isError: true } : {}),
    },
  });

const settled = (outcome: string, errorDetail?: string) =>
  entry({
    type: "custom",
    customType: "run_resume_settled",
    data: { outcome, at: Date.now(), ...(errorDetail ? { errorDetail } : {}) },
  });

const started = () =>
  entry({ type: "custom", customType: "run_resume_started", data: { at: Date.now() } });

const marker = (trigger: "manual" | "auto") =>
  entry({
    type: "custom_message",
    customType: "run_resume",
    content: "[system notice] ...",
    display: true,
    details: { trigger, kind: "crash", toolCalls: [] },
  });

const otherCustom = () =>
  entry({ type: "custom", customType: "auto_session_title", data: { title: "t" } });

describe("run-resume analyzeBranch", () => {
  it("returns null for an empty session and for a session that never ran", () => {
    reset();
    expect(analyzeBranch([])).toBeNull();
    expect(analyzeBranch([otherCustom()])).toBeNull();
  });

  it("returns null when the last run completed", () => {
    reset();
    const branch = [user(), assistant({ text: "done" }), settled("completed"), otherCustom()];
    expect(analyzeBranch(branch)).toBeNull();
  });

  it("returns null for a legacy session whose last assistant message finished normally", () => {
    reset();
    expect(analyzeBranch([user(), assistant({ text: "done" })])).toBeNull();
  });

  it("reports an aborted run after the settled marker, with no dangling calls", () => {
    reset();
    const branch = [
      user(),
      assistant({ toolCalls: [{ id: "c1", name: "bash", arguments: { command: "sleep 40" } }] }),
      toolResult("c1", true),
      assistant({ stopReason: "aborted" }),
      settled("aborted"),
    ];
    const result = analyzeBranch(branch);
    expect(result).toMatchObject({ kind: "aborted", toolCalls: [], autoResumes: 0 });
    expect(result?.at).toBe(Date.parse(branch[4].timestamp));
  });

  it("reports a failed run with its error detail", () => {
    reset();
    const result = analyzeBranch([
      user(),
      assistant({ stopReason: "error" }),
      settled("error", "rate limited"),
    ]);
    expect(result).toMatchObject({ kind: "error", errorDetail: "rate limited", toolCalls: [] });
  });

  it("reports a crash while tools were executing and lists the calls without results", () => {
    reset();
    const branch = [
      user("first"),
      assistant({ text: "ok" }),
      settled("completed"),
      user("TOOLCALL2"),
      assistant({
        toolCalls: [
          { id: "a", name: "bash", arguments: { command: "sleep 40 && echo A" } },
          { id: "b", name: "bash", arguments: { command: "sleep 40 && echo B" } },
        ],
      }),
    ];
    const result = analyzeBranch(branch);
    expect(result).toMatchObject({
      kind: "crash",
      autoResumes: 0,
      toolCalls: [
        { id: "a", name: "bash", argsPreview: '{"command":"sleep 40 && echo A"}' },
        { id: "b", name: "bash", argsPreview: '{"command":"sleep 40 && echo B"}' },
      ],
    });
    expect(result?.at).toBe(Date.parse(branch[4].timestamp));
  });

  it("reports a crash when tools finished but the model never answered", () => {
    reset();
    const branch = [
      user(),
      assistant({ toolCalls: [{ id: "c1", name: "read" }] }),
      toolResult("c1"),
    ];
    const result = analyzeBranch(branch);
    expect(result).toMatchObject({ kind: "crash", toolCalls: [] });
    expect(result?.at).toBe(Date.parse(branch[2].timestamp));
  });

  it("reports a crash when the answer never started (leaf is the user message)", () => {
    reset();
    expect(analyzeBranch([user(), settled("completed"), user("again")])).toMatchObject({
      kind: "crash",
      toolCalls: [],
    });
  });

  it("reports a crash when a resume was requested but the run never produced anything", () => {
    reset();
    const result = analyzeBranch([user(), marker("auto")]);
    expect(result).toMatchObject({ kind: "crash", autoResumes: 1 });
  });

  it("counts consecutive automatic resumes and resets the count at a new user message", () => {
    reset();
    const twice = [
      user(),
      assistant({ toolCalls: [{ id: "a", name: "bash" }] }),
      marker("auto"),
      assistant({ toolCalls: [{ id: "b", name: "bash" }] }),
      marker("auto"),
    ];
    expect(analyzeBranch(twice)).toMatchObject({
      kind: "crash",
      autoResumes: 2,
      toolCalls: [{ id: "a" }, { id: "b" }],
    });
    reset();
    const manual = [
      user(),
      assistant({ toolCalls: [{ id: "a", name: "bash" }] }),
      marker("manual"),
    ];
    expect(analyzeBranch(manual)).toMatchObject({ kind: "crash", autoResumes: 0 });
    reset();
    const moved = [...twice, user("new question")];
    expect(analyzeBranch(moved)).toMatchObject({ kind: "crash", autoResumes: 0, toolCalls: [] });
  });

  it("keeps distinguishing aborted / error runs in legacy sessions (no settled markers)", () => {
    reset();
    expect(analyzeBranch([user(), assistant({ stopReason: "aborted" })])).toMatchObject({
      kind: "aborted",
    });
    reset();
    expect(
      analyzeBranch([user(), assistant({ stopReason: "error", errorMessage: "boom" })]),
    ).toMatchObject({ kind: "error", errorDetail: "boom" });
  });

  it("treats an aborted leaf as aborted even when its tool calls never got results", () => {
    reset();
    const branch = [
      user(),
      assistant({ toolCalls: [{ id: "c1", name: "bash" }], stopReason: "aborted" }),
    ];
    expect(analyzeBranch(branch)).toMatchObject({ kind: "aborted", toolCalls: [{ id: "c1" }] });
  });

  it("started-but-unsettled + aborted leaf = crash (the app died and upstream's shutdown aborted the run)", () => {
    // 2026-11-30 实测：SIGKILL app server → CLI 的 stdin 断开 → 上游 dispose 把这一轮正常中止、
    // 落 toolResult + assistant(aborted) 后直接退出，收尾条目写不上。没有开始条目时它和用户点停止无法区分。
    reset();
    const branch = [
      user(),
      started(),
      assistant({ toolCalls: [{ id: "c1", name: "bash" }] }),
      toolResult("c1", true),
      assistant({ stopReason: "aborted" }),
    ];
    expect(analyzeBranch(branch)).toMatchObject({ kind: "crash", toolCalls: [] });
    // shutdown 的中止文案不是"出错"，不带给模型 / 界面
    expect(analyzeBranch(branch)?.errorDetail).toBeUndefined();
  });

  it("a started marker never overrides the settled marker: user stop and app-initiated stop stay aborted", () => {
    reset();
    const stoppedByUser = [
      user(),
      started(),
      assistant({ toolCalls: [{ id: "c1", name: "bash" }] }),
      toolResult("c1", true),
      assistant({ stopReason: "aborted" }),
      settled("aborted"),
    ];
    expect(analyzeBranch(stoppedByUser)).toMatchObject({ kind: "aborted" });
    // 正常完成
    reset();
    expect(
      analyzeBranch([user(), started(), assistant({ text: "done" }), settled("completed")]),
    ).toBeNull();
    // 只看最后一次开始：上一轮的旧开始条目不影响之后已收尾的判定
    reset();
    expect(
      analyzeBranch([
        user(),
        started(),
        assistant({ text: "one" }),
        settled("completed"),
        user(),
        assistant({ text: "two" }),
        settled("completed"),
      ]),
    ).toBeNull();
  });

  it("other unsettled shapes stay crash with or without a started marker", () => {
    reset();
    expect(
      analyzeBranch([user(), started(), assistant({ toolCalls: [{ id: "c1", name: "bash" }] })]),
    ).toMatchObject({
      kind: "crash",
      toolCalls: [{ id: "c1" }],
    });
    reset();
    expect(analyzeBranch([user(), started()])).toMatchObject({ kind: "crash" });
    // 开了头、没收尾，但末尾是一条完整回答：只差 agent_settled 没落（进程在回答落盘后的瞬间死的，
    // 或收尾条目写失败）——从用户看这一轮已经做完，不当中断、不自动续跑
    reset();
    expect(analyzeBranch([user(), started(), assistant({ text: "a complete answer" })])).toBeNull();
  });

  it("an error leaf without a settled marker is still error (manual), never auto-resumed", () => {
    reset();
    expect(
      analyzeBranch([user(), started(), assistant({ stopReason: "error", errorMessage: "boom" })]),
    ).toMatchObject({
      kind: "error",
      errorDetail: "boom",
    });
  });

  it("ignores unrelated custom entries and system messages", () => {
    reset();
    const system = entry({ type: "message", message: { role: "system", content: [] } });
    const branch = [
      system,
      user(),
      otherCustom(),
      assistant({ text: "done" }),
      settled("completed"),
    ];
    expect(analyzeBranch([system, otherCustom()])).toBeNull();
    expect(analyzeBranch(branch)).toBeNull();
  });

  it("uses the fallback time when entries carry no timestamp", () => {
    reset();
    const branch = [user()] as Array<Record<string, unknown>>;
    delete branch[0].timestamp;
    expect(analyzeBranch(branch as unknown as SessionEntry[], { fallbackAt: 1234 })).toMatchObject({
      kind: "crash",
      at: 1234,
    });
    expect(analyzeBranch(branch as unknown as SessionEntry[], { fallbackAt: 1234 })?.at).toBe(1234);
    reset();
    expect(analyzeBranch([user()])).not.toHaveProperty("at", 1234);
  });

  it("truncates long argument previews", () => {
    reset();
    const long = "x".repeat(500);
    const result = analyzeBranch([
      user(),
      assistant({ toolCalls: [{ id: "c1", name: "bash", arguments: { command: long } }] }),
    ]);
    expect(result?.toolCalls[0]?.argsPreview.length).toBeLessThan(300);
    expect(result?.toolCalls[0]?.argsPreview.endsWith("…")).toBe(true);
  });
});
