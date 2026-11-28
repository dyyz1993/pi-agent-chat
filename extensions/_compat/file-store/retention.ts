/**
 * file-store 的保留策略：体积可控、只留最近版本（2026-11-28 新增，fork 没有）。
 *
 * fork 也想限制体积：每次会话关闭跑 gc + enforceLimit(100 MB)。但它的 gc 把**所有**树都
 * 当成受保护对象，于是只有没人引用的孤儿 blob 会被清掉；用户真实机器上的 store 长到了
 * 2.4 GB / 27 万个文件 / 4.2 万个项目目录，100 MB 上限一次都没生效过。
 *
 * 这里把"哪些快照还活着"讲清楚，再交给 InternalGit 真正地清：
 *
 *  活着的树 = 各会话按下面的规则留下来的快照
 *    - 每个会话最近 keepLastPerSession 个快照（最新那个永远留）；
 *    - retentionDays 之内的快照；
 *    - 这一轮还有文件没审完（file-review-turn 里有未批准 / 未驳回的路径）的快照；
 *    - 审批记录、撤销回滚点直接引用的树；
 *    - 刚写入不久（minKeepDays）的对象一律不动——并发的其它会话进程可能还在用。
 *  其余的树连同只有它们引用的 blob 一起清掉；项目 store 仍超过 maxBytesPerProject 时，
 *  从最旧的活快照删起（每个会话最新那个、待审的、新的不删，删了也省不出空间的不删）。
 *
 *  项目目录层面：
 *    - 多少天没写过 object（orphanStoreDays）的项目 store 整个删掉——绝大多数是测试用
 *      临时目录留下的（4.2 万个目录里 99.9% 是 30 天以上没动过的）；
 *    - 空壳目录（只有 objects/ metadata/ 两个空目录）直接删；
 *    - 所有 store 加起来超过 maxBytesTotal 时，从最久没动的项目删起。
 *
 *  压缩：新对象 gzip 落盘（InternalGit 的 compress 选项）；存量明文对象可以就地压一遍。
 *
 * 配置在全局 settings.json 的 `fileStore` 键，缺省值见 DEFAULT_RETENTION_POLICY；
 * 大小可以写数字（字节）或 "100MB" / "1.5GB" / "512KB" 这样的字符串。
 * 会话文件的扫描只读，不会改任何会话。
 */
import {
  createReadStream,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { computeProjectHash, InternalGit } from "./internal-git";
import { resolveProjectIdentity } from "../storage";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface RetentionPolicy {
  /** 快照超过这个天数就可以删（每个会话最新若干个、待审的除外）；0 = 不按时间删 */
  retentionDays: number;
  /** 每个会话永远保留最近 N 个快照 */
  keepLastPerSession: number;
  /** 单个项目 store 的磁盘上限；超了从最旧的活快照删起；0 = 不限 */
  maxBytesPerProject: number;
  /** 所有项目 store 加起来的上限；超了从最久没动的项目 store 删起；0 = 不限 */
  maxBytesTotal: number;
  /** 这么多天没写过 object 的项目 store 整个删掉；0 = 不删 */
  orphanStoreDays: number;
  /** 这么多天内写入的对象一律不动 */
  minKeepDays: number;
  /** 新对象是否 gzip 压缩落盘 */
  compress: boolean;
  /** 小于这么多字节的对象不压（小文件省不出磁盘块） */
  compressMinBytes: number;
  /** 自动维护的最小间隔（小时）；手动触发不受限 */
  autoMaintenanceHours: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  retentionDays: 30,
  keepLastPerSession: 20,
  maxBytesPerProject: 100 * 1024 * 1024,
  maxBytesTotal: 500 * 1024 * 1024,
  orphanStoreDays: 90,
  minKeepDays: 2,
  compress: true,
  compressMinBytes: 1024,
  autoMaintenanceHours: 24,
};

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  kib: 1024,
  mib: 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

/** "100MB" / "1.5GB" / "512KB" / 纯数字（字节）→ 字节数；不合法返回 fallback */
export function parseSizeLimit(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value !== "string") return fallback;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(value);
  if (!match) return fallback;
  // 没写单位（"10"）按字节算
  const scale = SIZE_UNITS[(match[2] || "b").toLowerCase()];
  return scale === undefined ? fallback : Math.floor(Number(match[1]) * scale);
}

function nonNegativeNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 把 settings.json 里的 `fileStore`（可以只写一部分键）并到缺省策略上；非法值回落缺省 */
export function resolveRetentionPolicy(
  settings: unknown,
  base: RetentionPolicy = DEFAULT_RETENTION_POLICY,
): RetentionPolicy {
  const raw =
    settings !== null && typeof settings === "object"
      ? (settings as { fileStore?: unknown }).fileStore
      : undefined;
  const source = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    retentionDays: nonNegativeNumber(source.retentionDays, base.retentionDays),
    keepLastPerSession: nonNegativeNumber(source.keepLastPerSession, base.keepLastPerSession),
    maxBytesPerProject: parseSizeLimit(source.maxBytesPerProject, base.maxBytesPerProject),
    maxBytesTotal: parseSizeLimit(source.maxBytesTotal, base.maxBytesTotal),
    orphanStoreDays: nonNegativeNumber(source.orphanStoreDays, base.orphanStoreDays),
    minKeepDays: nonNegativeNumber(source.minKeepDays, base.minKeepDays),
    compress: typeof source.compress === "boolean" ? source.compress : base.compress,
    compressMinBytes: parseSizeLimit(source.compressMinBytes, base.compressMinBytes),
    autoMaintenanceHours: nonNegativeNumber(source.autoMaintenanceHours, base.autoMaintenanceHours),
  };
}

