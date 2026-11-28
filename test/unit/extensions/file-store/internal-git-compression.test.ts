/**
 * InternalGit 的压缩存储（2026-11-28 新增，偏离 fork 实现）。
 *
 * 用户要求 file-store "体积可控、能压缩"。做法：不小于 compressMinBytes 的新对象以 gzip
 * 落盘，文件名多个 `.gz` 后缀；读取时明文 / `.gz` 都认。fork 时代写下的明文对象原样可读，
 * fork 时代的运行时也读不坏 `.gz` 对象（它只找不带后缀的文件名，看不到而已）。
 *
 * 这里验证：往返一致、哈希不变、明文兼容、`.gz` 命名、统计口径、以及把存量明文压一遍。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { InternalGit } from "../../../../extensions/_compat/file-store/internal-git";

const tempDirs: string[] = [];

function makeStore(options?: { compress?: boolean; compressMinBytes?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-file-store-compression-"));
  tempDirs.push(dir);
  return { dir, git: new InternalGit(dir, options) };
}

/** 按 fork 运行时的写法落一个明文对象：objects/<2位>/<其余> + metadata/<2位>/<其余> */
function writeLegacyObject(dir: string, hash: string, content: string, createdAt = Date.now()) {
  for (const [sub, data] of [
    ["objects", undefined],
    [
      "metadata",
      JSON.stringify({
        hash,
        size: content.length,
        createdAt,
        accessedAt: createdAt,
        type: "file",
      }),
    ],
  ] as const) {
    const file = join(dir, sub, hash.slice(0, 2), hash.slice(2));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data ?? content, "utf-8");
  }
}

/** 一段压缩率高的"源码" */
function sourceLike(seed: number, lines = 200): string {
  return Array.from(
    { length: lines },
    (_, index) => `export const value${index} = ${seed}; // line ${index}`,
  ).join("\n");
}

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

describe("compressed object storage", () => {
  it("round-trips a large object through gzip with the same hash as before", () => {
    const { git } = makeStore();
    const content = sourceLike(7);

    const hash = git.writeObject(content);
    const tree = git.writeTree(new Map([["src/big.ts", content]]));

    expect(git.readObject(hash)).toBe(content);
    expect(git.readTree(tree.treeHash)!.get("src/big.ts")).toBe(content);
    // 哈希算法没变：fork 写下的 step-snapshot 哈希照样对得上
    expect(hash).toBe(git.hashContent(content));
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
  });

  it("stores large objects as .gz and small ones as plain text", () => {
    const { dir, git } = makeStore({ compressMinBytes: 1024 });
    const big = git.writeObject(sourceLike(1));
    const small = git.writeObject("tiny");

    expect(git.isCompressed(big)).toBe(true);
    expect(git.isCompressed(small)).toBe(false);
    const files = readdirSync(join(dir, "objects", big.slice(0, 2)));
    expect(files).toEqual([`${big.slice(2)}.gz`]);
  });

  it("actually saves disk space on compressible content", () => {
    const { dir, git } = makeStore({ compressMinBytes: 1024 });
    const content = sourceLike(2, 400);
    const hash = git.writeObject(content);
    const onDisk = statSync(join(dir, "objects", hash.slice(0, 2), `${hash.slice(2)}.gz`)).size;

    expect(onDisk).toBeLessThan(content.length / 4);
    // 统计里的 totalBytes 仍是解压后的长度，storedBytes 才是磁盘占用；
    // 通道回复用的 getStats 保持 fork 的 4 个键不变
    const stats = git.getStoreStats();
    expect(stats.totalBytes).toBe(content.length);
    expect(stats.storedBytes).toBe(onDisk);
    expect(stats.compressedObjects).toBe(1);
    expect(Object.keys(git.getStats()).sort()).toEqual([
      "fileObjects",
      "totalBytes",
      "totalObjects",
      "treeObjects",
    ]);
  });

  it("can be switched off", () => {
    const { git } = makeStore({ compress: false });
    const hash = git.writeObject(sourceLike(3));

    expect(git.isCompressed(hash)).toBe(false);
    expect(git.readObject(hash)).toBe(sourceLike(3));
  });

  it("reads plain-text objects written by the fork-era runtime", () => {
    const { dir, git } = makeStore();
    const legacy = "written by the old runtime\n";
    const hash = git.hashContent(legacy);
    writeLegacyObject(dir, hash, legacy);

    expect(git.hasObject(hash)).toBe(true);
    expect(git.isCompressed(hash)).toBe(false);
    expect(git.readObject(hash)).toBe(legacy);
    // 存量对象再写一次不会多出一份 .gz
    git.writeObject(legacy);
    expect(git.isCompressed(hash)).toBe(false);
  });

  it("content that starts with the gzip magic bytes is not mistaken for a compressed file", () => {
    // UTF-8 文本里 U+001F 后面跟 U+008B 会编成 1f c2 8b，不会是 1f 8b
    const { git } = makeStore({ compress: false });
    const tricky = "\u001f\u008b not gzip";

    const hash = git.writeObject(tricky);

    expect(git.readObject(hash)).toBe(tricky);
  });

  it("deleting an object removes both representations", () => {
    const { dir, git } = makeStore({ compressMinBytes: 1024 });
    const hash = git.writeObject(sourceLike(4));

    git.deleteObjects([hash]);

    expect(existsSync(join(dir, "objects", hash.slice(0, 2), `${hash.slice(2)}.gz`))).toBe(false);
    expect(existsSync(join(dir, "metadata", hash.slice(0, 2), hash.slice(2)))).toBe(false);
    expect(git.hasObject(hash)).toBe(false);
    expect(git.getStats().totalObjects).toBe(0);
  });
});

describe("compressExistingObjects", () => {
  function seedLegacyStore(minBytes = 1024) {
    const { dir, git } = makeStore({ compressMinBytes: minBytes });
    const contents = [sourceLike(10, 300), sourceLike(11, 300), "small legacy object"];
    const hashes = contents.map((content) => {
      const hash = git.hashContent(content);
      writeLegacyObject(dir, hash, content, 1);
      return hash;
    });
    return { dir, git, contents, hashes };
  }

  it("compresses legacy plain objects in place and leaves small ones alone", () => {
    const { dir, git, contents, hashes } = seedLegacyStore();

    const result = git.compressExistingObjects();

    expect(result.compressed).toBe(2);
    expect(result.savedBytes).toBeGreaterThan(0);
    expect(git.isCompressed(hashes[0])).toBe(true);
    expect(git.isCompressed(hashes[1])).toBe(true);
    expect(git.isCompressed(hashes[2])).toBe(false);
    for (const [index, content] of contents.entries()) {
      expect(git.readObject(hashes[index]!)).toBe(content);
    }
    // 明文件被替换掉，不是两份并存
    expect(existsSync(join(dir, "objects", hashes[0]!.slice(0, 2), hashes[0]!.slice(2)))).toBe(
      false,
    );
    expect(git.getStoreStats().compressedObjects).toBe(2);
  });

  it("dryRun leaves the store untouched", () => {
    const { dir, git, hashes, contents } = seedLegacyStore();

    const dry = git.compressExistingObjects(undefined, { dryRun: true });

    expect(dry.compressed).toBe(2);
    expect(git.isCompressed(hashes[0])).toBe(false);
    const plainPath = join(dir, "objects", hashes[0]!.slice(0, 2), hashes[0]!.slice(2));
    expect(readFileSync(plainPath, "utf-8")).toBe(contents[0]);
  });
});
