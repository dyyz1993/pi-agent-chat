/**
 * @vitest-environment node
 *
 * CLI 事件累积（cli/lib/events.mjs）：把 agent.event 流拼成最终文本 / 工具状态 / 结果摘要。
 * 事件形状以 src/shared/agent/protocol/index.ts 与 pi-ai types 为准（增量字段名是 delta）。
 */
import { describe, expect, it } from "vitest";

import {
  applyEvent,
  createRunAccumulator,
  summarizeRun,
  summarizeToolOutput,
} from "../../../cli/lib/events.mjs";

const text = (t) => ({ type: "text", text: t });
const thinking = (t) => ({ type: "thinking", thinking: t });

function assistant(content, extra = {}) {
  return {
    role: "assistant",
    content,
    api: "mock",
    provider: "mock",
    model: "mock-1",
    stopReason: "stop",
    ...extra,
  };
}

describe("applyEvent · streaming text", () => {
  it("appends text_delta from assistantMessageEvent (field name is delta)", () => {
    const acc = createRunAccumulator();
    const acts = [
      applyEvent(acc, { type: "agent_start" }),
      applyEvent(acc, {
        type: "message_update",
        message: assistant([text("Hel")]),
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" },
      }),
      applyEvent(acc, {
        type: "message_update",
        message: assistant([text("Hello")]),
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" },
      }),
    ];
    expect(
      acts
        .flat()
        .filter((a) => a.kind === "text_delta")
        .map((a) => a.delta),
    ).toEqual(["Hel", "lo"]);
    expect(acc.text).toBe("Hello");
    expect(acc.started).toBe(true);
  });

  it("falls back to the cumulative message when no delta is given", () => {
    const acc = createRunAccumulator();
    applyEvent(acc, { type: "message_update", message: assistant([text("Hel")]) });
    const acts = applyEvent(acc, { type: "message_update", message: assistant([text("Hello")]) });
    expect(acts).toEqual([{ kind: "text_delta", delta: "lo" }]);
    expect(acc.text).toBe("Hello");
  });

  it("collects thinking separately and never leaks it into text", () => {
    const acc = createRunAccumulator();
    applyEvent(acc, {
      type: "message_update",
      message: assistant([thinking("hmm")]),
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" },
    });
    expect(acc.thinking).toBe("hmm");
    expect(acc.text).toBe("");
  });

  it("message_end is the source of truth: it corrects accumulated text and records stopReason", () => {
    const acc = createRunAccumulator();
    applyEvent(acc, {
      type: "message_update",
      message: assistant([text("Hel")]),
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" },
    });
    applyEvent(acc, {
      type: "message_end",
      message: assistant([text("Hello!")], { stopReason: "stop" }),
    });
    expect(acc.text).toBe("Hello!");
    expect(acc.stopReason).toBe("stop");
  });

  it("ignores non-assistant message events", () => {
    const acc = createRunAccumulator();
    const acts = applyEvent(acc, {
      type: "message_update",
      message: { role: "user", content: [text("x")] },
      assistantMessageEvent: { type: "text_delta", delta: "x" },
    });
    expect(acts).toEqual([]);
    expect(acc.text).toBe("");
  });
});

describe("applyEvent · tools", () => {
  it("tracks tool lifecycle and a one-line output summary", () => {
    const acc = createRunAccumulator();
    const start = applyEvent(acc, {
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "ls" },
    });
    applyEvent(acc, {
      type: "tool_execution_update",
      toolCallId: "t1",
      partialResult: { output: "a" },
    });
    const end = applyEvent(acc, {
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "bash",
      result: { content: [text("file-a\nfile-b")] },
      isError: false,
      durationMs: 42,
    });
    expect(start).toEqual([
      { kind: "tool_start", id: "t1", name: "bash", args: { command: "ls" } },
    ]);
    expect(end[0]).toMatchObject({
      kind: "tool_end",
      id: "t1",
      name: "bash",
      isError: false,
      durationMs: 42,
      output: "file-a",
    });
    expect(acc.toolOrder).toEqual(["t1"]);
    expect(acc.tools.get("t1").status).toBe("done");
  });

  it("tool_execution_end without a prior start still registers the tool", () => {
    const acc = createRunAccumulator();
    applyEvent(acc, {
      type: "tool_execution_end",
      toolCallId: "t9",
      toolName: "read",
      result: "ok",
      isError: true,
      durationMs: 3,
    });
    expect(acc.tools.get("t9")).toMatchObject({
      name: "read",
      status: "done",
      isError: true,
      output: "ok",
    });
  });

  it("keeps parallel tools in start order", () => {
    const acc = createRunAccumulator();
    applyEvent(acc, { type: "tool_execution_start", toolCallId: "a", toolName: "read", args: {} });
    applyEvent(acc, { type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: {} });
    applyEvent(acc, {
      type: "tool_execution_end",
      toolCallId: "b",
      toolName: "bash",
      result: "",
      isError: false,
    });
    applyEvent(acc, {
      type: "tool_execution_end",
      toolCallId: "a",
      toolName: "read",
      result: "",
      isError: false,
    });
    expect(acc.toolOrder).toEqual(["a", "b"]);
  });
});