// ── 会话文件扫描 ────────────────────────────────────────────────────────

export interface SnapshotRef {
  entryId: string;
  turnIndex: number;
  /** 会话条目的 timestamp（毫秒）；读不到记 0（当作年龄未知，保守保留） */
  timestamp: number;
  snapshotTreeHash: string;
  baselineTreeHash: string | null;
  /** 这一轮还有没审完的文件 */
  pending: boolean;
}

export interface SessionSnapshots {
  file: string;
  cwd: string | null;
  /** 归属的项目 store 目录名；判断不出来时为 null（这种会话的快照一律当活的） */
  projectHash: string | null;
  /** 项目目录已经不在磁盘上（按原始路径算的键） */
  projectDirMissing?: boolean;
  snapshots: SnapshotRef[];
  /** 审批记录 / 撤销回滚点直接引用的树 */
  pinnedTreeHashes: Set<string>;
}

interface ReviewTurn {
  turnIndex: number;
  timestamp: number;
  changes: Array<{ path: string; status: string }>;
}

interface Approval {
  status: string;
  timestamp: number;
}

/**
 * 和 app 侧 readPendingFromJsonl 同一套判定：路径最新一轮改动晚于最后一次
 * 批准 / 驳回，就是还没审完（先加后删、净变化为零的不算）。
 */
export function pendingTurnIndexes(
  turns: ReviewTurn[],
  approvals: Map<string, Approval>,
): Set<number> {
  const firstStatus = new Map<string, string>();
  const latest = new Map<string, { turnIndex: number; status: string }>();
  for (const turn of turns) {
    for (const change of turn.changes) {
      if (!firstStatus.has(change.path)) firstStatus.set(change.path, change.status);
      latest.set(change.path, { turnIndex: turn.turnIndex, status: change.status });
    }
  }
  // 和 app 侧一样按时间戳推算"最后一次审批落在哪一轮"，乱序写入不会算错
  const lastApprovalTurn = new Map<string, number>();
  for (const [path, approval] of approvals) {
    let maxTurn = -1;
    for (const turn of turns) {
      if (turn.timestamp <= approval.timestamp && turn.turnIndex > maxTurn) {
        maxTurn = turn.turnIndex;
      }
    }
    lastApprovalTurn.set(path, maxTurn);
  }
  const pending = new Set<number>();
  for (const [path, meta] of latest) {
    const approval = approvals.get(path);
    if (
      approval &&
      (approval.status === "approved" || approval.status === "rejected") &&
      meta.turnIndex <= (lastApprovalTurn.get(path) ?? -1)
    ) {
      continue;
    }
    if (firstStatus.get(path) === "added" && meta.status === "deleted") continue;
    pending.add(meta.turnIndex);
  }
  return pending;
}

/** 归属判断不出来的会话挂在下面这个键下；调用方把它们的快照全部当活的 */
export const UNKNOWN_PROJECT = "\u0000unknown";

interface ProjectRef {
  hash: string | null;
  /**
   * 项目目录已经不在磁盘上。store 键是目录还在时按 realpath 算的；这里把还存在的最近一级
   * 祖先目录做 realpath、再接上剩下的一段，绝大多数情况下能算回同一个键
   * （macOS 的临时目录在 /var/folders 下，realpath 是 /private/var/folders）。
   */
  dirMissing: boolean;
}

