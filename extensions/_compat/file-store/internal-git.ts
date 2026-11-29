/**
 * fork 的 InternalGit 内容寻址对象存储。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，标签 fork-final-0.78.14）
 *   src/core/file-store/internal-git.ts
 * npm 依赖：ignore（与上游 @earendil-works/pi-coding-agent 1.6.1 自带的 7.0.8 同精确版本）。
 * 哈希算法（fnv1a-32）与树序列化（path\0hash 按 \n 连接）必须与 fork 逐字节一致，
 * 否则 fork 写下的 file-store 对象与 step-snapshot 哈希全部失配。
 *
 * 与 fork 的三处有意偏离（2026-11-28，用户要求 file-store"体积可控、只留最近版本"）：
 *  1. gc / pruneOldObjects / enforceLimit 是真正的标记-清除：只有活跃集合里的树（及它们
 *     能到达的 blob）受保护。fork 的实现把**所有**树都当成受保护，于是什么都删不掉——
 *     真实机器上 store 长到 2.4 GB / 27 万个文件 / 4.2 万个项目目录，100 MB 上限从未生效。
 *     活跃集合由 retention.ts 按保留策略算出来，这里只管清。
 *  2. 新对象可以 gzip 压缩存储（文件名多个 `.gz` 后缀）；读取时两种都在。fork 时代的
 *     运行时只认不带后缀的明文对象，看不到 `.gz` 对象——不会读出乱码，只是读不到。
 *  3. 刚写入不久的对象（minKeepMs）一律不清：并发的其它会话进程可能还在用。
 */
import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import ignore from "ignore";
import type { FileSystemCapability } from "./filesystem-capability";

export interface TreeEntry {
  path: string;
  hash: string;
}

export interface StepDiff {
  added: string[];
  modified: string[];
  deleted: string[];
}

export interface TreeSnapshot {
  treeHash: string;
  entries: Map<string, TreeEntry>;
}

export interface ObjectMetadata {
  hash: string;
  size: number;
  createdAt: number;
  accessedAt: number;
  type: "file" | "tree";
  /** 落盘的是不是 gzip 压缩件（内存里的 size 仍是解压后的长度） */
  compressed?: boolean;
}

export interface GCResult {
  deletedObjects: number;
  freedBytes: number;
  deletedHashes: string[];
}

export interface SweepOptions {
  /** 这么多毫秒内写入的对象一律不动；默认 2 天 */
  minKeepMs?: number;
  /** 只算不删 */
  dryRun?: boolean;
}

export interface CompressionOptions {
  /** 新对象是否 gzip 压缩落盘；默认 true */
  compress?: boolean;
  /** 小于这么多字节的对象不压（小文件省不出磁盘块，白费 CPU）；默认 1024 */
  compressMinBytes?: number;
}

const METADATA_DIR = "metadata";
const COMPRESSED_SUFFIX = ".gz";
/** fork 写下的对象没有这个选项；给一个保守默认值，免得误删并发写入 */
const DEFAULT_MIN_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

const SCAN_MAX_TOTAL_SIZE = 50 * 1024 * 1024;
const SCAN_MAX_FILE_COUNT = 5000;
const SCAN_MAX_DEPTH_NO_GIT = 3;
const MAX_FILE_SIZE = 1_000_000;
/** writeTreeAsync 每写这么多对象让出一次事件循环 */
export const WRITE_TREE_YIELD_EVERY = 128;

const DEFAULT_IGNORE_PATTERNS = [
  "node_modules/",
  ".git/",
  ".pi/",
  "dist/",
  "build/",
  ".DS_Store",
  "*.pyc",
  "__pycache__/",
  ".next/",
  ".nuxt/",
  "target/",
  ".gradle/",
  ".idea/",
  ".vscode/",
  "*.swp",
  "*.swo",
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.gif",
  "*.bmp",
  "*.ico",
  "*.webp",
  "*.svg",
  "*.mp4",
  "*.mov",
  "*.avi",
  "*.mkv",
  "*.webm",
  "*.mp3",
  "*.wav",
  "*.flac",
  "*.ogg",
  "*.zip",
  "*.tar",
  "*.gz",
  "*.bz2",
  "*.7z",
  "*.rar",
  "*.woff",
  "*.woff2",
  "*.ttf",
  "*.eot",
  "*.otf",
  "*.pdf",
  "*.doc",
  "*.docx",
  "*.xls",
  "*.xlsx",
  "*.ppt",
  "*.pptx",
  "*.exe",
  "*.dll",
  "*.so",
  "*.dylib",
  "*.wasm",
  "*.sqlite",
  "*.db",
  "*.db-shm",
  "*.db-wal",
  "*.sqlite-shm",
  "*.sqlite-wal",
];

