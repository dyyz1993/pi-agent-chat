/**
 * fork 的 FileSnapshotManager —— 逐字节搬运（除本头注释与依赖路径外未改动）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，标签 fork-final-0.78.14）
 *   src/core/file-store/file-snapshot-manager.ts
 * npm 依赖：diff（与上游 1.6.1 自带的 8.0.4 同精确版本）。
 * SessionEntry 类型改用上游 @earendil-works/pi-coding-agent 的同名类型：两边的
 * SessionEntryBase（type/id/parentId/timestamp）与 CustomEntry（type:"custom" +
 * customType + data?）字段完全一致，本类只消费 custom 快照条目与 id/parentId/
 * timestamp，上游联合里多出的 UsageEntry/ContextEditEntry、缺少的
 * SystemEventEntry/DeletionEntry 等成员不影响行为（见 test 的 entries 构造）。
 */
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Diff from "diff";
import {
  createLocalFileSystemCapability,
  type FileSystemCapability,
} from "./filesystem-capability";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { InternalGit, TreeEntry } from "./internal-git";

export interface StepSnapshotData {
  baselineTreeHash: string | null;
  snapshotTreeHash: string;
  diff: { added: string[]; modified: string[]; deleted: string[] } | null;
  turnIndex: number;
}

export interface ModifiedFileInfo {
  path: string;
  status: "added" | "modified" | "deleted";
  turnIndex: number;
  entryId: string;
}

export interface FileDiffInfo {
  path: string;
  oldContent: string | null;
  newContent: string | null;
  oldHash: string | null;
  newHash: string | null;
  unifiedDiff: string;
}

export interface RestoreResult {
  restored: string[];
  deleted: string[];
  skipped: string[];
  dirty: string[];
  forceRestored: string[];
}

export interface BatchDiffResult {
  files: Array<{
    path: string;
    status: "added" | "modified" | "deleted";
    diff: FileDiffInfo | null;
  }>;
  summary: {
    totalFiles: number;
    added: number;
    modified: number;
    deleted: number;
  };
}

export interface FileHistoryEntry {
  entryId: string;
  turnIndex: number;
  timestamp: string;
  status: "added" | "modified" | "deleted";
  snapshotHash: string;
  previousHash: string | null;
}

export interface LiveChange {
  path: string;
  status: "added" | "modified" | "deleted";
  diff: { oldContent: string | null; newContent: string | null } | null;
}

interface SnapshotWithEntryId extends StepSnapshotData {
  entryId: string;
  timestamp: string;
}

const FILE_SIZE_LIMIT = 1024 * 1024;

function readFilteredWorkingDir(git: InternalGit, cwd: string): Map<string, string> {
  const all = git.scanWorkingDir(cwd);
  const filtered = new Map<string, string>();
  for (const [path, content] of all) {
    if (content.length <= FILE_SIZE_LIMIT) {
      filtered.set(path, content);
    }
  }
  return filtered;
}

async function readFilteredWorkingDirAsync(
  git: InternalGit,
  cwd: string,
  fs: FileSystemCapability,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const all = await git.scanWorkingDirAsync(cwd, fs, signal);
  const filtered = new Map<string, string>();
  for (const [path, content] of all) {
    if (content.length <= FILE_SIZE_LIMIT) {
      filtered.set(path, content);
    }
  }
  return filtered;
}

function readDiskFile(cwd: string, filePath: string): string | null {
  try {
    const absolutePath = join(cwd, filePath);
    const stat = lstatSync(absolutePath);
    if (stat.size > FILE_SIZE_LIMIT) return null;
    return readFileSync(absolutePath, "utf-8");
  } catch {
    return null;
  }
}

async function readDiskFileAsync(
  cwd: string,
  filePath: string,
  fs: FileSystemCapability,
): Promise<string | null> {
  try {
    const absolutePath = join(cwd, filePath);
    const stat = await fs.stat(absolutePath);
    if (stat.size > FILE_SIZE_LIMIT || !stat.isFile()) return null;
    return await fs.readFileText(absolutePath);
  } catch {
    return null;
  }
}

function generateUnifiedDiff(
  oldContent: string | null,
  newContent: string | null,
  filePath: string,
): string {
  const oldStr = oldContent ?? "";
  const newStr = newContent ?? "";
  if (oldStr === newStr) return "";
  return Diff.createTwoFilesPatch(filePath, filePath, oldStr, newStr, undefined, undefined, {
    context: 3,
    headerOptions: Diff.FILE_HEADERS_ONLY,
  });
}

export class FileSnapshotManager {
  private readonly git: InternalGit;
  private readonly workspaceFsProvider: () => FileSystemCapability;
  private sessionStartTreeHash: string | null = null;
  private lastCommittedTreeHash: string | null = null;
  private turnIndex = 0;
  private snapshotIndex = new Map<string, SnapshotWithEntryId>();
  private turnIndexMap = new Map<number, string>();
  private initialized = false;
  /** 后台拍摄中的会话开始基线（startInitializeAsync 发起）；需要基线的操作先等它 */
  private pendingInit: Promise<void> | null = null;
  private pendingInitRaw: Promise<void> | null = null;
  private pendingWorkingDirScan: { cwd: string; files: Map<string, string> } | null = null;
  private treeCache = new Map<string, { tree: Map<string, string>; at: number }>();
  private readonly MAX_CACHED_TREES = 10;

