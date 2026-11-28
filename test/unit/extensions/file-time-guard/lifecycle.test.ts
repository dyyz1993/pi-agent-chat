/**
 * @vitest-environment node
 *
 * file-time-guard 生命周期测试（来源：fork test/file-time-guard-lifecycle.test.ts，
 * fork 用自己的 ExtensionRunner 驱动；迁移后用扩展测试工具包手动派发同一组
 * tool_call / tool_result 事件序列，保护同两条修复：
 *  1. 编辑成功后记录不刷新 → 第二次编辑被误报"外部修改"；
 *  2. ignorePatterns 只匹配绝对路径 → node_modules/** 永不命中。
 * 断言与 fork 版一致（block 为 falsy / 不为 true）。
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import fileTimeGuardFactory from "../../../../extensions/file-time-guard/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

const TEXT_RESULT = [{ type: "text" as const, text: "ok" }];

let runtime: ExtensionTestRuntime | undefined;
let tempDir: string;
let sessionIdCounter = 0;

function makeCtx(sessionId: string) {
  return runtime!.createContext({
    cwd: tempDir,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => join(tempDir, "sessions"),
    },
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "pi-ftg-life-"));
  runtime = createExtensionTestRuntime();
  fileTimeGuardFactory(runtime.pi);
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/** Set a file's mtime/atime to a fixed point in the past so later writes reliably advance it. */
function ageFile(filePath: string, secondsAgo = 3600): void {
  const past = (Date.now() - secondsAgo * 1000) / 1000;
  utimesSync(filePath, past, past);
}