/** 目录不存在时的"尽量等价于 realpath"：找到还存在的最近一级祖先，realpath 它，再接上剩下的一段 */
export function canonicalizeMissingPath(cwd: string): string {
  let current = cwd;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return cwd;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

function projectRefOf(cwd: string): ProjectRef {
  try {
    return { hash: computeProjectHash(resolveProjectIdentity(cwd)), dirMissing: false };
  } catch {
    // realpathSync 抛错 = 目录不存在（测试用临时目录、删掉的 worktree、暂时没挂载的卷）
    return { hash: computeProjectHash(canonicalizeMissingPath(cwd)), dirMissing: true };
  }
}

const SNAPSHOT_LINE_MARKERS = [
  '"customType":"step-snapshot"',
  '"customType":"file-review-turn"',
  '"customType":"file-approval"',
  '"customType":"unrevert-point"',
] as const;

type SessionRead =
  | { kind: "not-session" }
  | { kind: "out-of-scope"; projectHash: string }
  | { kind: "session"; session: SessionSnapshots };

async function readSessionSnapshots(
  file: string,
  inScope?: (projectHash: string) => boolean,
): Promise<SessionRead> {
  const stream = createReadStream(file, { encoding: "utf-8" });
  try {
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let headerSeen = false;
    let cwd: string | null = null;
    let projectHash: string | null = null;
    let projectDirMissing = false;
    const snapshots: Omit<SnapshotRef, "pending">[] = [];
    const turns: ReviewTurn[] = [];
    const approvals = new Map<string, Approval>();
    const pinned = new Set<string>();

    for await (const line of lines) {
      if (line.length === 0) continue;
      if (!headerSeen) {
        headerSeen = true;
        // 只有第一行可能是会话头；不是会话头的文件（损坏 / 不是会话）直接跳过
        if (!line.includes('"type":"session"')) return { kind: "not-session" };
        try {
          const header = JSON.parse(line) as { type?: string; cwd?: unknown };
          if (header.type !== "session") return { kind: "not-session" };
          cwd = typeof header.cwd === "string" ? header.cwd : null;
        } catch {
          return { kind: "not-session" };
        }
        if (cwd) {
          const ref = projectRefOf(cwd);
          projectHash = ref.hash;
          projectDirMissing = ref.dirMissing;
        }
        // 不在关心范围内的项目：只读了文件头一行就跳过
        if (projectHash && inScope && !inScope(projectHash)) {
          return { kind: "out-of-scope", projectHash };
        }
        continue;
      }
      // 快照 / 审查记录都是 custom 条目；先用子串筛，再 JSON.parse
      if (!SNAPSHOT_LINE_MARKERS.some((marker) => line.includes(marker))) continue;
      let entry: {
        type?: string;
        id?: unknown;
        timestamp?: unknown;
        customType?: unknown;
        data?: Record<string, unknown>;
      };
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== "custom" || !entry.data) continue;
      const data = entry.data;
      if (entry.customType === "step-snapshot") {
        if (typeof data.snapshotTreeHash !== "string") continue;
        const parsed =
          typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
        snapshots.push({
          entryId: typeof entry.id === "string" ? entry.id : "",
          turnIndex: typeof data.turnIndex === "number" ? data.turnIndex : snapshots.length,
          timestamp: Number.isFinite(parsed) ? parsed : 0,
          snapshotTreeHash: data.snapshotTreeHash,
          baselineTreeHash:
            typeof data.baselineTreeHash === "string" ? data.baselineTreeHash : null,
        });
      } else if (entry.customType === "file-review-turn" && Array.isArray(data.changes)) {
        turns.push({
          turnIndex: typeof data.turnIndex === "number" ? data.turnIndex : -1,
          timestamp: typeof data.timestamp === "number" ? data.timestamp : 0,
          changes: (data.changes as unknown[]).flatMap((change) => {
            const typed = change as { path?: unknown; status?: unknown } | null;
            return typeof typed?.path === "string" && typeof typed?.status === "string"
              ? [{ path: typed.path, status: typed.status }]
              : [];
          }),
        });
      } else if (entry.customType === "file-approval") {
        if (typeof data.path === "string") {
          approvals.set(data.path, {
            status: String(data.status ?? ""),
            timestamp: typeof data.timestamp === "number" ? data.timestamp : 0,
          });
        }
        if (typeof data.snapshotTreeHash === "string") pinned.add(data.snapshotTreeHash);
      } else if (
        entry.customType === "unrevert-point" &&
        typeof data.preRollbackTreeHash === "string"
      ) {
        pinned.add(data.preRollbackTreeHash);
      }
    }

    const pending = pendingTurnIndexes(turns, approvals);
    return {
      kind: "session",
      session: {
        file,
        cwd,
        projectHash,
        ...(projectDirMissing ? { projectDirMissing: true } : {}),
        snapshots: snapshots.map((snapshot) => ({
          ...snapshot,
          pending: pending.has(snapshot.turnIndex),
        })),
        pinnedTreeHashes: pinned,
      },
    };
  } catch {
    return { kind: "not-session" };
  } finally {
    stream.destroy();
  }
}

// ── 扫描缓存 ────────────────────────────────────────────────────────────
//
// 会话文件只追加：大小和修改时间没变，上次读出来的结果就能直接复用。真实机器上有 1.4 万个
// 会话文件（230 MB），第一次扫 35 秒，之后只重读变过的。缓存落在
// <agentDir>/file-store/.maintenance-cache.json，只记文件路径 / 大小 / 修改时间和快照哈希，
// 不记任何消息内容。

type SerializedSession = Omit<SessionSnapshots, "pinnedTreeHashes"> & {
  pinnedTreeHashes: string[];
};

export interface SessionScanCacheEntry {
  size: number;
  mtimeMs: number;
  /** 不是会话文件（损坏 / 不是会话）：以后不用再读 */
  notSession?: true;
  /** 上次因为不在范围内被跳过的项目；换了个范围就得重读 */
  outOfScope?: string;
  session?: SerializedSession;
}

export type SessionScanCache = Map<string, SessionScanCacheEntry>;

export function sessionScanCacheFromJson(text: string): SessionScanCache {
  const cache: SessionScanCache = new Map();
  try {
    const parsed = JSON.parse(text) as Record<string, SessionScanCacheEntry>;
    if (parsed !== null && typeof parsed === "object") {
      for (const [file, entry] of Object.entries(parsed)) {
        if (entry && typeof entry === "object" && typeof entry.size === "number") {
          cache.set(file, entry);
        }
      }
    }
  } catch {
    // 缓存坏了就当没有，重读一遍
  }
  return cache;
}

