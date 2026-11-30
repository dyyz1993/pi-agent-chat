/**
 * @vitest-environment node
 *
 * UI 请求（权限 / 提问 / 确认 / 输入）的终端渲染与应答 payload（cli/lib/ui-request.mjs）。
 * 应答形状是跨进程契约，以代码实锤为准：
 *   - select / confirm / input / editor：上游 rpc-mode 的 createExtensionUIContext 只读裸字段
 *     cancelled / confirmed / value（pi-coding-agent dist/modes/rpc/rpc-mode.js）
 *   - askUserQuestion：_compat/ui.ts 要求 { action:"responded", answers }
 *   - 取消：前端 dismissById 发 { cancelled: true }
 */
import { describe, expect, it } from "vitest";

import {
  CANCEL_RESPONSE,
  formatRequest,
  isInteractive,
  isPermissionAsk,
  parseAnswer,
  permissionLabel,
} from "../../../cli/lib/ui-request.mjs";

const confirm = (extra = {}) => ({
  type: "extension_ui_request",
  id: "r1",
  method: "confirm",
  title: "执行命令？",
  ...extra,
});
const select = (extra = {}) => ({
  type: "extension_ui_request",
  id: "r2",
  method: "select",
  title: "选一个",
  options: ["a", "b", "c"],
  ...extra,
});

describe("isInteractive / permissionLabel", () => {
  it("only dialog methods need an answer", () => {
    expect(isInteractive(confirm())).toBe(true);
    expect(isInteractive(select())).toBe(true);
    expect(isInteractive({ method: "input" })).toBe(true);
    expect(isInteractive({ method: "editor" })).toBe(true);
    expect(isInteractive({ method: "askUserQuestion" })).toBe(true);
    for (const m of ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"]) {
      expect(isInteractive({ method: m })).toBe(false);
    }
    expect(isInteractive(undefined)).toBe(false);
  });

  it("labels come from permissionMeta.type; plain prompts have none", () => {
    expect(permissionLabel(confirm())).toBeNull();
    expect(
      permissionLabel(confirm({ permissionMeta: { type: "dangerous_bash", command: "rm -rf x" } })),
    ).toBe("权限·危险命令");
    expect(
      permissionLabel(
        confirm({ permissionMeta: { type: "permission_runtime", subject: "写文件" } }),
      ),
    ).toBe("权限");
    expect(permissionLabel(confirm({ permissionMeta: { type: "goal_approval" } }))).toBe(
      "Goal 审批",
    );
    expect(permissionLabel(confirm({ permissionMeta: { type: "something_new" } }))).toBe("权限");
  });
});

describe("formatRequest", () => {
  it("confirm shows the dangerous command, not just the title", () => {
    const { lines, prompt } = formatRequest(
      confirm({ permissionMeta: { type: "dangerous_bash", command: "rm  -rf   build" } }),
    );
    expect(lines).toContain("执行命令？");
    expect(lines).toContain("rm -rf build");
    expect(lines.some((l) => l.includes("y =") && l.includes("n ="))).toBe(true);
    expect(prompt).toMatch(/y\/N/);
  });

  it("select lists numbered options; multi-select is called out", () => {
    const single = formatRequest(select());
    expect(single.lines).toEqual(["选一个", "  1. a", "  2. b", "  3. c"]);
    const multi = formatRequest(select({ multiple: true }));
    expect(multi.lines.at(-1)).toMatch(/多选/);
    expect(multi.prompt).toMatch(/逗号/);
  });

  it("askUserQuestion lists questions with lettered options", () => {
    const { lines } = formatRequest({
      method: "askUserQuestion",
      questions: [
        {
          id: "q1",
          question: "用哪个？",
          header: "方案",
          options: [{ label: "A 方案", description: "快" }, { label: "B 方案" }],
        },
      ],
    });
    expect(lines).toEqual(["1. 用哪个？", "   a. A 方案 — 快", "   b. B 方案"]);
  });

  it("unknown method degrades to a generic prompt", () => {
    expect(formatRequest({ method: "weird", message: "hi" })).toEqual({
      lines: ["hi"],
      prompt: "> ",
    });
  });
});

