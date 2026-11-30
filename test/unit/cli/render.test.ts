/**
 * @vitest-environment node
 *
 * 渲染层（cli/lib/render.mjs）：人读模式正文走 stdout、其余走 stderr；--json 每行一个合法 JSON。
 */
import { describe, expect, it } from "vitest";

import { createRenderer, fmtMs } from "../../../cli/lib/render.mjs";

function sink() {
  const chunks: string[] = [];
  return {
    write: (text: string) => {
      chunks.push(text);
      return true;
    },
    text: () => chunks.join(""),
  };
}

const summary = (extra: Record<string, unknown> = {}) => ({
  outcome: "done",
  text: "Hello",
  stopReason: "stop",
  errorMessage: null,
  tools: [
    { id: "t1", name: "bash", isError: false, durationMs: 1200 },
    { id: "t2", name: "read", isError: true, durationMs: 3 },
  ],
  uiRequests: [],
  notes: [],
  ...extra,
});

describe("human mode", () => {
  it("answer text goes to stdout; tool lines, notes, the result line go to stderr", () => {
    const out = sink();
    const err = sink();
    const r = createRenderer({ out, err });
    r.action({ kind: "start" });
    r.action({ kind: "text_delta", delta: "Hel" });
    r.action({ kind: "text_delta", delta: "lo\n" });
    r.action({ kind: "tool_start", name: "bash", args: { command: "ls -la" } });
    r.action({
      kind: "tool_end",
      name: "bash",
      isError: false,
      durationMs: 1200,
      output: "file-a",
    });
    r.action({ kind: "tool_end", name: "read", isError: true, durationMs: 3, output: "" });
    r.action({ kind: "note", text: "压缩中" });
    r.action({ kind: "settled", aborted: false });
    r.result(summary());
    // 正文后空一行再出结果行
    expect(out.text()).toBe("Hello\n\n");
    expect(err.text()).toBe(
      [
        '⚙ bash {"command":"ls -la"}',
        "✓ bash (1.2s) — file-a",
        "✗ read (3ms)",
        "· 压缩中",
        "— 完成",
        "  工具 2 次（1 次失败）",
        "",
      ].join("\n"),
    );
  });

  it("an unterminated text line is closed before a tool line; thinking is hidden unless asked", () => {
    const out = sink();
    const err = sink();
    const r = createRenderer({ out, err });
    r.action({ kind: "text_delta", delta: "abc" });
    r.action({ kind: "thinking_delta", delta: "hmm" });
    r.action({ kind: "tool_start", name: "bash", args: {} });
    expect(out.text()).toBe("abc\n");
    const shown = createRenderer({ out, err, showThinking: true });
    shown.action({ kind: "thinking_delta", delta: "hmm" });
    expect(out.text()).toBe("abc\nhmm");
  });

  it("quiet: only the final text on stdout plus the result line", () => {
    const out = sink();
    const err = sink();
    const r = createRenderer({ out, err, quiet: true });
    r.action({ kind: "text_delta", delta: "stream" });
    r.action({ kind: "tool_start", name: "bash", args: {} });
    r.action({ kind: "tool_end", name: "bash", isError: false, durationMs: 1, output: "x" });
    r.result(summary({ text: "final answer" }));
    expect(out.text()).toBe("final answer\n");
    expect(err.text()).toBe("— 完成\n  工具 2 次（1 次失败）\n");
  });

  it("result labels and error message; notes are listed", () => {
    const out = sink();
    const err = sink();
    const r = createRenderer({ out, err });
    r.result(
      summary({
        outcome: "error",
        errorMessage: "rate limited",
        tools: [],
        notes: ["断线期间可能漏了部分事件"],
      }),
    );
    expect(err.text()).toBe("— 出错：rate limited\n  · 断线期间可能漏了部分事件\n");
    for (const [outcome, label] of [
      ["aborted", "已中止"],
      ["length", "因长度截断"],
      ["unsettled", "未收尾"],
    ] as const) {
      const e2 = sink();
      createRenderer({ out: sink(), err: e2 }).result(summary({ outcome, tools: [] }));
      expect(e2.text()).toContain(`— ${label}`);
    }
  });

  it("questions: lines + prompt without newline, then the answer echo and a re-ask on error", () => {
    const out = sink();
    const err = sink();
    const r = createRenderer({ out, err });
    r.request(
      { method: "confirm", title: "执行？" },
      { lines: ["执行？", "rm -rf build"], prompt: "允许？[y/N] " },
    );
    expect(err.text()).toBe("执行？\nrm -rf build\n允许？[y/N] ");
    r.requestLine("y\n");
    r.requestError({ id: "r1" }, "请输入编号");
    expect(err.text()).toBe("执行？\nrm -rf build\n允许？[y/N] y\n\n! 请输入编号\n");
    expect(out.text()).toBe("");
  });

  it("info and warn go to stderr", () => {
    const err = sink();
    const r = createRenderer({ out: sink(), err });
    r.info("· 已重连");
    r.warn("小心");
    expect(err.text()).toBe("· 已重连\n! 小心\n");
  });

  it("fmtMs", () => {
    expect([fmtMs(3), fmtMs(999), fmtMs(1000), fmtMs(1530), fmtMs(undefined)]).toEqual([
      "3ms",
      "999ms",
      "1.0s",
      "1.5s",
      "",
    ]);
  });
});