export function sessionScanCacheToJson(cache: SessionScanCache): string {
  return JSON.stringify(Object.fromEntries(cache));
}

function reviveSession(serialized: SerializedSession, file: string): SessionSnapshots {
  return { ...serialized, file, pinnedTreeHashes: new Set(serialized.pinnedTreeHashes) };
}

/**
 * 扫 `<agentDir>/sessions/<bucket>/<session>.jsonl`，按项目 store 归集各会话的快照。只读。
 * projectHashes 给了就只保留这些项目的会话；归属判断不出来的挂在 UNKNOWN_PROJECT 下。
 * cache 给了就复用 / 更新它（原地重建：只留下这次还存在的文件）。
 */
export async function collectSnapshotsByProject(
  sessionsRoot: string,
  projectHashes?: Set<string>,
  cache?: SessionScanCache,
): Promise<Map<string, SessionSnapshots[]>> {
  const byProject = new Map<string, SessionSnapshots[]>();
  let bucketDirs: string[];
  try {
    bucketDirs = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(sessionsRoot, entry.name));
  } catch {
    return byProject;
  }
  const previous = cache ? new Map(cache) : undefined;
  cache?.clear();
  const inScope = projectHashes
    ? (projectHash: string) => projectHashes.has(projectHash)
    : undefined;
  const put = (session: SessionSnapshots) => {
    const key = session.projectHash ?? UNKNOWN_PROJECT;
    const list = byProject.get(key);
    if (list) list.push(session);
    else byProject.set(key, [session]);
  };

  for (const bucketDir of bucketDirs) {
    let files: string[];
    try {
      files = readdirSync(bucketDir).filter((name) => name.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const name of files) {
      const file = join(bucketDir, name);
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      const cached = previous?.get(file);
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        if (cached.notSession) continue;
        if (cached.outOfScope !== undefined) {
          if (inScope && !inScope(cached.outOfScope)) continue;
          // 换了范围：落下去重读
        } else if (cached.session) {
          const projectHash = cached.session.projectHash;
          if (projectHash && inScope && !inScope(projectHash)) continue;
          cache?.set(file, cached);
          put(reviveSession(cached.session, file));
          continue;
        }
      }
      const read = await readSessionSnapshots(file, inScope);
      if (read.kind === "not-session") {
        cache?.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, notSession: true });
      } else if (read.kind === "out-of-scope") {
        cache?.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, outOfScope: read.projectHash });
      } else {
        const { pinnedTreeHashes, ...rest } = read.session;
        cache?.set(file, {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          session: { ...rest, pinnedTreeHashes: [...pinnedTreeHashes] },
        });
        put(read.session);
      }
    }
  }
  return byProject;
}

// ── 选出活着的树 ────────────────────────────────────────────────────────

export interface LiveTreeSelection {
  /** 受保护（不能被 gc 清掉）的树 */
  live: Set<string>;
  /** 按上限淘汰时的候选，从旧到新；不含各会话最新那个、待审的、minKeepDays 之内的、年龄未知的 */
  evictable: Array<{ treeHash: string; timestamp: number }>;
  snapshotsSeen: number;
  snapshotsKept: number;
  snapshotsDropped: number;
}

export function selectLiveTrees(
  sessions: SessionSnapshots[],
  policy: RetentionPolicy,
  now = Date.now(),
): LiveTreeSelection {
  const live = new Set<string>();
  const evictable: Array<{ treeHash: string; timestamp: number }> = [];
  let snapshotsSeen = 0;
  let snapshotsKept = 0;
  const minKeepMs = policy.minKeepDays * DAY_MS;
  const retentionMs = policy.retentionDays * DAY_MS;

  for (const session of sessions) {
    for (const hash of session.pinnedTreeHashes) live.add(hash);
    const ordered = [...session.snapshots].sort(
      (a, b) => a.timestamp - b.timestamp || a.turnIndex - b.turnIndex,
    );
    // 归属判断不出来的会话：快照全部当活的（宁可多留，不可误删）
    const protectAll = session.projectHash === null;
    const firstKeptByWindow =
      policy.keepLastPerSession > 0
        ? Math.max(0, ordered.length - policy.keepLastPerSession)
        : ordered.length - 1;
    for (const [index, snapshot] of ordered.entries()) {
      snapshotsSeen += 1;
      const isLatest = index === ordered.length - 1;
      const unknownAge = snapshot.timestamp <= 0;
      const fresh = !unknownAge && now - snapshot.timestamp < minKeepMs;
      const withinRetention =
        policy.retentionDays > 0 && !unknownAge && now - snapshot.timestamp < retentionMs;
      const inLastWindow = index >= firstKeptByWindow;
      const keep =
        protectAll || isLatest || unknownAge || withinRetention || inLastWindow || snapshot.pending;
      if (!keep) continue;
      snapshotsKept += 1;
      live.add(snapshot.snapshotTreeHash);
      if (snapshot.baselineTreeHash) live.add(snapshot.baselineTreeHash);
      if (!protectAll && !isLatest && !snapshot.pending && !fresh && !unknownAge) {
        evictable.push({ treeHash: snapshot.snapshotTreeHash, timestamp: snapshot.timestamp });
      }
    }
  }
  return {
    live,
    evictable: evictable.sort((a, b) => a.timestamp - b.timestamp),
    snapshotsSeen,
    snapshotsKept,
    snapshotsDropped: snapshotsSeen - snapshotsKept,
  };
}