interface ScanContext {
  totalSize: number;
  fileCount: number;
  limitReached: boolean;
}

function fnv1a(data: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    hash ^= data.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash.toString(16).padStart(8, "0");
}

export function computeProjectHash(projectRoot: string): string {
  return fnv1a(projectRoot);
}

export class InternalGit {
  private readonly storeDir: string;
  private readonly objectsDir: string;
  private readonly metadataDir: string;
  private readonly compression: Required<CompressionOptions>;

  constructor(storeDir: string, options?: CompressionOptions) {
    this.storeDir = storeDir;
    this.objectsDir = join(storeDir, "objects");
    this.metadataDir = join(storeDir, METADATA_DIR);
    this.compression = {
      compress: options?.compress ?? true,
      compressMinBytes: options?.compressMinBytes ?? 1024,
    };
    mkdirSync(this.objectsDir, { recursive: true });
    mkdirSync(this.metadataDir, { recursive: true });
  }

  /** store 目录（file-store/<projectKey>） */
  get dir(): string {
    return this.storeDir;
  }

  private plainObjectPath(hash: string): string {
    return join(this.objectsDir, hash.slice(0, 2), hash.slice(2));
  }

  private compressedObjectPath(hash: string): string {
    return `${this.plainObjectPath(hash)}${COMPRESSED_SUFFIX}`;
  }

  /** 对象实际落在哪个文件；两份都在时以明文为准（fork 写的）；都没有返回 null */
  private findObjectFile(hash: string): string | null {
    const plain = this.plainObjectPath(hash);
    if (existsSync(plain)) return plain;
    const compressed = this.compressedObjectPath(hash);
    return existsSync(compressed) ? compressed : null;
  }

  /**
   * 写对象：同一个内容的哈希已存在就直接复用。
   *
   * 已存在的对象不再改写元数据里的 `accessedAt`：那个字段没有任何读取方，而
   * `writeTree` 每一轮都要把整个工作区重新哈希一遍（会话开始的基线、每轮结束的快照
   * 都走这里），以前每个已存在的对象都要"读一次元数据 + 写一次元数据"——一千多个
   * 文件的项目一次扫描就是四五千次同步文件操作，直接卡住 CLI 的事件循环。
   */
  writeObject(content: string, type: "file" | "tree" = "file"): string {
    const hash = fnv1a(content);
    const now = Date.now();
    const existing = this.findObjectFile(hash);
    if (!existing) {
      mkdirSync(dirname(this.plainObjectPath(hash)), { recursive: true });
      const shouldCompress =
        this.compression.compress && content.length >= this.compression.compressMinBytes;
      writeFileSync(
        shouldCompress ? this.compressedObjectPath(hash) : this.plainObjectPath(hash),
        shouldCompress ? gzipSync(Buffer.from(content, "utf-8")) : content,
        shouldCompress ? undefined : "utf-8",
      );
      this.saveMetadata(hash, {
        hash,
        size: content.length,
        createdAt: now,
        accessedAt: now,
        type,
        ...(shouldCompress ? { compressed: true } : {}),
      });
    }
    return hash;
  }