describe("applyEvent · lifecycle and ui requests", () => {
  it("agent_end → agent_settled marks the run complete; aborted flag is captured", () => {
    const acc = createRunAccumulator();
    applyEvent(acc, {
      type: "agent_end",
      messages: [{ role: "assistant", content: [text("x")], stopReason: "aborted" }],
    });
    const acts = applyEvent(acc, { type: "agent_settled", aborted: true });
    expect(acts).toEqual([{ kind: "settled", aborted: true }]);
    expect(acc).toMatchObject({ ended: true, settled: true, aborted: true, stopReason: "aborted" });
  });

  it("extension_ui_request is surfaced as an action and remembered by its id field", () => {
    const acc = createRunAccumulator();
    const acts = applyEvent(acc, {
      type: "extension_ui_request",
      id: "r1",
      method: "select",
      title: "?",
    });
    expect(acts).toEqual([
      {
        kind: "ui_request",
        request: { type: "extension_ui_request", id: "r1", method: "select", title: "?" },
      },
    ]);
    expect(acc.uiRequests).toEqual(["r1"]);
    expect(
      applyEvent(acc, { type: "extension_ui_resolved", id: "r1", reason: "responded" }),
    ).toEqual([{ kind: "ui_resolved", id: "r1", reason: "responded" }]);
  });

  it("compaction / retry / extension errors become notes; unknown types are ignored", () => {
    const acc = createRunAccumulator();
    expect(applyEvent(acc, { type: "compaction_start", reason: "manual" })[0]).toMatchObject({
      kind: "note",
    });
    expect(
      applyEvent(acc, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000 })[0],
    ).toMatchObject({ kind: "note" });
    expect(applyEvent(acc, { type: "auto_retry_end", success: true })[0]).toMatchObject({
      kind: "note",
      text: "重试成功",
    });
    applyEvent(acc, { type: "extension_error", error: "boom" });
    expect(acc.notes).toEqual(["扩展错误：boom"]);
    expect(applyEvent(acc, { type: "something_new" })).toEqual([]);
    expect(applyEvent(acc, undefined)).toEqual([]);
  });
});

describe("summarizeRun", () => {
  it("reports outcome done for a settled run with text and tools", () => {
    const acc = createRunAccumulator();
    applyEvent(acc, { type: "agent_start" });
    applyEvent(acc, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
    applyEvent(acc, {
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "bash",
      result: "",
      isError: false,
      durationMs: 10,
    });
    applyEvent(acc, { type: "message_end", message: assistant([text("done")]) });
    applyEvent(acc, { type: "agent_settled", aborted: false });
    const summary = summarizeRun(acc);
    expect(summary).toMatchObject({
      outcome: "done",
      text: "done",
      stopReason: "stop",
      errorMessage: null,
      tools: [{ id: "t1", name: "bash", isError: false, durationMs: 10 }],
      uiRequests: [],
      notes: [],
    });
    expect(summary).not.toHaveProperty("thinking");
    expect(summarizeRun(acc, { includeThinking: true })).toHaveProperty("thinking", "");
  });

  it("outcome is error when stopReason is error or an errorMessage is present", () => {
    const a = createRunAccumulator();
    applyEvent(a, {
      type: "message_end",
      message: assistant([text("")], { stopReason: "error", errorMessage: "rate limited" }),
    });
    applyEvent(a, { type: "agent_settled", aborted: false });
    expect(summarizeRun(a)).toMatchObject({ outcome: "error", errorMessage: "rate limited" });

    const b = createRunAccumulator();
    applyEvent(b, {
      type: "agent_end",
      messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "x" }],
    });
    applyEvent(b, { type: "agent_settled", aborted: false });
    expect(summarizeRun(b).outcome).toBe("error");
  });

  it("outcome is aborted / length / unsettled accordingly", () => {
    const aborted = createRunAccumulator();
    applyEvent(aborted, { type: "agent_settled", aborted: true });
    expect(summarizeRun(aborted).outcome).toBe("aborted");

    const length = createRunAccumulator();
    applyEvent(length, {
      type: "message_end",
      message: assistant([text("cut")], { stopReason: "length" }),
    });
    applyEvent(length, { type: "agent_settled", aborted: false });
    expect(summarizeRun(length).outcome).toBe("length");

    expect(summarizeRun(createRunAccumulator()).outcome).toBe("unsettled");
  });
});

describe("summarizeToolOutput", () => {
  it("takes the first non-empty line and truncates at 120 chars", () => {
    expect(summarizeToolOutput(undefined)).toBe("");
    expect(summarizeToolOutput({ content: [text("\n  second line\nthird")] })).toBe("second line");
    expect(summarizeToolOutput("x".repeat(200)).length).toBe(121);
    expect(summarizeToolOutput({ foo: 1 })).toBe('{"foo":1}');
  });
});