// ── 项目 store 清理 ─────────────────────────────────────────────────────

export interface ProjectPruneReport {
  projectHash: string;
  sessionsScanned: number;
  snapshotsSeen: number;
  snapshotsKept: number;
  snapshotsDropped: number;
  objectsDeleted: number;
  /** 清掉的对象解压后的内容字节（与 InternalGit 的 freedBytes 同口径） */
  bytesFreed: number;
  /** 清掉的对象哈希（通道回复沿用 fork GCResult 的 deletedHashes） */
  deletedHashes: string[];
  /** 磁盘占用（压缩件按压缩后算） */
  storedBytesBefore: number;
  storedBytesAfter: number;
  /** 为了压到 maxBytesPerProject 之下额外淘汰的快照数 */
  evictedForCap: number;
  compression?: { compressed: number; savedBytes: number };
}

export interface PruneOptions {
  dryRun?: boolean;
  now?: number;
  /** 顺手把 store 里存量的明文对象压一遍；默认 false */
  compress?: boolean;
  /** 额外受保护、不参与上限淘汰的树 */
  protectHashes?: Iterable<string>;
}

/** 按上限淘汰：只删"删了确实省空间"的候选（它的对象没有别的活树在用），从旧到新 */
function planEviction(
  git: InternalGit,
  live: Set<string>,
  evictable: Array<{ treeHash: string; timestamp: number }>,
  maxBytes: number,
  currentBytes: number,
): { evict: string[]; projectedBytes: number } {
  const reach = new Map<string, Set<string>>();
  const reachable = (treeHash: string) => {
    let set = reach.get(treeHash);
    if (!set) {
      set = git.reachableFrom([treeHash]);
      reach.set(treeHash, set);
    }
    return set;
  };
  // 每个对象被多少棵活树引用
  const refCount = new Map<string, number>();
  for (const treeHash of live) {
    if (!git.hasObject(treeHash)) continue;
    for (const hash of reachable(treeHash)) {
      refCount.set(hash, (refCount.get(hash) ?? 0) + 1);
    }
  }
  const evict: string[] = [];
  let projectedBytes = currentBytes;
  for (const candidate of evictable) {
    if (projectedBytes <= maxBytes) break;
    if (!live.has(candidate.treeHash) || !git.hasObject(candidate.treeHash)) continue;
    let freed = 0;
    let hasExclusive = false;
    for (const hash of reachable(candidate.treeHash)) {
      if (refCount.get(hash) !== 1) continue;
      hasExclusive = true;
      freed += git.storedSizeOf(hash);
    }
    if (!hasExclusive) continue; // 它的内容都被更新的快照共用着，删了也省不出空间
    for (const hash of reachable(candidate.treeHash)) {
      refCount.set(hash, (refCount.get(hash) ?? 0) - 1);
    }
    live.delete(candidate.treeHash);
    evict.push(candidate.treeHash);
    projectedBytes -= freed;
  }
  return { evict, projectedBytes };
}

export async function pruneProjectStore(
  git: InternalGit,
  sessions: SessionSnapshots[],
  policy: RetentionPolicy,
  options: PruneOptions = {},
): Promise<ProjectPruneReport> {
  const now = options.now ?? Date.now();
  const dryRun = options.dryRun ?? false;
  const minKeepMs = policy.minKeepDays * DAY_MS;
  const selection = selectLiveTrees(sessions, policy, now);
  const storedBytesBefore = git.getStoreSize();
  // 额外受保护的树（比如归属判断不出来的会话的快照）：只保证不被清，不参与上限淘汰
  const live = new Set([...selection.live, ...(options.protectHashes ?? [])]);

  // 先清死快照；还超上限再从最旧的活快照里挑"删了确实省空间"的淘汰，然后补一次 gc
  const firstPass = await git.gc(live, { minKeepMs, dryRun });
  let evictedForCap = 0;
  let secondPass = { deletedObjects: 0, freedBytes: 0, deletedHashes: [] as string[] };
  let projectedBytes = dryRun
    ? storedBytesBefore -
      firstPass.deletedHashes.reduce((sum, hash) => sum + git.storedSizeOf(hash), 0)
    : git.getStoreSize();
  if (policy.maxBytesPerProject > 0 && projectedBytes > policy.maxBytesPerProject) {
    const plan = planEviction(
      git,
      live,
      selection.evictable,
      policy.maxBytesPerProject,
      projectedBytes,
    );
    evictedForCap = plan.evict.length;
    projectedBytes = plan.projectedBytes;
    if (!dryRun && plan.evict.length > 0) {
      secondPass = await git.gc(live, { minKeepMs });
    }
  }
  const compression =
    options.compress && policy.compress
      ? git.compressExistingObjects(policy.compressMinBytes, { dryRun })
      : undefined;

  return {
    projectHash: "",
    sessionsScanned: sessions.length,
    snapshotsSeen: selection.snapshotsSeen,
    snapshotsKept: selection.snapshotsKept,
    snapshotsDropped: selection.snapshotsDropped,
    objectsDeleted: firstPass.deletedObjects + secondPass.deletedObjects,
    bytesFreed: firstPass.freedBytes + secondPass.freedBytes,
    deletedHashes: [...firstPass.deletedHashes, ...secondPass.deletedHashes],
    storedBytesBefore,
    storedBytesAfter: dryRun ? projectedBytes : git.getStoreSize(),
    evictedForCap,
    ...(compression ? { compression } : {}),
  };
}