  constructor(
    git: InternalGit,
    options?: { workspaceFs?: FileSystemCapability | (() => FileSystemCapability | undefined) },
  ) {
    this.git = git;
    const workspaceFs = options?.workspaceFs;
    this.workspaceFsProvider =
      typeof workspaceFs === "function"
        ? () => workspaceFs() ?? createLocalFileSystemCapability()
        : () => workspaceFs ?? createLocalFileSystemCapability();
  }

  private getWorkspaceFs(): FileSystemCapability {
    return this.workspaceFsProvider();
  }

  initialize(cwd: string): void {
    if (this.initialized || this.snapshotIndex.size > 0) return;
    this.initialized = true;
    const files = readFilteredWorkingDir(this.git, cwd);
    this.sessionStartTreeHash = files.size > 0 ? this.git.writeTree(files).treeHash : null;
    this.lastCommittedTreeHash = null;
    this.turnIndex = 0;
  }

  /** 等基线就绪（失败原样抛出）；进行中的后台拍摄被共享，不会重复扫工作区 */
  async initializeAsync(cwd: string, _signal?: AbortSignal): Promise<void> {
    this.runInitializeAsync(cwd);
    const raw = this.pendingInitRaw;
    if (raw) await raw;
  }

  /**
   * 后台拍摄会话开始基线，立即返回，不阻塞调用方。
   *
   * session_start 钩子是上游 `switch_session` 应答前要等的一环：以前在这里
   * `await initializeAsync()`，预热池命中后的切换也要等整个工作区扫完
   * （一千多个文件的项目 0.4–0.9 s）。现在改成：这里只发起，真正依赖基线的操作
   * （每轮结束的快照、回滚、实时 diff）在 ensureInitializedAsync 里等它；
   * file-snapshot 扩展另在首个工具调用前等它，保证基线不会把首轮改动扫进去。
   */
  startInitializeAsync(cwd: string): void {
    void this.runInitializeAsync(cwd);
  }

  /**
   * 唯一的初始化入口。`pendingInitRaw` 失败时拒绝（给 initializeAsync 的调用方），
   * `pendingInit` 是同一拍摄的"吞掉失败"镜像（给 session_start 钩子和 whenReady：
   * 它们不处理拒绝，不该冒成 unhandledRejection）。拍摄结束两个引用一起清掉，
   * 失败后的下一次依赖方会重新发起。
   */
  private runInitializeAsync(cwd: string): Promise<void> {
    if (this.pendingInit) return this.pendingInit;
    if (this.initialized || this.snapshotIndex.size > 0) return Promise.resolve();
    const raw = (async () => {
      try {
        const files = await readFilteredWorkingDirAsync(this.git, cwd, this.getWorkspaceFs());
        const { treeHash } = await this.git.writeTreeAsync(files);
        this.sessionStartTreeHash = files.size > 0 ? treeHash : null;
        this.lastCommittedTreeHash = null;
        this.turnIndex = 0;
        // 基线真的落地才算初始化完成：进行中的拍摄不能让依赖方误以为基线已就绪
        this.initialized = true;
      } catch (error) {
        this.initialized = false;
        throw error;
      }
    })();
    this.pendingInitRaw = raw;
    this.pendingInit = raw
      .finally(() => {
        if (this.pendingInitRaw === raw) {
          this.pendingInitRaw = null;
          this.pendingInit = null;
        }
      })
      .catch(() => undefined);
    return this.pendingInit;
  }

  /** 会话开始基线是否拍完；没在拍就立即落定（拍摄失败也落定，由后续操作重试） */
  whenReady(): Promise<void> {
    return this.pendingInit ?? Promise.resolve();
  }

  async reinitializeWorkspaceAsync(cwd: string): Promise<void> {
    if (this.snapshotIndex.size > 0) return;
    this.initialized = false;
    this.sessionStartTreeHash = null;
    this.lastCommittedTreeHash = null;
    this.pendingWorkingDirScan = null;
    await this.initializeAsync(cwd);
  }

  private async ensureInitializedAsync(cwd: string, signal?: AbortSignal): Promise<void> {
    if (this.pendingInit) await this.pendingInit;
    if (this.initialized || this.snapshotIndex.size > 0) return;
    await this.initializeAsync(cwd, signal);
  }

  getLiveChanges(cwd: string): LiveChange[] {
    const currentFiles = readFilteredWorkingDir(this.git, cwd);
    const baselineHash = this.lastCommittedTreeHash ?? this.sessionStartTreeHash;
    const baselineFiles = this.readTree(baselineHash);

    const changes: LiveChange[] = [];

    for (const [path, content] of currentFiles) {
      const oldContent = baselineFiles.get(path);
      if (oldContent === undefined) {
        changes.push({ path, status: "added", diff: { oldContent: null, newContent: content } });
      } else if (oldContent !== content) {
        changes.push({ path, status: "modified", diff: { oldContent, newContent: content } });
      }
    }

    for (const [path, oldContent] of baselineFiles) {
      if (!currentFiles.has(path)) {
        changes.push({ path, status: "deleted", diff: { oldContent, newContent: null } });
      }
    }

    return changes;
  }

