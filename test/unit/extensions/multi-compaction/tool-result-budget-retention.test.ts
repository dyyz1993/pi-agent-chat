/**
 * @vitest-environment node
 *
 * tool-result 落盘目录的保留上限（fork 原实现从不清理，`<tmpdir>/pi-tool-results/
 * <项目>/` 只增不减——违反"任何落盘/缓存结构必须有上限"的设计铁律）。
 *
 * 写新文件前先清：超过保留期的删掉；剩下的多于上限时删最旧的。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  budgetToolResults,
  DEFAULT_TOOL_RESULT_BUDGET_CONFIG,
  pruneSpillDir,
  TOOL_RESULT_MAX_FILES_PER_PROJECT,
  TOOL_RESULT_RETENTION_MS,
} from "../../../../extensions/_multi-compaction/tool-result-budget.ts";

const DAY = 24 * 60 * 60 * 1000;
let tempRoot = "";

function makeSpillFile(dir: string, name: string, ageMs: number, now = Date.now()): string {
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  writeFileSync(filePath, "x", "utf-8");
  const stamp = new Date(now - ageMs);
  utimesSync(filePath, stamp, stamp);
  return filePath;
}

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "pi-tool-budget-retention-"));
});

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("pruneSpillDir", () => {
  it("删掉超过保留期的文件，保留期内的不动", () => {
    const dir = path.join(tempRoot, "spill");
    const now = Date.now();
    const old = makeSpillFile(dir, "old.txt", TOOL_RESULT_RETENTION_MS + DAY, now);
    const edge = makeSpillFile(dir, "edge.txt", TOOL_RESULT_RETENTION_MS - 1000, now);
    const fresh = makeSpillFile(dir, "fresh.txt", 0, now);
    // 非落盘文件（后缀不同）不归它管
    const other = makeSpillFile(dir, "notes.json", 10 * DAY, now);

    const removed = pruneSpillDir(dir, now);

    expect(removed).toEqual([old]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(edge)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it("保留期内的文件超过上限时删最旧的，清理后不超过上限", () => {
    const dir = path.join(tempRoot, "spill");
    const now = Date.now();
    // 600 个都在保留期内，按年龄从新到旧创建（名字里带序号，便于断言）
    for (let i = 0; i < 600; i++)
      makeSpillFile(dir, `f${String(i).padStart(4, "0")}.txt`, 600 - i, now);
    const before = readdirSync(dir).length;
    expect(before).toBe(600);

    const removed = pruneSpillDir(dir, now);

    expect(removed).toHaveLength(600 - (TOOL_RESULT_MAX_FILES_PER_PROJECT - 1));
    const remaining = readdirSync(dir).sort();
    expect(remaining).toHaveLength(TOOL_RESULT_MAX_FILES_PER_PROJECT - 1);
    // 留下的是最新的那些
    expect(remaining.at(-1)).toBe("f0599.txt");
    expect(remaining[0]).toBe(
      `f${String(600 - (TOOL_RESULT_MAX_FILES_PER_PROJECT - 1)).padStart(4, "0")}.txt`,
    );
  });

  it("保留期内但没超上限时什么都不删", () => {
    const dir = path.join(tempRoot, "spill");
    const now = Date.now();
    for (let i = 0; i < 10; i++) makeSpillFile(dir, `f${i}.txt`, i, now);
    expect(pruneSpillDir(dir, now)).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(10);
  });

  it("目录不存在或为空时不抛错", () => {
    expect(pruneSpillDir(path.join(tempRoot, "missing"), Date.now())).toEqual([]);
    const empty = path.join(tempRoot, "empty");
    mkdirSync(empty, { recursive: true });
    expect(pruneSpillDir(empty, Date.now())).toEqual([]);
  });
});

describe("budgetToolResults 写新文件前清理落盘目录", () => {
  it("持久化一条超大结果时，目录里过期的旧文件被清掉，新文件写入", () => {
    const projectDir = path.join(tempRoot, "project-a");
    mkdirSync(projectDir, { recursive: true });
    const tmpDir = path.join(tempRoot, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    const now = Date.now();
    const slug = projectDir.replace(/[/\\]/g, "-").replace(/^-/, "");
    const spillDir = path.join(tmpDir, "pi-tool-results", slug);
    const expired = makeSpillFile(
      spillDir,
      "bash-ancient.txt",
      TOOL_RESULT_RETENTION_MS + DAY,
      now,
    );
    const recent = makeSpillFile(spillDir, "bash-recent.txt", DAY, now);

    const huge = "x".repeat(DEFAULT_TOOL_RESULT_BUDGET_CONFIG.maxResultChars + 50_000);
    const messages = [
      {
        role: "toolResult" as const,
        toolCallId: "call-1",
        toolName: "bash",
        content: [{ type: "text" as const, text: huge }],
        isError: false,
        timestamp: now,
      },
    ];
    const result = budgetToolResults(messages, DEFAULT_TOOL_RESULT_BUDGET_CONFIG, {
      cwd: projectDir,
      tmpDir,
      now,
    });

    expect(result).toBeDefined();
    expect(String(result!.messages[0]!.content[0]!.text)).toContain("[persisted-output:");
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(
      readdirSync(spillDir).some((name) => name.startsWith("bash-") && name !== "bash-recent.txt"),
    ).toBe(true);
  });
});