// ── 项目目录层面 ────────────────────────────────────────────────────────

export interface StoreEntry {
  projectHash: string;
  dir: string;
  files: number;
  bytes: number;
  /** 最新一个 object / metadata 文件的修改时间（毫秒）；空壳记目录自己的修改时间 */
  newest: number;
}

export type StoreRemovalReason = "empty" | "orphan" | "project-gone" | "total-cap";

export interface StoreSweepReport {
  storesSeen: number;
  filesSeen: number;
  bytesSeen: number;
  /** 整个删掉的项目 store，附原因 */
  removed: Array<StoreEntry & { reason: StoreRemovalReason }>;
  kept: StoreEntry[];
}

function scanStore(dir: string): StoreEntry {
  let files = 0;
  let bytes = 0;
  let newest = 0;
  for (const sub of ["objects", "metadata"]) {
    const subDir = join(dir, sub);
    let prefixes;
    try {
      prefixes = readdirSync(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const prefix of prefixes) {
      if (!prefix.isDirectory()) continue;
      const prefixDir = join(subDir, prefix.name);
      let names: string[];
      try {
        names = readdirSync(prefixDir);
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          const stat = statSync(join(prefixDir, name));
          if (!stat.isFile()) continue;
          files += 1;
          bytes += stat.size;
          if (stat.mtimeMs > newest) newest = stat.mtimeMs;
        } catch {
          // 正被别的进程删掉
        }
      }
    }
  }
  if (newest === 0) {
    try {
      newest = statSync(dir).mtimeMs;
    } catch {
      newest = 0;
    }
  }
  return { projectHash: basename(dir), dir, files, bytes, newest };
}

