/**
 * Unit tests for InternalGit — the content-addressable object store.
 *
 * Tests:
 *   writeObject / readObject  — blob storage, deduplication, hash stability
 *   hasObject                 — existence checks
 *   writeTree / readTree      — tree serialization, round-trip
 *   listTreeFiles             — path+hash metadata only (0 content IO)
 *   readTreeFiles             — selective content reads
 *   computeDiff               — tree diffing (added/modified/deleted)
 *   diffTrees                 — hash-based tree diff
 *   hashContent               — FNV-1a determinism
 *   scanWorkingDir            — .gitignore, default ignores, size limits
 *   gc                        — garbage collection of unreferenced objects
 *   pruneOldObjects           — age-based pruning
 *   enforceLimit              — disk limit enforcement
 *   getStats / getStoreSize   — metrics
 *   createForProject          — project-scoped store namespacing
 *   rm                        — file removal
 */

import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeProjectHash,
  InternalGit,
  WRITE_TREE_YIELD_EVERY,
} from "../../../../extensions/_compat/file-store/internal-git";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  tempDirs.length = 0;
});

function makeTempDir(): string {
  const d = `/tmp/pi-git-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(d, { recursive: true });
  tempDirs.push(d);
  return d;
}

function makeGit(): InternalGit {
  return new InternalGit(makeTempDir());
}

// ═══════════════════════════════════════════════════════════════════════
// writeObject / readObject
// ═══════════════════════════════════════════════════════════════════════

describe("writeObject / readObject", () => {
  it("writes content and returns a hash", () => {
    const git = makeGit();
    const hash = git.writeObject("hello world");
    expect(hash).toBeTruthy();
    expect(typeof hash).toBe("string");
    expect(hash.length).toBeGreaterThanOrEqual(8);
  });

  it("reads back written content correctly", () => {
    const git = makeGit();
    const content = "test content with multiple lines\nline 2\nline 3";
    const hash = git.writeObject(content);
    expect(git.readObject(hash)).toBe(content);
  });

  it("deduplicates identical content (same hash)", () => {
    const git = makeGit();
    const content = "same content";
    const hash1 = git.writeObject(content);
    const hash2 = git.writeObject(content);
    expect(hash1).toBe(hash2);
  });

  it("produces different hashes for different content", () => {
    const git = makeGit();
    const hash1 = git.writeObject("content A");
    const hash2 = git.writeObject("content B");
    expect(hash1).not.toBe(hash2);
  });

  it("hash is deterministic across instances", () => {
    const git1 = makeGit();
    const git2 = makeGit();
    const content = "deterministic test";
    const hash1 = git1.writeObject(content);
    const hash2 = git2.writeObject(content);
    expect(hash1).toBe(hash2);
  });

  it("handles empty string content", () => {
    const git = makeGit();
    const hash = git.writeObject("");
    expect(git.readObject(hash)).toBe("");
  });

  it("handles unicode content", () => {
    const git = makeGit();
    const content = "你好世界\n日本語テスト\n🌍🚀\n";
    const hash = git.writeObject(content);
    expect(git.readObject(hash)).toBe(content);
  });

  it("handles large content", () => {
    const git = makeGit();
    const content = "x".repeat(100000);
    const hash = git.writeObject(content);
    expect(git.readObject(hash)).toBe(content);
  });

  it("can write tree type objects", () => {
    const git = makeGit();
    const hash = git.writeObject("tree-data", "tree");
    expect(git.readObject(hash)).toBe("tree-data");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// hasObject
// ═══════════════════════════════════════════════════════════════════════

describe("hasObject", () => {
  it("returns true for existing object", () => {
    const git = makeGit();
    const hash = git.writeObject("exists");
    expect(git.hasObject(hash)).toBe(true);
  });

  it("returns false for non-existent hash", () => {
    const git = makeGit();
    expect(git.hasObject("deadbeef")).toBe(false);
  });

  it("returns false for unknown hash prefix", () => {
    const git = makeGit();
    // Use a hash that won't collide with directory names
    expect(git.hasObject("zzzzzzzz")).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// writeTree / readTree
// ═══════════════════════════════════════════════════════════════════════

describe("writeTree / readTree", () => {
  it("writes a tree from file map and reads it back", () => {
    const git = makeGit();
    const files = new Map([
      ["a.txt", "content A"],
      ["b.txt", "content B"],
    ]);
    const { treeHash } = git.writeTree(files);

    const read = git.readTree(treeHash);
    expect(read).not.toBeNull();
    expect(read!.get("a.txt")).toBe("content A");
    expect(read!.get("b.txt")).toBe("content B");
  });

  it("returns null for non-existent tree hash", () => {
    const git = makeGit();
    expect(git.readTree("deadbeef")).toBeNull();
  });

  it("handles nested paths", () => {
    const git = makeGit();
    const files = new Map([
      ["src/index.ts", "export default 1"],
      ["src/utils/helpers.ts", "export const x = 1"],
      ["README.md", "# Project"],
    ]);
    const { treeHash } = git.writeTree(files);

    const read = git.readTree(treeHash);
    expect(read!.get("src/index.ts")).toBe("export default 1");
    expect(read!.get("src/utils/helpers.ts")).toBe("export const x = 1");
    expect(read!.get("README.md")).toBe("# Project");
  });

  it("deduplicates file blobs across trees", () => {
    const git = makeGit();
    const files1 = new Map([["a.txt", "same"]]);
    const files2 = new Map([
      ["a.txt", "same"],
      ["b.txt", "different"],
    ]);

    const { treeHash: tree1 } = git.writeTree(files1);
    const { treeHash: tree2 } = git.writeTree(files2);

    // Trees should have different hashes (different file sets)
    expect(tree1).not.toBe(tree2);

    // But the blob for "same" content should be identical
    const read1 = git.readTree(tree1);
    const read2 = git.readTree(tree2);
    expect(read1!.get("a.txt")).toBe("same");
    expect(read2!.get("a.txt")).toBe("same");
  });

  it("handles empty file map", () => {
    const git = makeGit();
    const { treeHash } = git.writeTree(new Map());
    const read = git.readTree(treeHash);
    // Empty tree → readTree returns empty map
    expect(read).not.toBeNull();
    expect(read!.size).toBe(0);
  });

  it("entries are sorted by path in tree data", () => {
    const git = makeGit();
    const files = new Map([
      ["z.txt", "z"],
      ["a.txt", "a"],
      ["m.txt", "m"],
    ]);
    const { treeHash } = git.writeTree(files);
    const treeData = git.readObject(treeHash);
    const lines = treeData.split("\n").filter((l) => l);
    const paths = lines.map((l) => l.split("\0")[0]);
    expect(paths).toEqual(["a.txt", "m.txt", "z.txt"]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// listTreeFiles
// ═══════════════════════════════════════════════════════════════════════

describe("listTreeFiles", () => {
  it("returns path-to-hash map without reading file contents", () => {
    const git = makeGit();
    const files = new Map([
      ["a.txt", "content A"],
      ["b.txt", "content B"],
    ]);
    const { treeHash } = git.writeTree(files);

    const listed = git.listTreeFiles(treeHash);
    expect(listed).not.toBeNull();
    expect(listed!.size).toBe(2);
    expect(listed!.has("a.txt")).toBe(true);
    expect(listed!.has("b.txt")).toBe(true);
    // Values are hashes, not content
    expect(listed!.get("a.txt")).not.toBe("content A");
  });

  it("returns null for non-existent tree", () => {
    const git = makeGit();
    expect(git.listTreeFiles("nonexistent")).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// readTreeFiles
// ═══════════════════════════════════════════════════════════════════════

describe("readTreeFiles", () => {
  it("reads only requested files from tree", () => {
    const git = makeGit();
    const files = new Map([
      ["a.txt", "A"],
      ["b.txt", "B"],
      ["c.txt", "C"],
    ]);
    const { treeHash } = git.writeTree(files);

    const result = git.readTreeFiles(treeHash, new Set(["a.txt", "c.txt"]));
    expect(result).not.toBeNull();
    expect(result!.size).toBe(2);
    expect(result!.get("a.txt")).toBe("A");
    expect(result!.get("c.txt")).toBe("C");
    expect(result!.has("b.txt")).toBe(false);
  });

  it("returns empty map for empty wanted set", () => {
    const git = makeGit();
    const { treeHash } = git.writeTree(new Map([["a.txt", "A"]]));
    const result = git.readTreeFiles(treeHash, new Set());
    expect(result).not.toBeNull();
    expect(result!.size).toBe(0);
  });

  it("returns null for non-existent tree", () => {
    const git = makeGit();
    expect(git.readTreeFiles("nonexistent", new Set(["a.txt"]))).toBeNull();
  });

  it("handles wanted paths not in tree gracefully", () => {
    const git = makeGit();
    const { treeHash } = git.writeTree(new Map([["a.txt", "A"]]));
    const result = git.readTreeFiles(treeHash, new Set(["nonexistent.txt"]));
    expect(result).not.toBeNull();
    expect(result!.size).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// computeDiff
// ═══════════════════════════════════════════════════════════════════════

describe("computeDiff", () => {
  it("detects added files", () => {
    const git = makeGit();
    const oldEntries = new Map([["a.txt", { path: "a.txt", hash: "h1" }]]);
    const newEntries = new Map([
      ["a.txt", { path: "a.txt", hash: "h1" }],
      ["b.txt", { path: "b.txt", hash: "h2" }],
    ]);

    const diff = git.computeDiff(oldEntries, newEntries);
    expect(diff.added).toEqual(["b.txt"]);
    expect(diff.modified).toEqual([]);
    expect(diff.deleted).toEqual([]);
  });

  it("detects modified files", () => {
    const git = makeGit();
    const oldEntries = new Map([["a.txt", { path: "a.txt", hash: "h1" }]]);
    const newEntries = new Map([["a.txt", { path: "a.txt", hash: "h2" }]]);

    const diff = git.computeDiff(oldEntries, newEntries);
    expect(diff.modified).toEqual(["a.txt"]);
    expect(diff.added).toEqual([]);
    expect(diff.deleted).toEqual([]);
  });

  it("detects deleted files", () => {
    const git = makeGit();
    const oldEntries = new Map([
      ["a.txt", { path: "a.txt", hash: "h1" }],
      ["b.txt", { path: "b.txt", hash: "h2" }],
    ]);
    const newEntries = new Map([["a.txt", { path: "a.txt", hash: "h1" }]]);

    const diff = git.computeDiff(oldEntries, newEntries);
    expect(diff.deleted).toEqual(["b.txt"]);
    expect(diff.added).toEqual([]);
    expect(diff.modified).toEqual([]);
  });

  it("detects all three change types simultaneously", () => {
    const git = makeGit();
    const oldEntries = new Map([
      ["keep.txt", { path: "keep.txt", hash: "h1" }],
      ["modify.txt", { path: "modify.txt", hash: "h2" }],
      ["delete.txt", { path: "delete.txt", hash: "h3" }],
    ]);
    const newEntries = new Map([
      ["keep.txt", { path: "keep.txt", hash: "h1" }],
      ["modify.txt", { path: "modify.txt", hash: "h4" }],
      ["add.txt", { path: "add.txt", hash: "h5" }],
    ]);

    const diff = git.computeDiff(oldEntries, newEntries);
    expect(diff.added).toEqual(["add.txt"]);
    expect(diff.modified).toEqual(["modify.txt"]);
    expect(diff.deleted).toEqual(["delete.txt"]);
  });

  it("returns empty diff for identical entries", () => {
    const git = makeGit();
    const entries = new Map([["a.txt", { path: "a.txt", hash: "h1" }]]);
    const diff = git.computeDiff(entries, entries);
    expect(diff.added).toEqual([]);
    expect(diff.modified).toEqual([]);
    expect(diff.deleted).toEqual([]);
  });

  it("results are sorted alphabetically", () => {
    const git = makeGit();
    const old = new Map<string, { path: string; hash: string }>();
    const newE = new Map<string, { path: string; hash: string }>();
    for (const name of ["z.txt", "a.txt", "m.txt"]) {
      newE.set(name, { path: name, hash: name });
    }
    const diff = git.computeDiff(old, newE);
    expect(diff.added).toEqual(["a.txt", "m.txt", "z.txt"]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// diffTrees
// ═══════════════════════════════════════════════════════════════════════

describe("diffTrees", () => {
  it("diffs two trees by hash", () => {
    const git = makeGit();
    const tree1 = git.writeTree(new Map([["a.txt", "v1"]]));
    const tree2 = git.writeTree(
      new Map([
        ["a.txt", "v1"],
        ["b.txt", "new"],
      ]),
    );

    const diff = git.diffTrees(tree1.treeHash, tree2.treeHash);
    expect(diff.added).toEqual(["b.txt"]);
    expect(diff.modified).toEqual([]);
    expect(diff.deleted).toEqual([]);
  });

  it("detects modifications via tree diff", () => {
    const git = makeGit();
    const tree1 = git.writeTree(new Map([["file.txt", "original"]]));
    const tree2 = git.writeTree(new Map([["file.txt", "modified"]]));

    const diff = git.diffTrees(tree1.treeHash, tree2.treeHash);
    expect(diff.modified).toEqual(["file.txt"]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// hashContent
// ═══════════════════════════════════════════════════════════════════════

describe("hashContent", () => {
  it("produces consistent hex hash", () => {
    const git = makeGit();
    const hash = git.hashContent("test content");
    expect(typeof hash).toBe("string");
    expect(hash.length).toBeGreaterThanOrEqual(8);
  });

  it("same content → same hash", () => {
    const git = makeGit();
    expect(git.hashContent("abc")).toBe(git.hashContent("abc"));
  });

  it("different content → different hash", () => {
    const git = makeGit();
    expect(git.hashContent("abc")).not.toBe(git.hashContent("abcd"));
  });

  it("matches writeObject hash for same content", () => {
    const git = makeGit();
    const content = "hash test";
    expect(git.hashContent(content)).toBe(git.writeObject(content));
  });
});

// ═══════════════════════════════════════════════════════════════════════
// scanWorkingDir
// ═══════════════════════════════════════════════════════════════════════

describe("scanWorkingDir", () => {
  it("scans text files in a directory", () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "A");
    writeFileSync(join(cwd, "b.txt"), "B");

    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.get("a.txt")).toBe("A");
    expect(files.get("b.txt")).toBe("B");
  });

  it("respects .gitignore", () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "keep.txt"), "keep");
    writeFileSync(join(cwd, "ignore.txt"), "ignore");
    writeFileSync(join(cwd, ".gitignore"), "ignore.txt\n");

    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.has("keep.txt")).toBe(true);
    expect(files.has("ignore.txt")).toBe(false);
  });

  it("ignores node_modules by default", () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, "node_modules"));
    writeFileSync(join(cwd, "node_modules", "dep.js"), "module.exports = 1");
    writeFileSync(join(cwd, "app.js"), "console.log('hi')");

    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.has("app.js")).toBe(true);
    expect(files.has("node_modules/dep.js")).toBe(false);
  });

  it("ignores binary file extensions by default", () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "code.ts"), "export const x = 1");
    writeFileSync(join(cwd, "image.png"), "fake png");

    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.has("code.ts")).toBe(true);
    expect(files.has("image.png")).toBe(false);
  });

  it("scans nested directories", () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, "src", "components"), { recursive: true });
    writeFileSync(join(cwd, "src", "index.ts"), "export {}");
    writeFileSync(join(cwd, "src", "components", "Button.tsx"), "export const B = 1");

    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.get("src/index.ts")).toBe("export {}");
    expect(files.get("src/components/Button.tsx")).toBe("export const B = 1");
  });

  it("ignores .pi directory", () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "config.json"), "{}");
    writeFileSync(join(cwd, "main.ts"), "console.log(1)");

    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.has("main.ts")).toBe(true);
    expect(files.has(".pi/config.json")).toBe(false);
  });

  it("skips files larger than 1MB", () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "small.txt"), "small");
    writeFileSync(join(cwd, "big.txt"), "x".repeat(1_000_001));

    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.has("small.txt")).toBe(true);
    expect(files.has("big.txt")).toBe(false);
  });

  it("returns empty map for empty directory", () => {
    const cwd = makeTempDir();
    const git = makeGit();
    const files = git.scanWorkingDir(cwd);
    expect(files.size).toBe(0);
  });

  it("returns empty map for non-existent directory", () => {
    const git = makeGit();
    const files = git.scanWorkingDir("/tmp/nonexistent-xyz-12345");
    expect(files.size).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// gc (garbage collection)
// ═══════════════════════════════════════════════════════════════════════

// 2026-11-28 起 gc 是真正的标记-清除：只有活跃集合能到达的对象受保护（外加刚写入不久的）。
// fork 的实现把所有树都当成受保护，结果什么都删不掉，store 无限长大。

describe("gc", () => {
  it("deletes unreferenced objects", async () => {
    const git = makeGit();
    // Write an unreferenced object
    const orphanHash = git.writeObject("orphan content");

    // Write a tree with a file
    const { treeHash } = git.writeTree(new Map([["a.txt", "content A"]]));

    // GC keeping only the tree
    const result = await git.gc(new Set([treeHash]), { minKeepMs: 0 });

    expect(result.deletedObjects).toBe(1);
    expect(git.hasObject(orphanHash)).toBe(false);
    // Tree and its referenced blob should survive
    expect(git.hasObject(treeHash)).toBe(true);
    expect(git.readTree(treeHash)!.get("a.txt")).toBe("content A");
  });

  it("preserves all objects referenced by active trees", async () => {
    const git = makeGit();
    const files = new Map([
      ["a.txt", "content A"],
      ["b.txt", "content B"],
    ]);
    const { treeHash } = git.writeTree(files);

    const _result = await git.gc(new Set([treeHash]));
    // Tree itself and both file blobs should survive
    expect(git.hasObject(treeHash)).toBe(true);
    const read = git.readTree(treeHash);
    expect(read!.get("a.txt")).toBe("content A");
    expect(read!.get("b.txt")).toBe("content B");
  });

  it("deletes orphan blobs not referenced by any active tree", async () => {
    const git = makeGit();
    // Write an orphan blob (not part of any tree)
    const orphanHash = git.writeObject("orphan blob");

    // Write a tree (this creates tree + its file blobs)
    const { treeHash } = git.writeTree(new Map([["a.txt", "tree content"]]));

    // GC with the tree as active
    const _result = await git.gc(new Set([treeHash]), { minKeepMs: 0 });

    // The orphan blob should be deleted
    expect(git.hasObject(orphanHash)).toBe(false);
    // The active tree survives
    expect(git.hasObject(treeHash)).toBe(true);
  });

  it("deletes nothing when all hashes are active", async () => {
    const git = makeGit();
    const { treeHash } = git.writeTree(new Map([["a.txt", "A"]]));
    const activeHashes = new Set([treeHash]);

    const _result = await git.gc(activeHashes, { minKeepMs: 0 });
    expect(git.hasObject(treeHash)).toBe(true);
  });

  it("collects a tree that is no longer active together with blobs only it referenced", async () => {
    const git = makeGit();
    const active = git.writeTree(
      new Map([
        ["a.txt", "same in both"],
        ["only-active.txt", "x"],
      ]),
    );
    const stale = git.writeTree(
      new Map([
        ["a.txt", "same in both"],
        ["only-stale.txt", "old version"],
      ]),
    );
    const sharedBlob = git.hashContent("same in both");
    const staleOnlyBlob = git.hashContent("old version");
    expect(git.hasObject(stale.treeHash)).toBe(true);

    const result = await git.gc(new Set([active.treeHash]), { minKeepMs: 0 });

    expect(git.hasObject(stale.treeHash)).toBe(false);
    expect(git.hasObject(staleOnlyBlob)).toBe(false);
    // 两个树共用的 blob 留着
    expect(git.hasObject(sharedBlob)).toBe(true);
    expect(git.hasObject(active.treeHash)).toBe(true);
    expect(result.deletedObjects).toBe(2);
  });

  it("keeps freshly written objects even when nothing references them yet", async () => {
    // 并发的另一个会话进程可能刚写下快照、还没把 step-snapshot 条目落到会话文件里；
    // 默认 2 天内写入的对象一律不动
    const git = makeGit();
    const justWritten = git.writeObject("written a moment ago");

    const result = await git.gc(new Set());

    expect(result.deletedObjects).toBe(0);
    expect(git.hasObject(justWritten)).toBe(true);
  });

  it("dryRun reports what would go without deleting it", async () => {
    const git = makeGit();
    const orphanHash = git.writeObject("orphan content");
    git.writeTree(new Map([["a.txt", "content A"]]));

    const dry = await git.gc(new Set(), { minKeepMs: 0, dryRun: true });
    expect(dry.deletedObjects).toBeGreaterThan(0);
    expect(git.hasObject(orphanHash)).toBe(true);

    const real = await git.gc(new Set(), { minKeepMs: 0 });
    expect(git.hasObject(orphanHash)).toBe(false);
    expect(real.deletedObjects).toBe(dry.deletedObjects);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// pruneOldObjects
// ═══════════════════════════════════════════════════════════════════════

describe("pruneOldObjects", () => {
  it("does not prune recent objects", async () => {
    const git = makeGit();
    git.writeObject("recent");

    const result = await git.pruneOldObjects(60 * 1000); // 1 minute
    expect(result.deletedObjects).toBe(0);
  });

  it("prunes objects older than maxAgeMs", async () => {
    const git = makeGit();
    // Write an orphan (unreferenced by any tree)
    const orphanHash = git.writeObject("old orphan");
    const { treeHash } = git.writeTree(new Map([["a.txt", "kept by the active tree"]]));

    // Prune with maxAge=0 and no fresh-object grace → everything is "old"
    const result = await git.pruneOldObjects(0, new Set([treeHash]), { minKeepMs: 0 });

    // Orphan pruned; the active tree and its blob stay
    expect(result.deletedObjects).toBe(1);
    expect(git.hasObject(orphanHash)).toBe(false);
    expect(git.readTree(treeHash)!.get("a.txt")).toBe("kept by the active tree");
  });

  it("protects active tree hashes even if old", async () => {
    const git = makeGit();
    const { treeHash } = git.writeTree(new Map([["a.txt", "A"]]));

    // Prune with maxAge=0 but protect the tree
    await git.pruneOldObjects(0, new Set([treeHash]));

    expect(git.hasObject(treeHash)).toBe(true);
  });

  it("no longer protects trees merely for being trees", async () => {
    // fork 的实现把所有树都加进保护集合，于是永远清不掉旧快照
    const git = makeGit();
    const { treeHash } = git.writeTree(new Map([["a.txt", "A"]]));

    const result = await git.pruneOldObjects(0, new Set(), { minKeepMs: 0 });

    expect(result.deletedObjects).toBeGreaterThan(0);
    expect(git.hasObject(treeHash)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// enforceLimit
// ═══════════════════════════════════════════════════════════════════════

describe("enforceLimit", () => {
  it("does nothing when store is under limit", async () => {
    const git = makeGit();
    git.writeObject("small");

    const result = await git.enforceLimit(1024 * 1024);
    expect(result.deletedObjects).toBe(0);
  });

  it("returns immediately when store is at limit", async () => {
    const git = makeGit();
    const { treeHash: _treeHash } = git.writeTree(new Map([["a.txt", "A"]]));
    const size = git.getStoreSize();

    const result = await git.enforceLimit(size);
    expect(result.deletedObjects).toBe(0);
  });

  it("brings an oversized store back under the limit by dropping stale snapshots", async () => {
    // fork 时代这条上限从未生效：所有树都被保护，366 MB 的项目 store 照样留着
    const git = makeGit();
    const active = git.writeTree(new Map([["keep.txt", "still referenced"]]));
    for (let index = 0; index < 5; index += 1) {
      git.writeTree(new Map([["stale.txt", `old snapshot ${index} ${"x".repeat(2048)}`]]));
    }
    const activeBytes =
      git.storedSizeOf(active.treeHash) + git.storedSizeOf(git.hashContent("still referenced"));
    // 上限卡在"活跃部分 + 旧快照的一半"：必须清掉一部分旧快照才降得下来
    const limit = activeBytes + Math.floor((git.getStoreSize() - activeBytes) / 2);

    const result = await git.enforceLimit(limit, new Set([active.treeHash]), { minKeepMs: 0 });

    expect(result.deletedObjects).toBeGreaterThan(0);
    expect(git.getStoreSize()).toBeLessThanOrEqual(limit);
    expect(git.readTree(active.treeHash)!.get("keep.txt")).toBe("still referenced");
  });

  it("never enforces the limit against active or freshly written objects", async () => {
    const git = makeGit();
    git.writeTree(new Map([["a.txt", "A"]]));

    const result = await git.enforceLimit(1, new Set());

    expect(result.deletedObjects).toBe(0);
    expect(git.getStoreSize()).toBeGreaterThan(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// getStats / getStoreSize
// ═══════════════════════════════════════════════════════════════════════

describe("getStats", () => {
  it("returns correct counts for empty store", () => {
    const git = makeGit();
    const stats = git.getStats();
    expect(stats.totalObjects).toBe(0);
    expect(stats.totalBytes).toBe(0);
    expect(stats.treeObjects).toBe(0);
    expect(stats.fileObjects).toBe(0);
  });

  it("returns correct counts after writing objects", () => {
    const git = makeGit();
    git.writeTree(
      new Map([
        ["a.txt", "A"],
        ["b.txt", "B"],
      ]),
    );

    const stats = git.getStats();
    // 2 file blobs + 1 tree = 3 objects
    expect(stats.totalObjects).toBe(3);
    expect(stats.fileObjects).toBe(2);
    expect(stats.treeObjects).toBe(1);
    expect(stats.totalBytes).toBeGreaterThan(0);
  });
});

describe("getStoreSize", () => {
  it("returns 0 for empty store", () => {
    const git = makeGit();
    expect(git.getStoreSize()).toBe(0);
  });

  it("returns positive size after writing objects", () => {
    const git = makeGit();
    git.writeObject("content with some size");
    expect(git.getStoreSize()).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// scanAllObjects
// ═══════════════════════════════════════════════════════════════════════

describe("scanAllObjects", () => {
  it("returns empty array for empty store", () => {
    const git = makeGit();
    expect(git.scanAllObjects()).toHaveLength(0);
  });

  it("returns metadata for all objects", () => {
    const git = makeGit();
    const hash1 = git.writeObject("content1");
    const hash2 = git.writeObject("content2");

    const objects = git.scanAllObjects();
    expect(objects).toHaveLength(2);
    const hashes = objects.map((o) => o.hash);
    expect(hashes).toContain(hash1);
    expect(hashes).toContain(hash2);
  });

  it("includes type metadata (file vs tree)", () => {
    const git = makeGit();
    git.writeObject("file content", "file");
    git.writeObject("tree-data", "tree");

    const objects = git.scanAllObjects();
    const types = objects.map((o) => o.type);
    expect(types).toContain("file");
    expect(types).toContain("tree");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// rm
// ═══════════════════════════════════════════════════════════════════════

describe("rm", () => {
  it("removes a file", () => {
    const cwd = makeTempDir();
    const filePath = join(cwd, "to-delete.txt");
    writeFileSync(filePath, "delete me");

    const git = makeGit();
    git.rm(filePath);

    expect(existsSync(filePath)).toBe(false);
  });

  it("does not throw for non-existent file", () => {
    const git = makeGit();
    expect(() => git.rm("/tmp/nonexistent-file-xyz")).not.toThrow();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// createForProject
// ═══════════════════════════════════════════════════════════════════════

describe("createForProject", () => {
  it("creates a project-scoped store", () => {
    const storeRoot = makeTempDir();
    const projectRoot = "/fake/project/path";

    const git = InternalGit.createForProject(storeRoot, projectRoot);

    expect(git).toBeInstanceOf(InternalGit);
    // Store directory should be namespaced by project hash
    const expectedDir = computeProjectHash(projectRoot);
    expect(existsSync(join(storeRoot, expectedDir))).toBe(true);
  });

  it("different projects get different store directories", () => {
    const storeRoot = makeTempDir();
    const git1 = InternalGit.createForProject(storeRoot, "/project/A");
    const git2 = InternalGit.createForProject(storeRoot, "/project/B");

    const hash1 = git1.writeObject("same content");
    const hash2 = git2.writeObject("same content");

    // Content hashes are the same (content-addressable)
    expect(hash1).toBe(hash2);
    // But both can read their objects
    expect(git1.readObject(hash1)).toBe("same content");
    expect(git2.readObject(hash2)).toBe("same content");
  });

  it("same project path always gets same store directory", () => {
    const hash1 = computeProjectHash("/same/project");
    const hash2 = computeProjectHash("/same/project");
    expect(hash1).toBe(hash2);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// computeProjectHash
// ═══════════════════════════════════════════════════════════════════════

describe("computeProjectHash", () => {
  it("returns 8-char hex string", () => {
    const hash = computeProjectHash("/some/path");
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
  });

  it("different paths produce different hashes", () => {
    expect(computeProjectHash("/path/A")).not.toBe(computeProjectHash("/path/B"));
  });

  it("same path produces same hash", () => {
    expect(computeProjectHash("/consistent")).toBe(computeProjectHash("/consistent"));
  });
});

// ═══════════════════════════════════════════════════════════════════════
// writeTreeAsync / metadata touch
// ═══════════════════════════════════════════════════════════════════════

describe("writeTreeAsync / metadata touch", () => {
  it("produces the same tree as writeTree, entry for entry", async () => {
    const git = makeGit();
    const files = new Map<string, string>();
    for (let i = 0; i < 1000; i += 1) {
      files.set(`src/file-${i}.ts`, `content ${i}\n`.repeat(20));
    }
    const sync = git.writeTree(files);
    const asyncResult = await git.writeTreeAsync(files);
    expect(asyncResult.treeHash).toBe(sync.treeHash);
    expect([...asyncResult.entries.entries()]).toEqual([...sync.entries.entries()]);
  });

  it("yields to the event loop between batches", async () => {
    const git = makeGit();
    const files = new Map<string, string>();
    for (let i = 0; i < WRITE_TREE_YIELD_EVERY * 3; i += 1) {
      files.set(`f${i}`, `c${i}`);
    }
    // 用同样的 setImmediate 队列计数：writeTreeAsync 每批让出一次，这里就能插进来
    let ticks = 0;
    let running = true;
    const tick = () => {
      if (!running) return;
      ticks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    await git.writeTreeAsync(files);
    running = false;
    expect(ticks).toBeGreaterThanOrEqual(2);
  });

  it("does not rewrite an existing object's metadata when the content is seen again", async () => {
    const git = makeGit();
    const hash = git.writeObject("stable content");
    const metadataFile = join(git.dir, "metadata", hash.slice(0, 2), hash.slice(2));
    expect(existsSync(metadataFile)).toBe(true);
    const before = statSync(metadataFile).mtimeMs;

    // 留出足以被毫秒级文件系统察觉的间隔：之后任何改写都会让 mtime 变化
    await new Promise((resolve) => setTimeout(resolve, 20));
    git.writeObject("stable content");
    git.writeTree(new Map([["a", "stable content"]]));
    expect(statSync(metadataFile).mtimeMs).toBe(before);
  });
});