  async getLiveChangesAsync(cwd: string, signal?: AbortSignal): Promise<LiveChange[]> {
    await this.ensureInitializedAsync(cwd, signal);
    const currentFiles = await readFilteredWorkingDirAsync(
      this.git,
      cwd,
      this.getWorkspaceFs(),
      signal,
    );
    this.pendingWorkingDirScan = { cwd, files: currentFiles };
    const baselineHash = this.lastCommittedTreeHash ?? this.sessionStartTreeHash;
    const baselineFiles = this.readTree(baselineHash);

    const changes: LiveChange[] = [];

    for (const [path, content] of currentFiles) {
      const oldContent = baselineFiles.get(path);
      if (oldContent === undefined) {
        changes.push({ path, status: "added", diff: { oldContent: null, newContent: content } });
      } else if (oldContent !== content) {
        changes.push({ path, status: "modified", diff: { oldContent, newContent: content } });
      }
    }

    for (const [path, oldContent] of baselineFiles) {
      if (!currentFiles.has(path)) {
        changes.push({ path, status: "deleted", diff: { oldContent, newContent: null } });
      }
    }

    return changes;
  }

  onTurnEnd(
    cwd: string,
    turnIndex: number,
    appendEntry: (type: string, data: unknown) => string,
  ): void {
    this.pendingWorkingDirScan = null;
    const files = readFilteredWorkingDir(this.git, cwd);
    const { treeHash: snapshotTreeHash, entries: newEntries } = this.git.writeTree(files);
    const compareTo = this.lastCommittedTreeHash ?? this.sessionStartTreeHash;
    const oldEntries = compareTo
      ? this.parseTreeEntriesFromHash(compareTo)
      : new Map<string, TreeEntry>();
    const diff = this.git.computeDiff(oldEntries, newEntries);
    const hasChanges = diff.added.length > 0 || diff.modified.length > 0 || diff.deleted.length > 0;
    if (!hasChanges) {
      this.turnIndex = turnIndex + 1;
      return;
    }

    const entryId = appendEntry("step-snapshot", {
      baselineTreeHash: compareTo,
      snapshotTreeHash,
      diff,
      turnIndex,
    });
    this.snapshotIndex.set(entryId, {
      baselineTreeHash: compareTo,
      snapshotTreeHash,
      diff,
      turnIndex,
      entryId,
      timestamp: new Date().toISOString(),
    });
    this.turnIndexMap.set(turnIndex, entryId);
    this.lastCommittedTreeHash = snapshotTreeHash;
    this.turnIndex = turnIndex + 1;
  }