describe("parseAnswer · confirm (bare { confirmed })", () => {
  it("yes variants → confirmed:true, anything else (incl. empty) → false, c → cancel", () => {
    for (const yes of ["y", "Y", "yes", "是", "允许", " OK "]) {
      expect(parseAnswer(confirm(), yes)).toEqual({ response: { confirmed: true } });
    }
    for (const no of ["n", "N", "no", "", "拒绝", "x"]) {
      expect(parseAnswer(confirm(), no)).toEqual({ response: { confirmed: false } });
    }
    for (const cancel of ["c", "cancel", "取消"]) {
      expect(parseAnswer(confirm(), cancel)).toEqual({ response: { cancelled: true } });
    }
  });
});

describe("parseAnswer · select (bare { value })", () => {
  it("maps 1-based numbers to option text", () => {
    expect(parseAnswer(select(), "2")).toEqual({ response: { value: "b" } });
    expect(parseAnswer(select({ multiple: true }), "1,3")).toEqual({ response: { value: "a, c" } });
    expect(parseAnswer(select({ multiple: true }), "1 3")).toEqual({ response: { value: "a, c" } });
  });

  it("rejects out-of-range / non-numeric / multi pick on single-select / empty", () => {
    expect(parseAnswer(select(), "4").error).toMatch(/1~3/);
    expect(parseAnswer(select(), "x").error).toMatch(/1~3/);
    expect(parseAnswer(select(), "1,2").error).toMatch(/只能选一个/);
    expect(parseAnswer(select(), "").error).toMatch(/请输入编号/);
    expect(parseAnswer(select(), "c")).toEqual({ response: { cancelled: true } });
  });
});

describe("parseAnswer · input / editor", () => {
  const input = { method: "input", title: "名字", placeholder: "输入" };
  it("input: whole trimmed line is the value; empty line or c cancels", () => {
    expect(parseAnswer(input, "  hello ")).toEqual({ response: { value: "hello" } });
    expect(parseAnswer(input, "")).toEqual({ response: { cancelled: true } });
    expect(parseAnswer(input, "c")).toEqual({ response: { cancelled: true } });
  });
  it("editor: keeps internal newlines; c is ordinary content (use Ctrl-D / EOF to cancel)", () => {
    const editor = { method: "editor", title: "编辑" };
    expect(parseAnswer(editor, "line1\nline2\n")).toEqual({ response: { value: "line1\nline2" } });
    expect(parseAnswer(editor, "c")).toEqual({ response: { value: "c" } });
    expect(parseAnswer(editor, "")).toEqual({ response: { value: "" } });
  });
});

describe("parseAnswer · askUserQuestion ({ action, answers })", () => {
  const ask = {
    method: "askUserQuestion",
    questions: [
      { id: "q1", question: "一", header: "h", options: [{ label: "甲" }, { label: "乙" }] },
      {
        id: "q2",
        question: "二",
        header: "h",
        options: [{ label: "A" }, { label: "B" }, { label: "C" }],
        multiSelect: true,
      },
    ],
  };
  it("parses question-number + option-letter, multi-select and free text", () => {
    expect(parseAnswer(ask, "1b")).toEqual({
      response: { action: "responded", answers: { q1: { selected: ["乙"] } } },
    });
    expect(parseAnswer(ask, "1a,2ac")).toEqual({
      response: {
        action: "responded",
        answers: { q1: { selected: ["甲"] }, q2: { selected: ["A", "C"] } },
      },
    });
    expect(parseAnswer(ask, "1a 2a 2c")).toEqual({
      response: {
        action: "responded",
        answers: { q1: { selected: ["甲"] }, q2: { selected: ["A", "C"] } },
      },
    });
    expect(parseAnswer(ask, "1a=补充说明")).toEqual({
      response: { action: "responded", answers: { q1: { selected: ["甲"], text: "补充说明" } } },
    });
    // 同一选项重复写只算一次
    expect(parseAnswer(ask, "2aa")).toEqual({
      response: { action: "responded", answers: { q2: { selected: ["A"] } } },
    });
  });
  it("empty line cancels; malformed tokens and single-select over-picks are errors", () => {
    expect(parseAnswer(ask, "")).toEqual({ response: { cancelled: true } });
    expect(parseAnswer(ask, "x1").error).toMatch(/看不懂/);
    expect(parseAnswer(ask, "9a").error).toMatch(/没有第 9 题/);
    expect(parseAnswer(ask, "1z").error).toMatch(/没有选项 z/);
    expect(parseAnswer(ask, "1ab").error).toMatch(/只能选一个/);
  });
});