/** 列出 file-store 根目录下的全部项目 store（名字不以 . 开头的目录） */
export function listStores(storeRoot: string): StoreEntry[] {
  let entries;
  try {
    entries = readdirSync(storeRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const stores: StoreEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    stores.push(scanStore(join(storeRoot, entry.name)));
  }
  return stores;
}

export interface SweepOptions {
  now?: number;
  /** 永远不从目录层面删掉的项目（当前会话的项目） */
  protect?: Set<string>;
  /**
   * 项目目录已经不在磁盘上的 store（会话头的 cwd 做 realpath 失败）。这种 store 没人能再用到：
   * 超过 retentionDays 没动过就整个删，不等 orphanStoreDays。
   */
  missingProjectDirs?: Set<string>;
}

/** 只算不删：哪些项目 store 该整个删掉。刚写过（minKeepDays）的和 protect 里的一律留 */
export function planStoreSweep(
  stores: StoreEntry[],
  policy: RetentionPolicy,
  options: SweepOptions = {},
): StoreSweepReport {
  const now = options.now ?? Date.now();
  const protect = options.protect ?? new Set<string>();
  const missingProjectDirs = options.missingProjectDirs ?? new Set<string>();
  const minKeepMs = policy.minKeepDays * DAY_MS;
  const orphanMs = policy.orphanStoreDays * DAY_MS;
  // 项目目录没了：按 retentionDays 算（暂时没挂载的卷也走这条，重新挂回来时丢的
  // 也只是保留期之外的旧快照）；retentionDays 关着就退回 orphanStoreDays
  const missingDirMs = policy.retentionDays > 0 ? policy.retentionDays * DAY_MS : orphanMs;
  const isProtected = (store: StoreEntry) =>
    protect.has(store.projectHash) || (store.newest > 0 && now - store.newest < minKeepMs);

  const removed: Array<StoreEntry & { reason: StoreRemovalReason }> = [];
  const kept: StoreEntry[] = [];
  for (const store of stores) {
    if (isProtected(store)) {
      kept.push(store);
    } else if (store.files === 0) {
      removed.push({ ...store, reason: "empty" });
    } else if (
      missingProjectDirs.has(store.projectHash) &&
      missingDirMs > 0 &&
      store.newest > 0 &&
      now - store.newest >= missingDirMs
    ) {
      removed.push({ ...store, reason: "project-gone" });
    } else if (orphanMs > 0 && store.newest > 0 && now - store.newest >= orphanMs) {
      removed.push({ ...store, reason: "orphan" });
    } else {
      kept.push(store);
    }
  }
  // 总量上限：从最久没动的项目删起
  if (policy.maxBytesTotal > 0) {
    let total = kept.reduce((sum, store) => sum + store.bytes, 0);
    for (const store of [...kept].sort((a, b) => a.newest - b.newest)) {
      if (total <= policy.maxBytesTotal) break;
      if (isProtected(store)) continue;
      kept.splice(kept.indexOf(store), 1);
      removed.push({ ...store, reason: "total-cap" });
      total -= store.bytes;
    }
  }
  return {
    storesSeen: stores.length,
    filesSeen: stores.reduce((sum, store) => sum + store.files, 0),
    bytesSeen: stores.reduce((sum, store) => sum + store.bytes, 0),
    removed,
    kept,
  };
}

export function applyStoreRemovals(removed: Array<{ dir: string }>): void {
  for (const { dir } of removed) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/** 扫一遍 file-store 根目录并按策略清理整个项目 store；dryRun 只报告 */
export function sweepOrphanStores(
  storeRoot: string,
  policy: RetentionPolicy,
  options: SweepOptions & { dryRun?: boolean } = {},
): StoreSweepReport {
  const report = planStoreSweep(listStores(storeRoot), policy, options);
  if (!options.dryRun) applyStoreRemovals(report.removed);
  return report;
}

// ── 一次完整的维护 ──────────────────────────────────────────────────────

export interface MaintenanceReport {
  dryRun: boolean;
  policy: RetentionPolicy;
  /** 离上次自动维护不到 autoMaintenanceHours，这次什么都没做 */
  throttled: boolean;
  stores: StoreSweepReport;
  projects: ProjectPruneReport[];
  sessionsScanned: number;
  /**
   * 整个删掉的 store 里，项目目录还在、会话还在引用快照的有几个。这些项目是按
   * orphanStoreDays / maxBytesTotal 整个删的，它们会话的旧快照（哪怕在"每会话最近 N 个"
   * 之内）随之消失——想保住就把 orphanStoreDays 调大或设 0。
   */
  removedStoresWithSessions: number;
  durationMs: number;
}

export interface MaintenanceInput {
  agentDir: string;
  /** 只做项目级清理的范围（默认：全部有 store 的项目）；目录层面的清理总是看全部 */
  projectHashes?: Set<string>;
  /** 永远不从目录层面删掉的项目（当前会话的项目） */
  protect?: Set<string>;
  /** 覆盖缺省策略的一部分 */
  policy?: Partial<RetentionPolicy>;
  dryRun?: boolean;
  /** 忽略自动维护的节流 */
  force?: boolean;
  /** 顺手把 store 里存量的明文对象压一遍；默认 true */
  compress?: boolean;
  now?: number;
  log?: (message: string) => void;
}

const MAINTENANCE_MARKER = ".maintenance.json";
/** 会话扫描缓存（见"扫描缓存"一节）；listStores 会跳过以 . 开头的条目，它不会被当成项目 store */
export const SCAN_CACHE_FILE = ".maintenance-cache.json";

function readLastMaintenance(storeRoot: string): number {
  try {
    const parsed = JSON.parse(readFileSync(join(storeRoot, MAINTENANCE_MARKER), "utf-8")) as {
      lastRun?: unknown;
    };
    return typeof parsed.lastRun === "number" ? parsed.lastRun : 0;
  } catch {
    return 0;
  }
}

function loadScanCache(storeRoot: string): SessionScanCache {
  try {
    return sessionScanCacheFromJson(readFileSync(join(storeRoot, SCAN_CACHE_FILE), "utf-8"));
  } catch {
    return new Map();
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export async function runFileStoreMaintenance(input: MaintenanceInput): Promise<MaintenanceReport> {
  const started = Date.now();
  const now = input.now ?? Date.now();
  const dryRun = input.dryRun ?? false;
  const policy = resolveRetentionPolicy({ fileStore: input.policy });
  const storeRoot = join(input.agentDir, "file-store");
  const sessionsRoot = join(input.agentDir, "sessions");
  const log = input.log ?? (() => {});

  const throttled =
    !dryRun &&
    !input.force &&
    now - readLastMaintenance(storeRoot) < policy.autoMaintenanceHours * HOUR_MS;
  if (throttled) {
    log(`file-store 维护：${policy.autoMaintenanceHours} 小时内刚做过，跳过`);
    return {
      dryRun,
      policy,
      throttled: true,
      stores: { storesSeen: 0, filesSeen: 0, bytesSeen: 0, removed: [], kept: [] },
      projects: [],
      sessionsScanned: 0,
      removedStoresWithSessions: 0,
      durationMs: Date.now() - started,
    };
  }
  log(`file-store 维护${dryRun ? "（预演）" : ""}：${JSON.stringify(policy)}`);

  // 1. 列出 store，定下这次做项目级清理的范围：有对象的 store 里，调用方给了范围就
  //    取交集（CLI 只做当前会话的项目），没给就是全部
  const storeEntries = listStores(storeRoot);
  const storeHashes = new Set(
    storeEntries.filter((store) => store.files > 0).map((store) => store.projectHash),
  );
  const scope = input.projectHashes
    ? new Set([...input.projectHashes].filter((hash) => storeHashes.has(hash)))
    : storeHashes;

  // 2. 会话扫描（只读；结果按文件缓存）。归属判断不出来的会话（没有 cwd）不知道属于
  //    哪个 store，它们的快照在每个项目里都受保护——当"额外保护"传进去，不计入统计。
  const scanCache = loadScanCache(storeRoot);
  const scanStarted = Date.now();
  const byProject = await collectSnapshotsByProject(sessionsRoot, scope, scanCache);
  const unknownSessions = byProject.get(UNKNOWN_PROJECT) ?? [];
  const unknownProtect = new Set<string>();
  for (const session of unknownSessions) {
    for (const snapshot of session.snapshots) {
      unknownProtect.add(snapshot.snapshotTreeHash);
      if (snapshot.baselineTreeHash) unknownProtect.add(snapshot.baselineTreeHash);
    }
    for (const hash of session.pinnedTreeHashes) unknownProtect.add(hash);
  }
  // 项目目录已经不在磁盘上的 store：它的会话全都指不到一个存在的目录
  const missingProjectDirs = new Set<string>();
  for (const hash of scope) {
    const own = byProject.get(hash) ?? [];
    if (own.length > 0 && own.every((session) => session.projectDirMissing)) {
      missingProjectDirs.add(hash);
    }
  }
  let sessionsScanned = 0;
  for (const hash of scope) sessionsScanned += (byProject.get(hash) ?? []).length;

  // 3. 目录层面：哪些项目 store 整个删掉（先只算；最后统一执行）
  const stores = planStoreSweep(storeEntries, policy, {
    now,
    protect: input.protect,
    missingProjectDirs,
  });
  const reasonCount = (reason: StoreRemovalReason) =>
    stores.removed.filter((s) => s.reason === reason).length;
  const removedStoresWithSessions = stores.removed.filter((store) =>
    (byProject.get(store.projectHash) ?? []).some(
      (session) => !session.projectDirMissing && session.snapshots.length > 0,
    ),
  ).length;
  log(
    `项目 store ${stores.storesSeen} 个 / ${stores.filesSeen} 个文件 / ${formatMb(stores.bytesSeen)}；` +
      `${stores.removed.length} 个将整个删除（空壳 ${reasonCount("empty")}，${policy.orphanStoreDays} 天以上没动 ${reasonCount("orphan")}，项目目录已不在 ${reasonCount("project-gone")}，总量上限 ${reasonCount("total-cap")}）` +
      (removedStoresWithSessions > 0
        ? `；注意其中 ${removedStoresWithSessions} 个的项目目录还在、会话还引用着快照（按"项目多久没动"整删，这些会话的旧快照随之消失）`
        : ""),
  );

  // 4. 项目级清理：只做留下来的
  const surviving = new Set(stores.kept.map((store) => store.projectHash));
  const projects: ProjectPruneReport[] = [];
  for (const store of stores.kept) {
    if (store.files === 0 || !scope.has(store.projectHash) || !surviving.has(store.projectHash)) {
      continue;
    }
    const own = byProject.get(store.projectHash) ?? [];
    const git = new InternalGit(store.dir, {
      compress: policy.compress,
      compressMinBytes: policy.compressMinBytes,
    });
    const report = await pruneProjectStore(git, own, policy, {
      dryRun,
      now,
      compress: input.compress ?? true,
      protectHashes: unknownProtect,
    });
    projects.push({ ...report, projectHash: store.projectHash });
    log(
      `  ${store.projectHash}: 会话 ${own.length}，快照 ${report.snapshotsSeen}（留 ${report.snapshotsKept}，清 ${report.snapshotsDropped}，为上限再淘汰 ${report.evictedForCap}）；` +
        `${formatMb(report.storedBytesBefore)} → ${formatMb(report.storedBytesAfter)}${report.compression ? `，压缩 ${report.compression.compressed} 个对象` : ""}`,
    );
  }
  log(
    `会话扫描 ${((Date.now() - scanStarted) / 1000).toFixed(1)} s（范围内 ${sessionsScanned} 个，归属不明 ${unknownSessions.length} 个，缓存 ${scanCache.size} 条）`,
  );

  // 4. 真正删目录（预演模式到这里就结束；缓存也不落盘，预演不该留下任何东西）
  if (!dryRun) {
    applyStoreRemovals(stores.removed);
    try {
      writeFileSync(join(storeRoot, MAINTENANCE_MARKER), JSON.stringify({ lastRun: now }));
      writeFileSync(join(storeRoot, SCAN_CACHE_FILE), sessionScanCacheToJson(scanCache));
    } catch {
      // 标记 / 缓存写不进去只影响节流和下次扫描的速度
    }
  }

  return {
    dryRun,
    policy,
    throttled: false,
    stores,
    projects,
    sessionsScanned,
    removedStoresWithSessions,
    durationMs: Date.now() - started,
  };
}

/** 当前会话所属项目 store 的目录名（file-store/<这个名字>）；会话的 cwd 一定存在 */
export function projectHashFor(cwd: string): string | null {
  return projectRefOf(cwd).hash;
}