  async onTurnEndAsync(
    cwd: string,
    turnIndex: number,
    appendEntry: (type: string, data: unknown) => string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.ensureInitializedAsync(cwd, signal);
      signal?.throwIfAborted();
      const files =
        this.pendingWorkingDirScan?.cwd === cwd
          ? this.pendingWorkingDirScan.files
          : await readFilteredWorkingDirAsync(this.git, cwd, this.getWorkspaceFs(), signal);
      signal?.throwIfAborted();
      const { treeHash: snapshotTreeHash, entries: newEntries } = await this.git.writeTreeAsync(
        files,
        signal,
      );
      const compareTo = this.lastCommittedTreeHash ?? this.sessionStartTreeHash;
      const oldEntries = compareTo
        ? this.parseTreeEntriesFromHash(compareTo)
        : new Map<string, TreeEntry>();
      const diff = this.git.computeDiff(oldEntries, newEntries);
      const hasChanges =
        diff.added.length > 0 || diff.modified.length > 0 || diff.deleted.length > 0;
      if (!hasChanges) {
        this.turnIndex = turnIndex + 1;
        return;
      }

      const entryId = appendEntry("step-snapshot", {
        baselineTreeHash: compareTo,
        snapshotTreeHash,
        diff,
        turnIndex,
      });
      this.snapshotIndex.set(entryId, {
        baselineTreeHash: compareTo,
        snapshotTreeHash,
        diff,
        turnIndex,
        entryId,
        timestamp: new Date().toISOString(),
      });
      this.turnIndexMap.set(turnIndex, entryId);
      this.lastCommittedTreeHash = snapshotTreeHash;
      this.turnIndex = turnIndex + 1;
    } finally {
      this.pendingWorkingDirScan = null;
    }
  }

  rebuildIndex(entries: SessionEntry[], leafId?: string | null): void {
    this.snapshotIndex.clear();
    this.turnIndexMap.clear();
    this.lastCommittedTreeHash = null;
    this.sessionStartTreeHash = null;
    this.turnIndex = 0;
    this.initialized = false;
    this.pendingWorkingDirScan = null;

    // Build a Set of all entry IDs on the path from leaf to root (O(n) instead of O(n²))
    const pathIdSet = new Set<string>();
    if (leafId) {
      const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
      let current: string | null = leafId;
      while (current !== null) {
        pathIdSet.add(current);
        const entry = byId.get(current);
        if (!entry) break;
        current = entry.parentId;
      }
    }

    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== "step-snapshot") continue;
      if (leafId && !pathIdSet.has(entry.id)) continue;

      const data = entry.data as StepSnapshotData | undefined;
      if (!data) continue;
      if (this.sessionStartTreeHash === null && this.lastCommittedTreeHash === null) {
        this.sessionStartTreeHash = data.baselineTreeHash ?? "";
      }

      this.snapshotIndex.set(entry.id, { ...data, entryId: entry.id, timestamp: entry.timestamp });
      this.turnIndexMap.set(data.turnIndex, entry.id);
      this.lastCommittedTreeHash = data.snapshotTreeHash;
      this.turnIndex = Math.max(this.turnIndex, data.turnIndex + 1);
    }
  }

  getLatestSnapshotOnPath(entries: SessionEntry[], leafId: string | null): StepSnapshotData | null {
    if (!leafId) return null;
    // Build path Set once (O(n)) instead of calling isOnPathTo for each snapshot
    const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
    const pathIdSet = new Set<string>();
    let cur: string | null = leafId;
    while (cur !== null) {
      pathIdSet.add(cur);
      const e = byId.get(cur);
      if (!e) break;
      cur = e.parentId;
    }
    const snapshots: StepSnapshotData[] = [];
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== "step-snapshot") continue;
      if (!pathIdSet.has(entry.id)) continue;
      snapshots.push(entry.data as StepSnapshotData);
    }
    if (snapshots.length > 0) return snapshots.at(-1) ?? null;

    const children: StepSnapshotData[] = [];
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== "step-snapshot") continue;
      if (entry.parentId !== leafId) continue;
      children.push(entry.data as StepSnapshotData);
    }
    return children.at(-1) ?? null;
  }

  /**
   * Get the snapshot data for a specific entry ID.
   * Returns null if no snapshot was recorded for the given entry.
   */
  getSnapshotAtEntry(entryId: string): StepSnapshotData | null {
    const snap = this.snapshotIndex.get(entryId);
    if (!snap) return null;
    return {
      baselineTreeHash: snap.baselineTreeHash,
      snapshotTreeHash: snap.snapshotTreeHash,
      diff: snap.diff,
      turnIndex: snap.turnIndex,
    };
  }

  getLatestSnapshotEntryId(): string | null {
    return [...this.snapshotIndex.keys()].at(-1) ?? null;
  }

  resolveSnapshotEntryIdForTarget(targetEntryId: string, entries: SessionEntry[]): string | null {
    if (this.snapshotIndex.has(targetEntryId)) return targetEntryId;
    const pathSnap = this.getLatestSnapshotOnPath(entries, targetEntryId);
    if (pathSnap) {
      for (const [entryId, snapshot] of this.snapshotIndex.entries()) {
        if (snapshot.snapshotTreeHash === pathSnap.snapshotTreeHash) {
          return entryId;
        }
      }
    }

    const children: Array<{ entryId: string; data: StepSnapshotData }> = [];
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== "step-snapshot") continue;
      if (entry.parentId !== targetEntryId) continue;
      children.push({ entryId: entry.id, data: entry.data as StepSnapshotData });
    }
    if (children.length > 0) {
      return children[children.length - 1].entryId;
    }

    return null;
  }

  resolveTargetTreeHash(targetEntryId: string, entries: SessionEntry[]): string | null {
    const snapshot = this.snapshotIndex.get(targetEntryId);
    if (snapshot) {
      console.log(
        `[rollback] resolveTargetTreeHash: direct snapshot for ${targetEntryId}, snapshotTreeHash=${snapshot.snapshotTreeHash}`,
      );
      return snapshot.snapshotTreeHash;
    }
    const pathSnap = this.getLatestSnapshotOnPath(entries, targetEntryId);
    if (pathSnap) {
      console.log(
        `[rollback] resolveTargetTreeHash: path snapshot found, snapshotTreeHash=${pathSnap.snapshotTreeHash}`,
      );
      return pathSnap.snapshotTreeHash;
    }

    const children: Array<{ entryId: string; data: StepSnapshotData }> = [];
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== "step-snapshot") continue;
      if (entry.parentId !== targetEntryId) continue;
      children.push({ entryId: entry.id, data: entry.data as StepSnapshotData });
    }
    if (children.length > 0) {
      const baseline =
        children[children.length - 1].data.baselineTreeHash || this.sessionStartTreeHash || null;
      console.log(
        `[rollback] resolveTargetTreeHash: direct child snapshot, baselineTreeHash=${baseline}`,
      );
      return baseline;
    }

    const descendantSnap = this.findFirstDescendantSnapshot(targetEntryId, entries);
    if (descendantSnap) {
      const baseline = descendantSnap.data.baselineTreeHash || this.sessionStartTreeHash || null;
      console.log(
        `[rollback] resolveTargetTreeHash: descendant snapshot (entryId=${descendantSnap.entryId}), baselineTreeHash=${baseline}`,
      );
      return baseline;
    }

    console.log(
      `[rollback] resolveTargetTreeHash: no snapshot found, sessionStartTreeHash=${this.sessionStartTreeHash}, snapshotIndexKeys=${[...this.snapshotIndex.keys()].join(",")}`,
    );
    return this.sessionStartTreeHash || null;
  }

  private findFirstDescendantSnapshot(
    ancestorId: string,
    entries: SessionEntry[],
  ): { entryId: string; data: StepSnapshotData } | null {
    const childrenByParent = new Map<string, SessionEntry[]>();
    for (const entry of entries) {
      const pid = entry.parentId;
      if (!pid) continue;
      const list = childrenByParent.get(pid);
      if (list) list.push(entry);
      else childrenByParent.set(pid, [entry]);
    }
    const queue: string[] = [ancestorId];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const snap = this.snapshotIndex.get(current);
      if (snap && current !== ancestorId) {
        return { entryId: current, data: snap };
      }
      const children = childrenByParent.get(current);
      if (children) {
        for (const child of children) {
          queue.push(child.id);
        }
      }
    }
    return null;
  }

  getRollbackPreviewFiles(options: {
    targetEntryId: string;
    entries: SessionEntry[];
  }): ModifiedFileInfo[] {
    const targetTreeHash = this.resolveTargetTreeHash(options.targetEntryId, options.entries);
    const currentTreeHash = this.lastCommittedTreeHash || this.sessionStartTreeHash || null;
    console.log(
      `[rollback] getRollbackPreviewFiles: targetEntryId=${options.targetEntryId}, targetTreeHash=${targetTreeHash}, currentTreeHash=${currentTreeHash}`,
    );
    if (targetTreeHash === currentTreeHash) return [];
    if (!targetTreeHash || !currentTreeHash) return [];

    // Use listTreeFiles (path → hash) instead of readTree (path → content).
    // Disk IO: 2 tree reads, 0 file content reads (vs 2N file content reads before).
    const emptyFiles = new Map<string, string>();
    const targetEntries = targetTreeHash
      ? (this.git.listTreeFiles(targetTreeHash) ?? emptyFiles)
      : emptyFiles;
    const currentEntries = currentTreeHash
      ? (this.git.listTreeFiles(currentTreeHash) ?? emptyFiles)
      : emptyFiles;
    const files: ModifiedFileInfo[] = [];

    const isIgnored = (p: string) => /(\.db-shm|\.db-wal|\.sqlite-shm|\.sqlite-wal)$/i.test(p);

    for (const [path, hash] of currentEntries) {
      if (isIgnored(path)) continue;
      const targetHash = targetEntries.get(path);
      if (targetHash === undefined) {
        files.push({ path, status: "added", turnIndex: -1, entryId: "" });
      } else if (targetHash !== hash) {
        files.push({ path, status: "modified", turnIndex: -1, entryId: "" });
      }
    }
    for (const path of targetEntries.keys()) {
      if (isIgnored(path)) continue;
      if (!currentEntries.has(path)) {
        files.push({ path, status: "deleted", turnIndex: -1, entryId: "" });
      }
    }

    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  getModifiedFiles(options?: {
    fromEntryId?: string;
    toEntryId?: string;
    toTurnIndex?: number;
    fromTurnIndex?: number;
  }): ModifiedFileInfo[] {
    const snapshots = [...this.snapshotIndex.values()].sort((a, b) => a.turnIndex - b.turnIndex);
    if (snapshots.length === 0) return [];

    let startIdx = 0;
    const effectiveFromTurnIndex = options?.fromTurnIndex ?? options?.toTurnIndex;
    if (effectiveFromTurnIndex !== undefined) {
      const entryId = this.turnIndexMap.get(effectiveFromTurnIndex);
      if (!entryId) return [];
      startIdx = snapshots.findIndex((snapshot) => snapshot.entryId === entryId);
      if (startIdx === -1) return [];
    }
    if (options?.fromEntryId) {
      const idx = snapshots.findIndex((snapshot) => snapshot.entryId === options.fromEntryId);
      if (idx !== -1) startIdx = idx;
    }

    let endIdx = snapshots.length - 1;
    if (options?.toEntryId) {
      const idx = snapshots.findIndex((snapshot) => snapshot.entryId === options.toEntryId);
      if (idx !== -1) endIdx = idx;
    }
    if (startIdx > endIdx) return [];

    const fileMap = new Map<string, ModifiedFileInfo>();
    for (let i = startIdx; i <= endIdx; i++) {
      const snapshot = snapshots[i];
      if (!snapshot?.diff) continue;

      for (const path of snapshot.diff.added) {
        if (!fileMap.has(path)) {
          fileMap.set(path, {
            path,
            status: "added",
            turnIndex: snapshot.turnIndex,
            entryId: snapshot.entryId,
          });
        }
      }
      for (const path of snapshot.diff.modified) {
        if (!fileMap.has(path)) {
          fileMap.set(path, {
            path,
            status: "modified",
            turnIndex: snapshot.turnIndex,
            entryId: snapshot.entryId,
          });
        } else {
          const existing = fileMap.get(path);
          if (existing && existing.status !== "added") {
            existing.status = "modified";
          }
        }
      }
      for (const path of snapshot.diff.deleted) {
        if (!fileMap.has(path)) {
          fileMap.set(path, {
            path,
            status: "deleted",
            turnIndex: snapshot.turnIndex,
            entryId: snapshot.entryId,
          });
        }
      }
    }

    return [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  readTreeFileContent(treeHash: string | null | undefined, filePath: string): string | null {
    if (!treeHash) return null;
    return this.git.readTreeFiles(treeHash, new Set([filePath]))?.get(filePath) ?? null;
  }

  /**
   * Batch-optimized: get old/new content for multiple files in a single pass.
   *
   * oldContent comes from the relevant baseline snapshot tree.
   * newContent comes from disk (always live, never stale).
   *
   * Complexity: O(M) disk reads for M wanted files (vs O(N) for all project files before).
   */
  getBatchFileContents(
    filePaths: Array<{ filePath: string; fromEntryId?: string; fromHash?: string }>,
    cwd: string,
  ): Map<string, { oldContent: string | null; newContent: string | null }> {
    const result = new Map<string, { oldContent: string | null; newContent: string | null }>();
    if (filePaths.length === 0) return result;

    const snapshots = [...this.snapshotIndex.values()].sort((a, b) => a.turnIndex - b.turnIndex);

    // Group files by fromHash so we read each tree at most once
    const fromHashGroups = new Map<string, string[]>();
    for (const { filePath, fromEntryId, fromHash: directHash } of filePaths) {
      // Prefer direct fromHash over entryId lookup (avoids entryId format mismatches)
      let fromHash: string | null;
      if (directHash) {
        fromHash = directHash;
      } else if (fromEntryId) {
        const fromSnap = snapshots.find((s) => s.entryId === fromEntryId);
        fromHash = fromSnap?.snapshotTreeHash ?? null;
      } else {
        fromHash = this.sessionStartTreeHash;
      }
      const key = fromHash ?? "";
      const group = fromHashGroups.get(key);
      if (group) {
        group.push(filePath);
      } else {
        fromHashGroups.set(key, [filePath]);
      }
    }

    // oldContent from snapshot baseline; newContent from disk
    for (const [fromHashKey, paths] of fromHashGroups) {
      const fromTree = fromHashKey
        ? (this.git.readTreeFiles(fromHashKey, new Set(paths)) ?? new Map<string, string>())
        : new Map<string, string>();
      for (const filePath of paths) {
        result.set(filePath, {
          oldContent: fromTree.get(filePath) ?? null,
          newContent: readDiskFile(cwd, filePath),
        });
      }
    }

    return result;
  }

  async getBatchFileContentsAsync(
    filePaths: Array<{ filePath: string; fromEntryId?: string; fromHash?: string }>,
    cwd: string,
  ): Promise<Map<string, { oldContent: string | null; newContent: string | null }>> {
    const result = new Map<string, { oldContent: string | null; newContent: string | null }>();
    if (filePaths.length === 0) return result;

    const snapshots = [...this.snapshotIndex.values()].sort((a, b) => a.turnIndex - b.turnIndex);
    const fs = this.getWorkspaceFs();

    const fromHashGroups = new Map<string, string[]>();
    for (const { filePath, fromEntryId, fromHash: directHash } of filePaths) {
      let fromHash: string | null;
      if (directHash) {
        fromHash = directHash;
      } else if (fromEntryId) {
        const fromSnap = snapshots.find((s) => s.entryId === fromEntryId);
        fromHash = fromSnap?.snapshotTreeHash ?? null;
      } else {
        fromHash = this.sessionStartTreeHash;
      }
      const key = fromHash ?? "";
      const group = fromHashGroups.get(key);
      if (group) group.push(filePath);
      else fromHashGroups.set(key, [filePath]);
    }

    for (const [fromHashKey, paths] of fromHashGroups) {
      const fromTree = fromHashKey
        ? (this.git.readTreeFiles(fromHashKey, new Set(paths)) ?? new Map<string, string>())
        : new Map<string, string>();
      const liveReads = await fs.readBatch(paths.map((path) => join(cwd, path)));
      for (let index = 0; index < paths.length; index++) {
        const filePath = paths[index]!;
        result.set(filePath, {
          oldContent: fromTree.get(filePath) ?? null,
          newContent: liveReads[index]?.content?.toString("utf-8") ?? null,
        });
      }
    }

    return result;
  }

  getFileDiff(options: {
    filePath: string;
    fromHash?: string;
    toHash?: string;
  }): FileDiffInfo | null {
    const fromHash = options.fromHash || this.sessionStartTreeHash || null;
    const toHash =
      options.toHash || this.lastCommittedTreeHash || this.sessionStartTreeHash || null;

    console.log(
      `[rollback] getFileDiff: filePath=${options.filePath}, fromHash=${fromHash}, toHash=${toHash}, sessionStartTreeHash=${this.sessionStartTreeHash}, lastCommittedTreeHash=${this.lastCommittedTreeHash}`,
    );
    const targetFilePath = new Set([options.filePath]);
    const oldContent = fromHash
      ? (this.git.readTreeFiles(fromHash, targetFilePath)?.get(options.filePath) ?? null)
      : null;
    const newContent = toHash
      ? (this.git.readTreeFiles(toHash, targetFilePath)?.get(options.filePath) ?? null)
      : null;
    console.log(
      `[rollback] getFileDiff result: oldContentLen=${oldContent?.length ?? "null"}, newContentLen=${newContent?.length ?? "null"}, oldContent=${JSON.stringify(oldContent)?.slice(0, 200)}, newContent=${JSON.stringify(newContent)?.slice(0, 200)}`,
    );
    if (oldContent === null && newContent === null) return null;

    return {
      path: options.filePath,
      oldContent,
      newContent,
      oldHash: oldContent === null ? null : this.git.hashContent(oldContent),
      newHash: newContent === null ? null : this.git.hashContent(newContent),
      unifiedDiff: generateUnifiedDiff(oldContent, newContent, options.filePath),
    };
  }

  getBatchDiffs(options: {
    fromEntryId?: string;
    toEntryId?: string;
    cwd: string;
  }): BatchDiffResult {
    const files = this.getModifiedFiles(options);
    let added = 0;
    let modified = 0;
    let deleted = 0;

    for (const file of files) {
      if (file.status === "added") added++;
      if (file.status === "modified") modified++;
      if (file.status === "deleted") deleted++;
    }

    // Batch-optimized: read trees ONCE for all files (all share same fromEntryId)
    const fileRequests = files.map((file) => ({
      filePath: file.path,
      fromEntryId: options?.fromEntryId,
    }));
    const batchContents = this.getBatchFileContents(fileRequests, options.cwd);

    return {
      files: files.map((file) => {
        const content = batchContents.get(file.path);
        let diff: FileDiffInfo | null = null;
        if (content) {
          const oldContent = content.oldContent;
          const newContent = content.newContent;
          diff = {
            path: file.path,
            oldContent,
            newContent,
            oldHash: oldContent === null ? null : this.git.hashContent(oldContent),
            newHash: newContent === null ? null : this.git.hashContent(newContent),
            unifiedDiff: generateUnifiedDiff(oldContent, newContent, file.path),
          };
        }
        return {
          path: file.path,
          status: file.status,
          diff,
        };
      }),
      summary: { totalFiles: files.length, added, modified, deleted },
    };
  }

  getFileHistory(options: { filePath: string }): FileHistoryEntry[] {
    const history: FileHistoryEntry[] = [];
    for (const snapshot of [...this.snapshotIndex.values()].sort(
      (a, b) => a.turnIndex - b.turnIndex,
    )) {
      if (!snapshot.diff) continue;
      const status = snapshot.diff.added.includes(options.filePath)
        ? "added"
        : snapshot.diff.modified.includes(options.filePath)
          ? "modified"
          : snapshot.diff.deleted.includes(options.filePath)
            ? "deleted"
            : null;
      if (!status) continue;
      history.push({
        entryId: snapshot.entryId,
        turnIndex: snapshot.turnIndex,
        timestamp: snapshot.timestamp,
        status,
        snapshotHash: snapshot.snapshotTreeHash,
        previousHash: snapshot.baselineTreeHash,
      });
    }
    return history;
  }

  async restoreFiles(
    cwd: string,
    options: {
      targetEntryId?: string;
      snapshotHash?: string;
      files?: string[];
      preview?: boolean;
      currentLeafId?: string | null;
      entries: SessionEntry[];
      appendEntry?: (type: string, data: unknown) => void;
    },
  ): Promise<RestoreResult> {
    await this.ensureInitializedAsync(cwd);
    const empty: RestoreResult = {
      restored: [],
      deleted: [],
      skipped: [],
      dirty: [],
      forceRestored: [],
    };
    let targetTreeHash: string | null;
    let targetIsEmpty = false;
    if (options.snapshotHash) {
      targetTreeHash = options.snapshotHash;
    } else if (options.targetEntryId) {
      // Use resolveTargetTreeHash for consistent baseline resolution
      targetTreeHash = this.resolveTargetTreeHash(options.targetEntryId, options.entries);
      if (targetTreeHash === null && !this.sessionStartTreeHash) {
        targetIsEmpty = true;
      }
    } else {
      targetTreeHash = this.sessionStartTreeHash || null;
      targetIsEmpty = !targetTreeHash;
    }
    console.log(
      `[rollback] restoreFiles: targetEntryId=${options.targetEntryId}, targetTreeHash=${targetTreeHash}`,
    );
    const currentSnapshot =
      options.currentLeafId !== undefined
        ? this.getLatestSnapshotOnPath(options.entries, options.currentLeafId)
        : null;
    const currentTreeHash =
      currentSnapshot?.snapshotTreeHash ||
      this.lastCommittedTreeHash ||
      this.sessionStartTreeHash ||
      null;
    console.log(
      `[rollback] restoreFiles: currentTreeHash=${currentTreeHash}, lastCommitted=${this.lastCommittedTreeHash}, sessionStart=${this.sessionStartTreeHash}`,
    );
    if (targetTreeHash === currentTreeHash) return empty;
    if (targetTreeHash === null && !targetIsEmpty) return empty;

    const workspaceFs = this.getWorkspaceFs();
    const actualDiskFiles = await readFilteredWorkingDirAsync(this.git, cwd, workspaceFs);
    let targetFiles: Map<string, string>;
    let currentFiles: Map<string, string>;
    if (options.files) {
      const fileSet = new Set(options.files);
      targetFiles = targetTreeHash
        ? (this.git.readTreeFiles(targetTreeHash, fileSet) ?? new Map())
        : new Map();
      currentFiles = currentTreeHash
        ? (this.git.readTreeFiles(currentTreeHash, fileSet) ?? new Map())
        : new Map();
    } else {
      targetFiles = this.readTree(targetTreeHash);
      currentFiles = this.readTree(currentTreeHash);
    }
    const restore = [...targetFiles.entries()]
      .filter(([path, content]) => actualDiskFiles.get(path) !== content)
      .map(([path]) => path);
    const deleted = [...currentFiles.keys()].filter((path) => !targetFiles.has(path));
    if (restore.length === 0 && deleted.length === 0) return empty;

    const dirty = await this.findDirtyFilesAsync(cwd, currentFiles, restore);
    if (options.preview) {
      return {
        restored: restore.sort(),
        deleted: deleted.sort(),
        skipped: [],
        dirty,
        forceRestored: [],
      };
    }

    const preRollbackFiles = await readFilteredWorkingDirAsync(this.git, cwd, workspaceFs);
    const preRollbackTreeHash =
      preRollbackFiles.size > 0 ? this.git.writeTree(preRollbackFiles).treeHash : null;
    options.appendEntry?.("unrevert-point", {
      preRollbackTreeHash,
      rolledBackToLeaf: options.targetEntryId ?? "",
      restoredFiles: restore,
      deletedFiles: deleted,
    });

    for (const path of restore) {
      const content = targetFiles.get(path);
      if (content === undefined) continue;
      const absolutePath = join(cwd, path);
      await workspaceFs.mkdir(dirname(absolutePath));
      await workspaceFs.writeFile(absolutePath, content);
    }
    for (const path of deleted) {
      await workspaceFs.delete(join(cwd, path));
    }

    this.lastCommittedTreeHash = targetTreeHash;

    // Clean snapshotIndex after a full rollback (not subset restore).
    // Snapshot entries after the target tree are now inconsistent with disk state —
    // keeping them causes getModifiedFiles() and getBatchFileContents() to report
    // stale entries, leading to incorrect oldContent baselines in subsequent reviews.
    if (!options.files) {
      const targetEntry = [...this.snapshotIndex.values()].find(
        (s) => s.snapshotTreeHash === targetTreeHash,
      );
      if (targetEntry) {
        const targetTurn = targetEntry.turnIndex;
        for (const [entryId, snap] of this.snapshotIndex) {
          if (snap.turnIndex >= targetTurn) {
            this.snapshotIndex.delete(entryId);
          }
        }
      } else {
        // Target tree not in snapshotIndex (e.g., sessionStartTreeHash).
        // All entries are after the target — clear all.
        this.snapshotIndex.clear();
      }
    }

    return {
      restored: restore.sort(),
      deleted: deleted.sort(),
      skipped: [],
      dirty,
      forceRestored: dirty,
    };
  }

  private async findDirtyFilesAsync(
    cwd: string,
    currentFiles: Map<string, string>,
    restore: string[],
  ): Promise<string[]> {
    const dirty: string[] = [];
    const fs = this.getWorkspaceFs();
    for (const path of restore) {
      const absolutePath = join(cwd, path);
      if (!(await fs.exists(absolutePath))) continue;
      const expected = currentFiles.get(path);
      if (expected === undefined) continue;
      try {
        const actual = await readDiskFileAsync(cwd, path, fs);
        if (actual === null) continue;
        if (this.git.hashContent(actual) !== this.git.hashContent(expected)) {
          dirty.push(path);
        }
      } catch {}
    }
    return dirty.sort();
  }

  private parseTreeEntriesFromHash(treeHash: string): Map<string, TreeEntry> {
    if (!this.git.hasObject(treeHash)) return new Map<string, TreeEntry>();
    const entries = new Map<string, TreeEntry>();
    for (const line of this.git.readObject(treeHash).split("\n")) {
      if (!line) continue;
      const sep = line.indexOf("\0");
      if (sep === -1) continue;
      const path = line.slice(0, sep);
      const hash = line.slice(sep + 1);
      entries.set(path, { path, hash });
    }
    return entries;
  }

  getActiveTreeHashes(): Set<string> {
    const activeHashes = new Set<string>();
    if (this.sessionStartTreeHash) {
      activeHashes.add(this.sessionStartTreeHash);
    }
    for (const snapshot of this.snapshotIndex.values()) {
      activeHashes.add(snapshot.snapshotTreeHash);
      if (snapshot.baselineTreeHash) {
        activeHashes.add(snapshot.baselineTreeHash);
      }
    }
    return activeHashes;
  }

  private readTree(treeHash: string | null): Map<string, string> {
    if (!treeHash) return new Map();
    const cached = this.treeCache.get(treeHash);
    if (cached) return cached.tree;
    const tree = this.git.readTree(treeHash) ?? new Map<string, string>();
    // LRU eviction
    if (this.treeCache.size >= this.MAX_CACHED_TREES) {
      let oldest = Infinity;
      let oldestKey = "";
      for (const [k, v] of this.treeCache) {
        if (v.at < oldest) {
          oldest = v.at;
          oldestKey = k;
        }
      }
      this.treeCache.delete(oldestKey);
    }
    this.treeCache.set(treeHash, { tree, at: Date.now() });
    return tree;
  }
}