describe("file-time-guard lifecycle", () => {
  it("allows a second edit on the same file after the first edit succeeds", async () => {
    const filePath = join(tempDir, "target.txt");
    writeFileSync(filePath, "v1");
    ageFile(filePath);

    const sessionId = `sess-${++sessionIdCounter}`;
    const ctx = makeCtx(sessionId);
    await runtime!.emit("session_start", { reason: "startup" }, ctx);

    // 1. read → records mtime (old)
    const readResult = await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "r1", input: { path: "target.txt" } },
      ctx,
    );
    expect(readResult[0]?.block).toBeFalsy();
    await runtime!.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "read",
        toolCallId: "r1",
        input: { path: "target.txt" },
        content: TEXT_RESULT,
        details: undefined,
        isError: false,
      },
      ctx,
    );

    // 2. first edit → must pass (mtime unchanged since read)
    const edit1 = await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "e1", input: { path: "target.txt" } },
      ctx,
    );
    expect(edit1[0]?.block).toBeFalsy();

    // Simulate the edit actually executing: file content + mtime change.
    writeFileSync(filePath, "v2");
    await runtime!.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "e1",
        input: { path: "target.txt" },
        content: TEXT_RESULT,
        details: undefined,
        isError: false,
      },
      ctx,
    );

    // 3. second edit → must NOT be blocked (record refreshed by tool_result).
    const edit2 = await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "e2", input: { path: "target.txt" } },
      ctx,
    );
    expect(edit2[0]?.block).not.toBe(true);
  });

  it("allows an edit on a file that was just written", async () => {
    const filePath = join(tempDir, "created.txt");

    const sessionId = `sess-${++sessionIdCounter}`;
    const ctx = makeCtx(sessionId);
    await runtime!.emit("session_start", { reason: "startup" }, ctx);

    // write creates the file (skips read-before-edit check), then tool_result records it.
    const write1 = await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "w1", input: { path: "created.txt" } },
      ctx,
    );
    expect(write1[0]?.block).toBeFalsy();
    writeFileSync(filePath, "first");
    await runtime!.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "w1",
        input: { path: "created.txt" },
        content: TEXT_RESULT,
        details: undefined,
        isError: false,
      },
      ctx,
    );

    // edit on the just-written file: without record refresh this is blocked ("not read").
    const edit1 = await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "e1", input: { path: "created.txt" } },
      ctx,
    );
    expect(edit1[0]?.block).not.toBe(true);
  });

  it("ignores files under node_modules even without a prior read", async () => {
    const sessionId = `sess-${++sessionIdCounter}`;
    const ctx = makeCtx(sessionId);
    await runtime!.emit("session_start", { reason: "startup" }, ctx);

    mkdirSync(join(tempDir, "node_modules", "pkg"), { recursive: true });
    const ignoredFile = join(tempDir, "node_modules", "pkg", "index.js");
    writeFileSync(ignoredFile, "module.exports = 1");

    // Editing an unread node_modules file must not be blocked (matches node_modules/**).
    const editResult = await runtime!.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "edit",
        toolCallId: "e1",
        input: { path: "node_modules/pkg/index.js" },
      },
      ctx,
    );
    expect(editResult[0]?.block).not.toBe(true);
  });

  it("blocks edits on unread files outside ignore patterns (block mode notifies and blocks)", async () => {
    const sessionId = `sess-${++sessionIdCounter}`;
    const ctx = makeCtx(sessionId);
    await runtime!.emit("session_start", { reason: "startup" }, ctx);

    const filePath = join(tempDir, "unread.txt");
    writeFileSync(filePath, "v1");

    const editResult = await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "e1", input: { path: "unread.txt" } },
      ctx,
    );
    expect(editResult[0]).toEqual({ block: true, reason: "文件未读取过" });
    expect(rtNotifyCalls()).toContainEqual([expect.stringContaining("文件未读取过"), "error"]);
  });

  it("allows repeated bash sed -i on the same file after each succeeds", async () => {
    const filePath = join(tempDir, "data.txt");
    writeFileSync(filePath, "a\n");
    ageFile(filePath);

    const sessionId = `sess-${++sessionIdCounter}`;
    const ctx = makeCtx(sessionId);
    await runtime!.emit("session_start", { reason: "startup" }, ctx);

    // read records the file.
    await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "r1", input: { path: "data.txt" } },
      ctx,
    );

    // first sed -i passes.
    const bash1 = await runtime!.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "b1",
        input: { command: "sed -i 's/a/b/' data.txt" },
      },
      ctx,
    );
    expect(bash1[0]?.block).toBeFalsy();
    // simulate execution + refresh.
    writeFileSync(filePath, "b\n");
    await runtime!.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "b1",
        input: { command: "sed -i 's/a/b/' data.txt" },
        content: TEXT_RESULT,
        details: undefined,
        isError: false,
      },
      ctx,
    );

    // second sed -i on the same file must not be blocked.
    const bash2 = await runtime!.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "b2",
        input: { command: "sed -i 's/b/c/' data.txt" },
      },
      ctx,
    );
    expect(bash2[0]?.block).not.toBe(true);
  });

  it("file-time-status command reports tracked files via ctx.ui.notify", async () => {
    const sessionId = `sess-${++sessionIdCounter}`;
    const ctx = makeCtx(sessionId);
    await runtime!.emit("session_start", { reason: "startup" }, ctx);

    const filePath = join(tempDir, "tracked.txt");
    writeFileSync(filePath, "v1");
    await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "r1", input: { path: "tracked.txt" } },
      ctx,
    );

    expect(Array.from(runtime!.commands.keys())).toContain("file-time-status");
    expect(runtime!.flags.get("file-time-check-mode")?.default).toBe("block");
    await runtime!.callCommand("file-time-status", "", ctx);

    const notifyCall = rtNotifyCalls().at(-1);
    expect(notifyCall?.[0]).toContain("文件时间戳检查");
    expect(notifyCall?.[0]).toContain("已追踪文件: 1");
  });

  it("session_shutdown clears per-session records", async () => {
    const sessionId = `sess-${++sessionIdCounter}`;
    const ctx = makeCtx(sessionId);
    await runtime!.emit("session_start", { reason: "startup" }, ctx);

    const filePath = join(tempDir, "gone.txt");
    writeFileSync(filePath, "v1");
    await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "r1", input: { path: "gone.txt" } },
      ctx,
    );
    await runtime!.emit("session_shutdown", { reason: "exit" }, ctx);

    // 记录已清：再编辑不再有会话记录（config 缺失 → 处理器直接放行）
    const editResult = await runtime!.emit(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "e1", input: { path: "gone.txt" } },
      ctx,
    );
    expect(editResult[0]?.block).toBeFalsy();
  });
});

/** 读取 fake ctx.ui.notify 的全部调用（runtime.ui.notify 是共享 vi.fn）。 */
function rtNotifyCalls(): Array<[string, string | undefined]> {
  return runtime!.ui.notify.mock.calls as Array<[string, string | undefined]>;
}