describe("permission approvals (askUserQuestion + permission_runtime)", () => {
  // permissions 扩展经 ask-permission.ts 发出的形状：单题 id=permission，选项标签自带编号
  const permission = {
    type: "extension_ui_request",
    id: "p1",
    method: "askUserQuestion",
    title: "Confirm command",
    message: "Run command flagged for recursive rm?",
    permissionMeta: {
      type: "permission_runtime",
      provider: "dangerous-command",
      subject: "command.run",
      metadata: { toolName: "bash", command: "rm -rf ./scratch-dir", patternId: "rm-rf" },
    },
    questions: [
      {
        id: "permission",
        header: "Permission",
        question: "Run command flagged for recursive rm?",
        options: [
          { label: "1. Allow once" },
          { label: "2. Always allow: Exact command" },
          { label: "3. Deny once" },
          { label: "4. Always deny: Exact command" },
        ],
      },
    ],
  };

  it("isPermissionAsk only matches the runtime approval shape, not ordinary questions", () => {
    expect(isPermissionAsk(permission)).toBe(true);
    expect(isPermissionAsk({ ...permission, permissionMeta: undefined })).toBe(false);
    expect(
      isPermissionAsk({
        ...permission,
        questions: [permission.questions[0], permission.questions[0]],
      }),
    ).toBe(false);
    expect(
      isPermissionAsk({ method: "confirm", permissionMeta: { type: "permission_runtime" } }),
    ).toBe(false);
    expect(isPermissionAsk(undefined)).toBe(false);
  });

  it("renders the command first, then the numbered options, then a y/n prompt", () => {
    const { lines, prompt } = formatRequest(permission);
    expect(lines).toEqual([
      "[权限] Confirm command",
      "  rm -rf ./scratch-dir",
      "Run command flagged for recursive rm?",
      "  1. Allow once",
      "  2. Always allow: Exact command",
      "  3. Deny once",
      "  4. Always deny: Exact command",
    ]);
    expect(prompt).toBe("y = 允许一次，n = 拒绝一次，或输入编号: ");
  });

  it("y → allow once, n → deny once, a number → that option; the label is sent back verbatim", () => {
    expect(parseAnswer(permission, "y")).toEqual({
      response: { action: "responded", answers: { permission: { selected: ["1. Allow once"] } } },
    });
    expect(parseAnswer(permission, "N")).toEqual({
      response: { action: "responded", answers: { permission: { selected: ["3. Deny once"] } } },
    });
    expect(parseAnswer(permission, "2")).toEqual({
      response: {
        action: "responded",
        answers: { permission: { selected: ["2. Always allow: Exact command"] } },
      },
    });
    // 通用的 "题号+字母" 写法仍然可用；越界编号 / 取消有明确反馈
    expect(parseAnswer(permission, "1c")).toEqual({
      response: { action: "responded", answers: { permission: { selected: ["3. Deny once"] } } },
    });
    expect(parseAnswer(permission, "9").error).toMatch(/1~4/);
    expect(parseAnswer(permission, "c")).toEqual({ response: { cancelled: true } });
    expect(parseAnswer(permission, "")).toEqual({ response: { cancelled: true } });
  });

  it("falls back to the generic letter syntax when the labels are not the runtime's numbered ones", () => {
    const plain = {
      ...permission,
      questions: [
        {
          id: "permission",
          header: "Permission",
          question: "ok?",
          options: [{ label: "yes" }, { label: "no" }],
        },
      ],
    };
    // y 仍选第一个带 allow 字样的 → 没有 → 第一个选项；n 没有 "deny once" → 明确报错而不是乱选
    expect(parseAnswer(plain, "1a")).toEqual({
      response: { action: "responded", answers: { permission: { selected: ["yes"] } } },
    });
    expect(parseAnswer(plain, "n").error).toMatch(/没有「拒绝一次」/);
    expect(parseAnswer(plain, "1")).toEqual({
      response: { action: "responded", answers: { permission: { selected: ["yes"] } } },
    });
  });
});

describe("CANCEL_RESPONSE", () => {
  it("matches the frontend's dismiss payload and is frozen", () => {
    expect(CANCEL_RESPONSE).toEqual({ cancelled: true });
    expect(Object.isFrozen(CANCEL_RESPONSE)).toBe(true);
  });
});
