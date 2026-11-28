/**
 * lsp writethrough 诊断刷新回归测试（来源：fork
 * extensions/lsp/diagnostics-refresh.test.ts 的 "writethrough diagnostics refresh"
 * 组逐用例搬运，断言不变；mock pi 用带 on 记录的普通对象，足够 writethrough 的
 * register(pi) 需求）。覆盖 3 个回归点：
 *  1. writethrough 在 didOpen 前调用 clearPublishedDiagnostics；
 *  2. agent_end 模式不拉诊断但记录 touched file；
 *  3. edit_write 模式编辑后拉诊断并写进 tool_result。
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createDiagnosticsMode } from "../../../../extensions/lsp/hooks/diagnostics-mode.ts";
import { createWriteThroughHooks } from "../../../../extensions/lsp/hooks/writethrough.ts";
import { createFileTracker } from "../../../../extensions/lsp/client/file-tracker.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function createMockRuntime() {
  return {
    notify: vi.fn(),
    request: vi.fn(async () => []),
    requestAll: vi.fn(async () => []),
    getPublishedDiagnostics: vi.fn(() => []),
    clearPublishedDiagnostics: vi.fn(),
    getStatusForPath: vi.fn(() => ({
      state: "ready" as const,
      reason: "",
      configuredCommand: undefined,
      activeCommand: undefined,
      transport: undefined,
      lspmuxAvailable: false,
      fallbackReason: undefined,
      pid: undefined,
      diagnosticsCount: 0,
    })),
    getStatus: vi.fn(() => ({
      state: "ready" as const,
      reason: "",
      servers: [],
      configuredServers: 0,
      activeServers: 0,
    })),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    startSingle: vi.fn(async () => {}),
    stopSingle: vi.fn(async () => {}),
    touchAccess: vi.fn(),
    getIdleServers: vi.fn(() => []),
    setPrimary: vi.fn(),
    getEntryMeta: vi.fn(() => undefined),
  };
}

function createMockPi() {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  return {
    pi: {
      on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        if (!handlers[event]) handlers[event] = [];
        handlers[event].push(handler);
      }),
    } as unknown as ExtensionAPI,
    handlers,
  };
}

type ToolResultHandler = (
  event: Record<string, unknown>,
  ctx: Record<string, unknown>,
) => Promise<unknown>;

async function fireToolResult(
  handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>>,
  cwd: string,
): Promise<ReturnType<ToolResultHandler>> {
  const toolResultHandlers = handlers.tool_result ?? [];
  expect(toolResultHandlers.length).toBe(1);
  return (toolResultHandlers[0] as ToolResultHandler)(
    {
      toolName: "edit",
      isError: false,
      input: { path: "test.ts" },
      content: [{ type: "text", text: "done" }],
    },
    { cwd },
  );
}

describe("writethrough diagnostics refresh", () => {
  it("calls clearPublishedDiagnostics before sending didOpen", async () => {
    const testDir = mkdtempSync(join(tmpdir(), "lsp-test-"));
    writeFileSync(join(testDir, "test.ts"), "const x: number = 1;\n");

    try {
      const runtimeMock = createMockRuntime();
      const mode = createDiagnosticsMode("edit_write");
      const fileTracker = createFileTracker({ maxOpenFiles: 30 });
      const { pi, handlers } = createMockPi();

      const hooks = createWriteThroughHooks(
        runtimeMock as never,
        {
          cwd: testDir,
          formatOnWrite: false,
          diagnosticsOnWrite: false,
        },
        mode,
        fileTracker,
      );
      hooks.register(pi);

      await fireToolResult(handlers, testDir);

      // clearPublishedDiagnostics should have been called
      expect(runtimeMock.clearPublishedDiagnostics).toHaveBeenCalledWith("test.ts");

      // didOpen should have been sent after clearing
      expect(runtimeMock.notify).toHaveBeenCalledWith(
        "textDocument/didOpen",
        expect.objectContaining({
          textDocument: expect.objectContaining({ uri: expect.stringContaining("test.ts") }),
        }),
        expect.any(Object),
      );
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("in agent_end mode, does not run diagnostics but still tracks file", async () => {
    const testDir = mkdtempSync(join(tmpdir(), "lsp-test-"));
    writeFileSync(join(testDir, "test.ts"), "const x: number = 1;\n");

    try {
      const runtimeMock = createMockRuntime();
      const mode = createDiagnosticsMode("agent_end");
      const fileTracker = createFileTracker({ maxOpenFiles: 30 });
      const { pi, handlers } = createMockPi();

      const hooks = createWriteThroughHooks(
        runtimeMock as never,
        {
          cwd: testDir,
          formatOnWrite: false,
          diagnosticsOnWrite: true,
        },
        mode,
        fileTracker,
      );
      hooks.register(pi);

      await fireToolResult(handlers, testDir);

      // File should be tracked as touched
      expect(mode.getTouchedFiles()).toContain("test.ts");

      // In agent_end mode, should NOT pull diagnostics
      expect(runtimeMock.requestAll).not.toHaveBeenCalled();
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("in edit_write mode, pulls diagnostics after edit", async () => {
    const testDir = mkdtempSync(join(tmpdir(), "lsp-test-"));
    writeFileSync(join(testDir, "test.ts"), "const x: number = 1;\n");

    try {
      const runtimeMock = createMockRuntime();
      runtimeMock.getPublishedDiagnostics = vi.fn(() => [
        {
          message: "type error",
          severity: 1,
          range: { start: { line: 5, character: 0 }, end: { line: 5, character: 10 } },
          source: "ts",
          code: 2322,
        },
      ]);
      const mode = createDiagnosticsMode("edit_write");
      const fileTracker = createFileTracker({ maxOpenFiles: 30 });
      const { pi, handlers } = createMockPi();

      const hooks = createWriteThroughHooks(
        runtimeMock as never,
        {
          cwd: testDir,
          formatOnWrite: false,
          diagnosticsOnWrite: true,
        },
        mode,
        fileTracker,
      );
      hooks.register(pi);

      const result = (await fireToolResult(handlers, testDir)) as {
        content: Array<{ type: string; text: string }>;
        details: { files: Array<{ issues: Array<{ message: string }> }> };
      };

      // Should have pulled diagnostics
      expect(runtimeMock.requestAll).toHaveBeenCalledWith(
        "textDocument/diagnostic",
        expect.objectContaining({
          textDocument: expect.objectContaining({ uri: expect.stringContaining("test.ts") }),
        }),
        expect.objectContaining({ path: "test.ts" }),
      );

      // Result should include diagnostics info
      expect(result).toBeDefined();
      expect(result.content).toBeDefined();
      expect(result.details).toBeDefined();
      expect(result.details.files).toHaveLength(1);
      expect(result.details.files[0]?.issues).toHaveLength(1);
      expect(result.details.files[0]?.issues[0]?.message).toBe("type error");
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });
});
