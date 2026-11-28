/**
 * @vitest-environment node
 *
 * preview 扩展迁移测试（来源：fork extensions/preview/__tests__/harness.test.ts）。
 * preview 只消费上游原生成员（ctx.cwd / pi.appendEntry），测试结构零改动，
 * 仅把 fork testkit 换成本工具包。
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import previewExtension from "../../../../extensions/preview/index.ts";
import {
  createExtensionTestRuntime,
  type ExtensionTestRuntime,
} from "../../../../extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;

function setup(): ExtensionTestRuntime {
  runtime = createExtensionTestRuntime();
  previewExtension(runtime.pi);
  return runtime;
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "preview-test-"));
});

afterEach(() => {
  runtime?.cleanup();
  runtime = undefined;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("preview extension", () => {
  it("registers exactly 1 tool named 'preview'", () => {
    const rt = setup();
    expect(Array.from(rt.tools.keys())).toEqual(["preview"]);
  });

  describe("detectResource via tool execute", () => {
    it("detects image files by extension (.png)", async () => {
      const rt = setup();
      const filePath = join(tempDir, "logo.png");
      writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const result = (await rt.callTool(
        "preview",
        { source: filePath },
        rt.createContext({ cwd: tempDir }),
      )) as {
        content: Array<{ type: string; text: string }>;
        details: { resourceType: string; mimeType: string; status: string; size?: number };
      };

      expect(result.details.resourceType).toBe("image");
      expect(result.details.mimeType).toBe("image/png");
      expect(result.details.status).toBe("ok");
      expect(result.details.size).toBe(4);
    });

    it("detects markdown files (.md)", async () => {
      const rt = setup();
      const filePath = join(tempDir, "readme.md");
      writeFileSync(filePath, "# Hello");

      const result = (await rt.callTool(
        "preview",
        { source: filePath },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { resourceType: string; mimeType: string; status: string };
      };

      expect(result.details.resourceType).toBe("markdown");
      expect(result.details.mimeType).toBe("text/markdown");
      expect(result.details.status).toBe("ok");
    });

    it("detects HTML files (.html)", async () => {
      const rt = setup();
      const filePath = join(tempDir, "page.html");
      writeFileSync(filePath, "<html></html>");

      const result = (await rt.callTool(
        "preview",
        { source: filePath },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { resourceType: string; mimeType: string };
      };

      expect(result.details.resourceType).toBe("html");
      expect(result.details.mimeType).toBe("text/html");
    });

    it("detects PDF files (.pdf)", async () => {
      const rt = setup();
      const filePath = join(tempDir, "doc.pdf");
      writeFileSync(filePath, "%PDF-1.4");

      const result = (await rt.callTool(
        "preview",
        { source: filePath },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { resourceType: string; mimeType: string };
      };

      expect(result.details.resourceType).toBe("pdf");
      expect(result.details.mimeType).toBe("application/pdf");
    });

    it("falls back to 'text' for unknown extensions", async () => {
      const rt = setup();
      const filePath = join(tempDir, "data.xyz");
      writeFileSync(filePath, "custom content");

      const result = (await rt.callTool(
        "preview",
        { source: filePath },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { resourceType: string; mimeType: string };
      };

      expect(result.details.resourceType).toBe("text");
      expect(result.details.mimeType).toBe("text/plain");
    });

    it("detects URLs (http/https) without fetching non-local hosts", async () => {
      const rt = setup();
      // Non-local URL — should return as resourceType "url" without fetch
      const result = (await rt.callTool(
        "preview",
        { source: "https://example.com/page" },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { resourceType: string; status: string; absolutePath?: string };
      };

      expect(result.details.resourceType).toBe("url");
      expect(result.details.status).toBe("ok");
      expect(result.details.absolutePath).toBe("https://example.com/page");
    });

    it("returns not_found for non-existent files", async () => {
      const rt = setup();
      const result = (await rt.callTool(
        "preview",
        { source: join(tempDir, "missing.png") },
        rt.createContext({ cwd: tempDir }),
      )) as {
        content: Array<{ type: string; text: string }>;
        details: { status: string; error?: string };
      };

      expect(result.details.status).toBe("not_found");
      expect(result.details.error).toBe("file not found");
      expect(result.content[0].text).toContain("not found");
    });

    it("returns error for directories", async () => {
      const rt = setup();
      const dirPath = join(tempDir, "subdir");
      mkdirSync(dirPath);

      const result = (await rt.callTool(
        "preview",
        { source: dirPath },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { status: string; error?: string };
      };

      expect(result.details.status).toBe("error");
      expect(result.details.error).toBe("is a directory");
    });

    it("returns error when source is empty", async () => {
      const rt = setup();
      const result = (await rt.callTool(
        "preview",
        { source: "" },
        rt.createContext({ cwd: tempDir }),
      )) as {
        content: Array<{ type: string; text: string }>;
        details: { status: string; error?: string };
      };

      expect(result.details.status).toBe("error");
      expect(result.details.error).toBe("source required");
    });

    it("returns error when source is whitespace-only", async () => {
      const rt = setup();
      const result = (await rt.callTool(
        "preview",
        { source: "   " },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { status: string };
      };

      expect(result.details.status).toBe("error");
    });
  });

  describe("size formatting via tool result", () => {
    it("includes file size in details for existing files", async () => {
      const rt = setup();
      const filePath = join(tempDir, "data.txt");
      writeFileSync(filePath, "x".repeat(100));

      const result = (await rt.callTool(
        "preview",
        { source: filePath },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { size?: number; status: string };
      };

      expect(result.details.size).toBe(100);
      expect(result.details.status).toBe("ok");
    });
  });

  describe("title passthrough", () => {
    it("includes title in details when provided", async () => {
      const rt = setup();
      const filePath = join(tempDir, "img.png");
      writeFileSync(filePath, "fake-image");

      const result = (await rt.callTool(
        "preview",
        { source: filePath, title: "My Image" },
        rt.createContext({ cwd: tempDir }),
      )) as {
        details: { title?: string };
      };

      expect(result.details.title).toBe("My Image");
    });
  });

  describe("appendEntry tracking", () => {
    it("records preview events via appendEntry", async () => {
      const rt = setup();
      const filePath = join(tempDir, "test.md");
      writeFileSync(filePath, "# Test");

      await rt.callTool("preview", { source: filePath }, rt.createContext({ cwd: tempDir }));

      expect(rt.appendEntry).toHaveBeenCalledWith(
        "preview",
        expect.objectContaining({
          source: filePath,
          type: "markdown",
          status: "ok",
        }),
      );
    });
  });
});