describe("json mode", () => {
  it("every stdout line is valid JSON with type first; the last line is the result", () => {
    const out = sink();
    const err = sink();
    const r = createRenderer({ json: true, out, err });
    r.action({ kind: "start" });
    r.action({ kind: "text_delta", delta: "Hel" });
    r.action({ kind: "tool_start", id: "t1", name: "bash", args: { command: "ls" } });
    r.action({ kind: "ui_request", request: { id: "u1", method: "confirm" } });
    r.result(summary());
    const lines = out
      .text()
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((l: { type: string }) => l.type)).toEqual([
      "start",
      "text_delta",
      "tool_start",
      "ui_request",
      "result",
    ]);
    expect(lines[1]).toEqual({ type: "text_delta", delta: "Hel" });
    expect(lines[2]).toEqual({
      type: "tool_start",
      id: "t1",
      name: "bash",
      args: { command: "ls" },
    });
    expect(lines.at(-1)).toMatchObject({ type: "result", outcome: "done", text: "Hello" });
    expect(lines.at(-1)).not.toHaveProperty("thinking");
    expect(err.text()).toBe("");
  });

  it("a question is one ui_request line on stdout; info / requestLine go to stderr so stdout stays pure JSON; a bad answer is one ui_error line", () => {
    const out = sink();
    const err = sink();
    const r = createRenderer({ json: true, out, err });
    r.request(
      { method: "confirm", id: "r1", permissionMeta: { type: "dangerous_bash" } },
      { lines: ["[权限·危险命令]", "rm -rf x"], prompt: "允许？[y/N] " },
    );
    r.info("· 已重连");
    r.requestLine("y\n");
    r.requestError({ id: "r1" }, "看不懂");
    expect(out.text()).toBe(
      '{"type":"ui_request","method":"confirm","id":"r1","permission":"dangerous_bash","lines":["[权限·危险命令]","rm -rf x"]}\n' +
        '{"type":"ui_error","id":"r1","error":"看不懂"}\n',
    );
    expect(err.text()).toBe("· 已重连\ny\n");
  });

  it("quiet json: per-action lines are suppressed but ui_request and result remain", () => {
    const out = sink();
    const r = createRenderer({ json: true, quiet: true, out, err: sink() });
    r.action({ kind: "text_delta", delta: "x" });
    r.action({ kind: "tool_start", id: "t1", name: "bash", args: {} });
    r.request({ method: "select", id: "r2" }, { lines: ["选"], prompt: "> " });
    r.result(summary({ tools: [] }));
    expect(
      out
        .text()
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l).type),
    ).toEqual(["ui_request", "result"]);
  });
});
