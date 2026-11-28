/**
 * @vitest-environment node
 *
 * output-guard head+tail 截断算法测试（来源：fork test/output-guard-truncation.test.ts）。
 *
 * 与 fork 版的差异：fork 的核心层测试把 collectLinesBudget / buildInlineNotice
 * 的实现拷贝进测试文件（测的是副本）；迁移时这两个函数（连同 truncateOutput）
 * 从扩展入口导出了，这里直接 import 扩展代码 —— 断言值与 fork 一致。
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
  buildInlineNotice,
  collectLinesBudget,
  truncateOutput,
} from "../../../../extensions/output-guard/index.ts";

describe("output-guard truncation: head+tail", () => {
  test("collectLinesBudget head: respects line limit", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    const result = collectLinesBudget(lines, 10, Infinity, "head");
    expect(result.lines).toHaveLength(10);
    expect(result.lines[0]).toBe("line 1");
    expect(result.lines[9]).toBe("line 10");
    expect(result.truncatedBy).toBe("lines");
  });

  test("collectLinesBudget head: respects byte limit", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    const result = collectLinesBudget(lines, 100, 40, "head");
    expect(result.lines.length).toBeLessThan(100);
    expect(result.truncatedBy).toBe("bytes");
  });

  test("collectLinesBudget tail: takes from the end", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    const result = collectLinesBudget(lines, 10, Infinity, "tail");
    expect(result.lines).toHaveLength(10);
    expect(result.lines[0]).toBe("line 91");
    expect(result.lines[9]).toBe("line 100");
  });

  test("collectLinesBudget tail: respects byte limit", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    const result = collectLinesBudget(lines, 100, 40, "tail");
    expect(result.lines.length).toBeLessThan(100);
    expect(result.truncatedBy).toBe("bytes");
  });

  test("buildInlineNotice: shows head+tail summary", () => {
    const notice = buildInlineNotice(5000, 1400, 600, 3000);
    expect(notice).toContain("3000 lines omitted");
    expect(notice).toContain("1400 head + 600 tail");
    expect(notice).toContain("5000 total");
  });

  test("head+tail together covers expected range", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`);
    const headLineBudget = 1400;
    const tailLineBudget = 600;

    const head = collectLinesBudget(lines, headLineBudget, Infinity, "head");
    const tailLinesSlice = lines.slice(5000 - tailLineBudget * 2);
    const tail = collectLinesBudget(tailLinesSlice, tailLineBudget, Infinity, "tail");

    expect(head.lines[0]).toBe("line 1");
    expect(head.lines[head.lines.length - 1]).toBe(`line ${headLineBudget}`);
    expect(tail.lines[tail.lines.length - 1]).toBe("line 5000");
    expect(head.lines.length + tail.lines.length).toBeLessThanOrEqual(5000);
  });

  test("no overlap between head and tail", () => {
    const total = 100;
    const headBudget = 70;
    const tailBudget = 30;
    const lines = Array.from({ length: total }, (_, i) => `line ${i}`);

    const head = collectLinesBudget(lines, headBudget, Infinity, "head");
    const tailLinesSlice = lines.slice(total - tailBudget * 2);
    const tail = collectLinesBudget(tailLinesSlice, tailBudget, Infinity, "tail");

    const headSet = new Set(head.lines);
    const overlap = tail.lines.filter((l) => headSet.has(l));
    expect(overlap).toHaveLength(0);
  });

  test("full output assembly: head + notice + tail", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `result ${i + 1}`);
    const headCount = 7;
    const tailCount = 3;

    const headText = lines.slice(0, headCount).join("\n");
    const tailText = lines.slice(lines.length - tailCount).join("\n");
    const notice = buildInlineNotice(100, headCount, tailCount, 90);

    const full = `${headText}\n\n${notice}\n\n${tailText}`;

    expect(full).toContain("result 1");
    expect(full).toContain("result 7");
    expect(full).toContain("90 lines omitted");
    expect(full).toContain("result 98");
    expect(full).toContain("result 100");
    expect(full).not.toContain("result 50");
  });

  test("truncateOutput: within limits is a no-op", () => {
    const config = {
      maxLines: 2000,
      maxBytes: 50 * 1024,
      findLimit: 100,
      lsLimit: 100,
      saveToFile: false,
    };
    const result = truncateOutput("short output\nsecond line", config, {
      cwd: "/tmp/truncate-test",
    });
    expect(result.truncated).toBe(false);
    expect(result.content).toBe("short output\nsecond line");
    expect(result.truncatedBy).toBeNull();
  });

  test("truncateOutput: saves full output to disk when saveToFile is on", () => {
    const base = "/tmp/truncate-test-project";
    mkdirSync(base, { recursive: true });
    const config = {
      maxLines: 5,
      maxBytes: 50 * 1024,
      findLimit: 100,
      lsLimit: 100,
      saveToFile: true,
    };
    const content = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join("\n");
    const result = truncateOutput(content, config, { cwd: `${base}/sub` });
    try {
      expect(result.truncated).toBe(true);
      expect(result.fullOutputPath).toBeTruthy();
      expect(existsSync(result.fullOutputPath!)).toBe(true);
      expect(readFileSync(result.fullOutputPath!, "utf-8")).toBe(content);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