  private saveMetadata(hash: string, metadata: ObjectMetadata): void {
    const file = join(this.metadataDir, hash.slice(0, 2), hash.slice(2));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(metadata), "utf-8");
  }

  private loadMetadata(hash: string): ObjectMetadata | null {
    try {
      return JSON.parse(
        readFileSync(join(this.metadataDir, hash.slice(0, 2), hash.slice(2)), "utf-8"),
      ) as ObjectMetadata;
    } catch {
      return null;
    }
  }

  private metadataPath(hash: string): string {
    return join(this.metadataDir, hash.slice(0, 2), hash.slice(2));
  }

  private deleteMetadata(hash: string): void {
    rmSync(this.metadataPath(hash), { force: true });
  }

  private deleteObject(hash: string): void {
    rmSync(this.plainObjectPath(hash), { force: true });
    rmSync(this.compressedObjectPath(hash), { force: true });
    this.deleteMetadata(hash);
  }

  /** 对象在磁盘上实际占的字节数（压缩件是压缩后的大小）；对象不存在返回 0 */
  storedSizeOf(hash: string): number {
    const file = this.findObjectFile(hash);
    if (!file) return 0;
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  }

  readObject(hash: string): string {
    const file = this.findObjectFile(hash) ?? this.plainObjectPath(hash);
    const raw = readFileSync(file);
    // UTF-8 文本不可能以 1f 8b 开头（1f 是控制符，8b 只会作为多字节序列的后续字节出现），
    // 所以这个魔数可以无歧义地区分 gzip 件和 fork 写的明文对象
    if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
      return gunzipSync(raw).toString("utf-8");
    }
    return raw.toString("utf-8");
  }

  hasObject(hash: string): boolean {
    return this.findObjectFile(hash) !== null;
  }

  isCompressed(hash: string): boolean {
    return !existsSync(this.plainObjectPath(hash)) && existsSync(this.compressedObjectPath(hash));
  }

  scanWorkingDir(cwd: string): Map<string, string> {
    const ig = ignore().add(DEFAULT_IGNORE_PATTERNS);
    const gitignorePath = join(cwd, ".gitignore");
    if (existsSync(gitignorePath)) {
      try {
        ig.add(readFileSync(gitignorePath, "utf-8"));
      } catch {}
    }

    const result = new Map<string, string>();
    const maxDepth = existsSync(join(cwd, ".git")) ? Infinity : SCAN_MAX_DEPTH_NO_GIT;
    const ctx: ScanContext = { totalSize: 0, fileCount: 0, limitReached: false };
    this.scanDir(cwd, cwd, ig, result, 0, maxDepth, ctx);
    return result;
  }

  async scanWorkingDirAsync(
    cwd: string,
    fs: FileSystemCapability,
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    signal?.throwIfAborted();
    const ig = ignore().add(DEFAULT_IGNORE_PATTERNS);
    const gitignorePath = join(cwd, ".gitignore");
    if (await fs.exists(gitignorePath)) {
      try {
        ig.add(await fs.readFileText(gitignorePath));
      } catch {}
    }

    const maxDepth = (await fs.exists(join(cwd, ".git"))) ? Infinity : SCAN_MAX_DEPTH_NO_GIT;
    const walkResult = await fs.walk(cwd, {
      maxDepth,
      ignore: DEFAULT_IGNORE_PATTERNS,
      maxFiles: SCAN_MAX_FILE_COUNT,
      maxSize: SCAN_MAX_TOTAL_SIZE,
      signal,
    });
    const selected: Array<{ path: string; relPath: string }> = [];
    let totalSize = 0;
    for (const entry of walkResult.entries) {
      signal?.throwIfAborted();
      if (entry.type !== "file") continue;
      const relPath = relative(cwd, entry.path);
      if (!relPath || relPath.startsWith("..") || ig.ignores(relPath) || entry.size > MAX_FILE_SIZE)
        continue;
      if (selected.length >= SCAN_MAX_FILE_COUNT || totalSize + entry.size > SCAN_MAX_TOTAL_SIZE)
        break;
      selected.push({ path: entry.path, relPath });
      totalSize += entry.size;
    }

    const result = new Map<string, string>();
    const reads = await fs.readBatch(
      selected.map((entry) => entry.path),
      { signal },
    );
    for (let index = 0; index < selected.length; index++) {
      signal?.throwIfAborted();
      const content = reads[index]?.content;
      if (content !== null && content !== undefined) {
        result.set(selected[index]!.relPath, content.toString("utf-8"));
      }
    }
    return result;
  }

  private scanDir(
    dir: string,
    root: string,
    ig: ReturnType<typeof ignore>,
    result: Map<string, string>,
    depth: number,
    maxDepth: number,
    ctx: ScanContext,
  ): void {
    if (ctx.limitReached || depth > maxDepth) return;

    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (ctx.limitReached) return;

      const fullPath = join(dir, entry.name.toString());
      const relPath = relative(root, fullPath);
      if (entry.isDirectory()) {
        if (ig.ignores(`${relPath}/`)) continue;
        this.scanDir(fullPath, root, ig, result, depth + 1, maxDepth, ctx);
        continue;
      }

      if (!entry.isFile() || ig.ignores(relPath) || ctx.fileCount >= SCAN_MAX_FILE_COUNT) {
        if (ctx.fileCount >= SCAN_MAX_FILE_COUNT) ctx.limitReached = true;
        continue;
      }

      try {
        const stat = statSync(fullPath);
        if (stat.size > MAX_FILE_SIZE) continue;
        if (ctx.totalSize + stat.size > SCAN_MAX_TOTAL_SIZE) {
          ctx.limitReached = true;
          return;
        }
        result.set(relPath, readFileSync(fullPath, "utf-8"));
        ctx.totalSize += stat.size;
        ctx.fileCount++;
      } catch {}
    }
  }

  writeTree(files: Map<string, string>): TreeSnapshot {
    const entries = new Map<string, TreeEntry>();
    for (const [path, content] of files) {
      const hash = this.writeObject(content, "file");
      entries.set(path, { path, hash });
    }
    return this.buildTree(entries);
  }

  /**
   * `writeTree` 的分批让出版：每写 `WRITE_TREE_YIELD_EVERY` 个对象就让一次事件循环。
   * 结果与 `writeTree` 逐字节一致。会话开始的基线快照和每轮结束的快照在 CLI 进程里跑，
   * 几千个文件一口气同步写会把流式输出、RPC 应答全部卡住；这里把同一段工作切成小段。
   */
  async writeTreeAsync(files: Map<string, string>, signal?: AbortSignal): Promise<TreeSnapshot> {
    const entries = new Map<string, TreeEntry>();
    let written = 0;
    for (const [path, content] of files) {
      if (written >= WRITE_TREE_YIELD_EVERY) {
        signal?.throwIfAborted();
        await new Promise<void>((resolve) => setImmediate(resolve));
        written = 0;
      }
      const hash = this.writeObject(content, "file");
      entries.set(path, { path, hash });
      written += 1;
    }
    return this.buildTree(entries);
  }

  private buildTree(entries: Map<string, TreeEntry>): TreeSnapshot {
    const treeData = [...entries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, entry]) => `${path}\0${entry.hash}`)
      .join("\n");
    const treeHash = this.writeObject(treeData, "tree");
    return { treeHash, entries };
  }

  readTree(treeHash: string): Map<string, string> | null {
    if (!this.hasObject(treeHash)) return null;
    const files = new Map<string, string>();
    for (const line of this.readObject(treeHash).split("\n")) {
      if (!line) continue;
      const sep = line.indexOf("\0");
      if (sep === -1) continue;
      const path = line.slice(0, sep);
      const hash = line.slice(sep + 1);
      if (this.hasObject(hash)) {
        files.set(path, this.readObject(hash));
      }
    }
    return files;
  }

  /**
   * Returns a Map of file paths to file content hashes from a tree, without
   * reading the actual file contents. Useful when only the file listing or
   * hash comparison is needed.
   * Disk IO: 1 tree read, 0 file content reads.
   */
  listTreeFiles(treeHash: string): Map<string, string> | null {
    if (!this.hasObject(treeHash)) return null;
    const files = new Map<string, string>();
    for (const line of this.readObject(treeHash).split("\n")) {
      if (!line) continue;
      const sep = line.indexOf("\0");
      if (sep === -1) continue;
      files.set(line.slice(0, sep), line.slice(sep + 1));
    }
    return files;
  }

  /**
   * Like readTree but only reads file contents for paths in the `wanted` set.
   * Skips reading file objects for paths not in the set, reducing disk IO
   * from O(N) to O(M) where M = |wanted|.
   */
  readTreeFiles(treeHash: string, wanted: Set<string>): Map<string, string> | null {
    if (!this.hasObject(treeHash)) return null;
    if (wanted.size === 0) return new Map();
    const files = new Map<string, string>();
    for (const line of this.readObject(treeHash).split("\n")) {
      if (!line) continue;
      const sep = line.indexOf("\0");
      if (sep === -1) continue;
      const path = line.slice(0, sep);
      if (!wanted.has(path)) continue;
      const hash = line.slice(sep + 1);
      if (this.hasObject(hash)) {
        files.set(path, this.readObject(hash));
      }
    }
    return files;
  }

  computeDiff(oldEntries: Map<string, TreeEntry>, newEntries: Map<string, TreeEntry>): StepDiff {
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];

    for (const [path, entry] of newEntries) {
      const old = oldEntries.get(path);
      if (!old) {
        added.push(path);
      } else if (old.hash !== entry.hash) {
        modified.push(path);
      }
    }

    for (const path of oldEntries.keys()) {
      if (!newEntries.has(path)) {
        deleted.push(path);
      }
    }

    return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
  }

  diffTrees(baselineHash: string, snapshotHash: string): StepDiff {
    return this.computeDiff(
      this.parseTreeEntries(this.readObject(baselineHash)),
      this.parseTreeEntries(this.readObject(snapshotHash)),
    );
  }

  private parseTreeEntries(treeData: string): Map<string, TreeEntry> {
    const entries = new Map<string, TreeEntry>();
    for (const line of treeData.split("\n")) {
      if (!line) continue;
      const sep = line.indexOf("\0");
      if (sep === -1) continue;
      const path = line.slice(0, sep);
      const hash = line.slice(sep + 1);
      entries.set(path, { path, hash });
    }
    return entries;
  }

  hashContent(content: string): string {
    return fnv1a(content);
  }

  /** 从给定树出发能到达的全部对象（树本身 + blob）；retention 按上限淘汰快照时要用 */
  reachableFrom(treeHashes: Iterable<string>): Set<string> {
    const reachable = new Set<string>();
    const pending = [...treeHashes];
    while (pending.length > 0) {
      const hash = pending.pop() as string;
      if (reachable.has(hash) || !this.hasObject(hash)) continue;
      reachable.add(hash);
      if (this.loadMetadata(hash)?.type !== "tree") continue;
      for (const line of this.readObject(hash).split("\n")) {
        if (!line) continue;
        const sep = line.indexOf("\0");
        if (sep !== -1) pending.push(line.slice(sep + 1));
      }
    }
    return reachable;
  }

  private sweep(
    shouldKeep: (object: ObjectMetadata, ageMs: number, graceMs: number) => boolean,
    options: SweepOptions,
  ): GCResult {
    // minKeepMs 为 0 = 不给宽限（测试 / 显式强制清理用）
    const graceMs = options.minKeepMs ?? DEFAULT_MIN_KEEP_MS;
    const result: GCResult = { deletedObjects: 0, freedBytes: 0, deletedHashes: [] };
    for (const object of this.scanAllObjects()) {
      if (shouldKeep(object, Date.now() - object.createdAt, graceMs)) continue;
      if (!options.dryRun) this.deleteObject(object.hash);
      result.deletedObjects++;
      result.freedBytes += object.size;
      result.deletedHashes.push(object.hash);
    }
    return result;
  }

  /**
   * 标记-清除：只保留 activeTreeHashes 能到达的对象，再加上刚写入不久的（minKeepMs）。
   * 不在活跃集合里的树，连同只有它引用的 blob，一起清掉。
   */
  async gc(activeTreeHashes: Set<string>, options: SweepOptions = {}): Promise<GCResult> {
    const keep = this.reachableFrom(activeTreeHashes);
    return this.sweep(
      (object, ageMs, graceMs) => keep.has(object.hash) || (graceMs > 0 && ageMs < graceMs),
      options,
    );
  }

  scanAllObjects(): ObjectMetadata[] {
    const objects: ObjectMetadata[] = [];
    const seen = new Set<string>();
    try {
      const prefixDirs = readdirSync(this.objectsDir, { withFileTypes: true });
      for (const prefixDir of prefixDirs) {
        if (!prefixDir.isDirectory()) continue;
        const prefix = prefixDir.name.toString();
        const suffixFiles = readdirSync(join(this.objectsDir, prefix), { withFileTypes: true });
        // 同一个哈希可能同时有明文和 .gz 两份（并发写入的瞬间）：按文件名排序，明文在前
        const names = suffixFiles
          .filter((suffixFile) => suffixFile.isFile())
          .map((suffixFile) => suffixFile.name.toString())
          .sort();
        for (const name of names) {
          const hash = prefix + name.replace(/\.gz$/, "");
          if (seen.has(hash)) continue;
          const metadata = this.loadMetadata(hash);
          if (metadata) {
            seen.add(hash);
            objects.push(metadata);
          }
        }
      }
    } catch {}
    return objects;
  }

  async pruneOldObjects(
    maxAgeMs = 30 * 24 * 60 * 60 * 1000,
    activeTreeHashes: Set<string> = new Set(),
    options: SweepOptions = {},
  ): Promise<GCResult> {
    const keep = this.reachableFrom(activeTreeHashes);
    return this.sweep(
      (object, ageMs, graceMs) =>
        keep.has(object.hash) || (graceMs > 0 && ageMs < graceMs) || ageMs < maxAgeMs,
      options,
    );
  }

  /** store 里对象文件在磁盘上的总字节数（压缩件按压缩后算） */
  getStoreSize(): number {
    let size = 0;
    try {
      const prefixDirs = readdirSync(this.objectsDir, { withFileTypes: true });
      for (const prefixDir of prefixDirs) {
        if (!prefixDir.isDirectory()) continue;
        const prefix = prefixDir.name.toString();
        const suffixFiles = readdirSync(join(this.objectsDir, prefix), { withFileTypes: true });
        for (const suffixFile of suffixFiles) {
          if (!suffixFile.isFile()) continue;
          try {
            size += statSync(join(this.objectsDir, prefix, suffixFile.name.toString())).size;
          } catch {}
        }
      }
    } catch {}
    return size;
  }

  /** 删除指定的对象（树或 blob），不管新不新；给"按上限逐个淘汰旧快照"用 */
  deleteObjects(hashes: Iterable<string>): GCResult {
    const result: GCResult = { deletedObjects: 0, freedBytes: 0, deletedHashes: [] };
    for (const hash of hashes) {
      const metadata = this.loadMetadata(hash);
      if (!metadata) continue;
      this.deleteObject(hash);
      result.deletedObjects++;
      result.freedBytes += metadata.size;
      result.deletedHashes.push(hash);
    }
    return result;
  }

  async enforceLimit(
    maxBytes = 100 * 1024 * 1024,
    activeTreeHashes: Set<string> = new Set(),
    options: SweepOptions = {},
  ): Promise<GCResult> {
    if (this.getStoreSize() <= maxBytes) {
      return { deletedObjects: 0, freedBytes: 0, deletedHashes: [] };
    }

    const result: GCResult = { deletedObjects: 0, freedBytes: 0, deletedHashes: [] };
    const absorb = (partial: GCResult) => {
      result.deletedObjects += partial.deletedObjects;
      result.freedBytes += partial.freedBytes;
      result.deletedHashes.push(...partial.deletedHashes);
    };
    for (const maxAgeMs of [7 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000]) {
      if (this.getStoreSize() <= maxBytes) break;
      absorb(await this.pruneOldObjects(maxAgeMs, activeTreeHashes, options));
    }
    if (this.getStoreSize() > maxBytes) {
      absorb(await this.gc(activeTreeHashes, options));
    }
    return result;
  }

  /**
   * 把磁盘上已有的明文对象压成 .gz（不小于 minBytes 的）。fork 时代写下的对象都是明文，
   * 迁移 / 例行维护时调一次。压了不省的反而不压。
   */
  compressExistingObjects(
    minBytes = this.compression.compressMinBytes,
    options: { dryRun?: boolean } = {},
  ): { compressed: number; savedBytes: number } {
    let compressed = 0;
    let savedBytes = 0;
    for (const object of this.scanAllObjects()) {
      const plain = this.plainObjectPath(object.hash);
      if (!existsSync(plain) || object.size < minBytes) continue;
      const before = statSync(plain).size;
      const gzipped = gzipSync(Buffer.from(readFileSync(plain, "utf-8"), "utf-8"));
      if (gzipped.length >= before) continue;
      if (!options.dryRun) {
        writeFileSync(this.compressedObjectPath(object.hash), gzipped);
        rmSync(plain, { force: true });
        this.saveMetadata(object.hash, { ...object, compressed: true });
      }
      compressed++;
      savedBytes += before - gzipped.length;
    }
    return { compressed, savedBytes };
  }

  /** 形状与 fork 一致（snapshot.stats 的通道回复就是这个，契约夹具按 4 个键对账） */
  getStats(): {
    totalObjects: number;
    totalBytes: number;
    treeObjects: number;
    fileObjects: number;
  } {
    const { totalObjects, totalBytes, treeObjects, fileObjects } = this.getStoreStats();
    return { totalObjects, totalBytes, treeObjects, fileObjects };
  }

  /** getStats 再加磁盘口径：压缩件个数、压缩后的磁盘占用 */
  getStoreStats(): {
    totalObjects: number;
    totalBytes: number;
    treeObjects: number;
    fileObjects: number;
    compressedObjects: number;
    storedBytes: number;
  } {
    const objects = this.scanAllObjects();
    return {
      totalObjects: objects.length,
      totalBytes: objects.reduce((sum, object) => sum + object.size, 0),
      treeObjects: objects.filter((object) => object.type === "tree").length,
      fileObjects: objects.filter((object) => object.type === "file").length,
      compressedObjects: objects.filter((object) => this.isCompressed(object.hash)).length,
      storedBytes: this.getStoreSize(),
    };
  }

  rm(path: string): void {
    rmSync(path, { force: true });
  }

  static createForProject(storeRoot: string, projectRoot: string): InternalGit {
    const storeDir = join(storeRoot, computeProjectHash(projectRoot));
    mkdirSync(storeDir, { recursive: true });
    return new InternalGit(storeDir);
  }
}
