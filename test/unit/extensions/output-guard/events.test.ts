/**
 * @vitest-environment node
 *
 * output-guard 事件流测试（新增覆盖，等价迁移 fork 核心层行为到扩展边界）：
 *  - tool_result 全局截断回退（fork 核心行为：自定义工具的超大文本被
 *    head+tail 截断并附 notice，appendEntry 记账 output_guard_truncate）；
 *  - 自管截断工具（read/bash/grep/find/ls）与带 details.truncation 的工具跳过；
 *  - tool_call 对 find / ls 的 limit 收口（fork：1000→100 / 500→100）；
 *  - pdf_read 工具注册（缺 pdf-parse 时的降级文案 + appendEntry 记账）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import outputGuard from "../../../../extensions/output-guard/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;

function setup(settings?: Record<string, unknown>): ExtensionTestRuntime {
  runtime = createExtensionTestRuntime({ settings });
  outputGuard(runtime.pi);
  return runtime;
}

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
});

const OVERSIZE_TEXT = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n");

function makeToolResultEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "tool_result",
    toolCallId: "call-1",
    toolName: "my-custom-tool",
    input: {},
    content: [{ type: "text", text: OVERSIZE_TEXT }],
    isError: false,
    ...overrides,
  };
}

describe("output-guard events", () => {
  it("truncates oversized text results of tools that do not self-manage", async () => {
    const rt = setup();
    const ctx = rt.createContext();

    const results = await rt.emit("tool_result", makeToolResultEvent(), ctx);

    const result = results[0] as { content: Array<{ type: string; text: string }> } | undefined;
    expect(result).toBeDefined();
    const text = result!.content[0].text;
    expect(text).toContain("line 1\n"); // head 保留
    expect(text).toContain("lines truncated"); // notice
    expect(text).toContain("3000 total lines");
    expect(text).not.toContain("line 1500\n"); // 中段被丢弃
    expect(rt.appendEntry).toHaveBeenCalledWith(
      "output_guard_truncate",
      expect.objectContaining({
        toolName: "my-custom-tool",
        truncated: true,
        truncatedBy: "lines",
      }),
    );
  });

  it("skips tools that self-manage truncation (builtin list and details.truncation)", async () => {
    const rt = setup();
    const ctx = rt.createContext();

    const builtin = await rt.emit("tool_result", makeToolResultEvent({ toolName: "bash" }), ctx);
    const optedIn = await rt.emit(
      "tool_result",
      makeToolResultEvent({ details: { truncation: { truncated: true } } }),
      ctx,
    );
    const images = await rt.emit(
      "tool_result",
      makeToolResultEvent({ content: [{ type: "image", data: "x", mimeType: "image/png" }] }),
      ctx,
    );

    expect(builtin[0]).toBeUndefined();
    expect(optedIn[0]).toBeUndefined();
    expect(images[0]).toBeUndefined();
    expect(rt.appendEntry).not.toHaveBeenCalled();
  });

  it("caps find/ls limits via tool_call input mutation", async () => {
    const rt = setup({ outputGuard: { findLimit: 42, lsLimit: 24 } });
    const ctx = rt.createContext();

    const findEvent = {
      type: "tool_call",
      toolName: "find",
      toolCallId: "c1",
      input: { limit: 1000 },
    };
    const lsEvent = { type: "tool_call", toolName: "ls", toolCallId: "c2", input: { path: "." } };
    const results = await Promise.all([
      rt.emit("tool_call", findEvent, ctx),
      rt.emit("tool_call", lsEvent, ctx),
    ]);

    expect(results[0][0]).toBeUndefined(); // 不 block，只改 input
    expect(results[1][0]).toBeUndefined();
    expect((findEvent.input as { limit: number }).limit).toBe(42);
    expect((lsEvent.input as { limit: number }).limit).toBe(24);
  });

  it("reads overrides from pi.getSettings() (outputGuard key)", async () => {
    const rt = setup({ outputGuard: { maxLines: 5, saveToFile: false } });
    const ctx = rt.createContext();
    const text = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join("\n");

    const results = await rt.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "c1",
        toolName: "custom",
        input: {},
        content: [{ type: "text", text }],
        isError: false,
      },
      ctx,
    );

    const result = results[0] as { content: Array<{ type: string; text: string }> };
    expect(result.content[0].text).toContain("15 lines truncated");
    expect(result.content[0].text).not.toContain("Full output saved to"); // saveToFile: false
  });

  it("registers the pdf_read tool with the pdf-parse-missing fallback", async () => {
    const rt = setup();
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tempDir = mkdtempSync(join(tmpdir(), "output-guard-pdf-"));
    const pdfPath = join(tempDir, "doc.pdf");
    writeFileSync(pdfPath, "%PDF-1.4 fake");
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(Array.from(rt.tools.keys())).toEqual(["pdf_read"]);
      const result = (await rt.callTool("pdf_read", { path: pdfPath })) as {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("pdf-parse is not installed");
      expect(rt.appendEntry).toHaveBeenCalledWith(
        "output_guard_pdf_error",
        expect.objectContaining({ error: "pdf-parse not installed" }),
      );
    } finally {
      debugSpy.mockRestore();
      errorSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
