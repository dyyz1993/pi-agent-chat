/**
 * @vitest-environment node
 *
 * file-store 保留策略（extensions/_compat/file-store/retention.ts）的单测。
 *
 * 背景：fork 的 gc 把所有树都当受保护对象，100 MB 上限从未生效，真实 store 长到 2.4 GB /
 * 27 万个文件 / 4.2 万个项目目录。这里在临时目录里搭出会话文件 + 对象 store，验证：
 *  - 策略解析（大小写法、部分覆盖、非法值回落）；
 *  - 会话扫描按项目归集，待审 / 审批引用 / 归属判断不出来这些边角；
 *  - 哪些快照留、哪些清；为上限淘汰时不碰最新 / 待审 / 新的；
 *  - 项目目录层面：空壳、久未使用、总量上限、protect；
 *  - 一次完整维护的节流、预演、落地。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import {
  computeProjectHash,
  InternalGit,
} from "../../../../extensions/_compat/file-store/internal-git";
import {
  collectSnapshotsByProject,
  DEFAULT_RETENTION_POLICY,
  listStores,
  parseSizeLimit,
  planStoreSweep,
  pruneProjectStore,
  resolveRetentionPolicy,
  runFileStoreMaintenance,
  SCAN_CACHE_FILE,
  selectLiveTrees,
  sessionScanCacheFromJson,
  sessionScanCacheToJson,
  UNKNOWN_PROJECT,
  type RetentionPolicy,
  type SessionSnapshots,
  type SnapshotRef,
} from "../../../../extensions/_compat/file-store/retention";
import { resolveProjectIdentity } from "../../../../extensions/_compat/storage";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pi-file-store-retention-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

/** 一个"项目"：临时目录 + 它在 file-store 下的目录名 */
function makeProject(): { dir: string; hash: string } {
  const dir = tempDir("project");
  return { dir, hash: computeProjectHash(resolveProjectIdentity(dir)) };
}

interface SessionEntrySpec {
  customType: string;
  data: Record<string, unknown>;
  /** 距 NOW 多少天前 */
  daysAgo?: number;
  id?: string;
}

/** fork 时代的会话桶编码（与 app 的 encodeCwd 同款），只是为了把文件放到真实布局的位置 */
function legacyBucket(cwd: string): string {
  return `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`;
}

/** 按真实布局写一个会话文件：<agentDir>/sessions/<bucket>/<id>.jsonl */
function writeSession(agentDir: string, cwd: string | null, entries: SessionEntrySpec[]): string {
  const bucket = join(agentDir, "sessions", legacyBucket(cwd ?? "/unknown"));
  mkdirSync(bucket, { recursive: true });
  const file = join(bucket, `${randomUUID()}.jsonl`);
  const sessionId = randomUUID();
  const lines = [JSON.stringify({ type: "session", version: 3, id: sessionId, cwd })];
  for (const entry of entries) {
    lines.push(
      JSON.stringify({
        type: "custom",
        id: entry.id ?? randomUUID(),
        parentId: sessionId,
        timestamp: new Date(NOW - (entry.daysAgo ?? 0) * DAY).toISOString(),
        customType: entry.customType,
        data: entry.data,
      }),
    );
  }
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

function snapshotEntry(
  daysAgo: number,
  turnIndex: number,
  treeHash: string,
  baselineTreeHash: string | null = null,
  id?: string,
): SessionEntrySpec {
  return {
    customType: "step-snapshot",
    daysAgo,
    id,
    data: {
      baselineTreeHash,
      snapshotTreeHash: treeHash,
      diff: { added: [], modified: [`turn-${turnIndex}.txt`], deleted: [] },
      turnIndex,
    },
  };
}

const reviewTurn = (
  daysAgo: number,
  turnIndex: number,
  path: string,
  status = "modified",
): SessionEntrySpec => ({
  customType: "file-review-turn",
  daysAgo,
  data: { turnIndex, timestamp: NOW - daysAgo * DAY, changes: [{ path, status }] },
});

const approval = (
  daysAgo: number,
  path: string,
  status: "approved" | "rejected",
): SessionEntrySpec => ({
  customType: "file-approval",
  daysAgo,
  data: { path, status, timestamp: NOW - daysAgo * DAY },
});

/** 不压缩的 store：断言磁盘字节数时数字才是确定的 */
function openStore(agentDir: string, projectHash: string): InternalGit {
  return new InternalGit(join(agentDir, "file-store", projectHash), { compress: false });
}

/** 在 store 里造 count 个快照树：每个带一个独有的大文件，外加一个所有快照共用的文件 */
function seedSnapshots(git: InternalGit, count: number): string[] {
  const trees: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const { treeHash } = git.writeTree(
      new Map([
        ["shared.txt", "shared content"],
        [`turn-${index}.txt`, uniqueContent(index)],
      ]),
    );
    trees.push(treeHash);
  }
  return trees;
}

function uniqueContent(index: number): string {
  return `unique content ${index} ${"u".repeat(3000)}`;
}

/** 把一个项目 store 里的文件和目录时间拨到 daysAgo 天前 */
function backdateStore(storeDir: string, daysAgo: number): void {
  const when = new Date(NOW - daysAgo * DAY);
  for (const sub of ["objects", "metadata"]) {
    const subDir = join(storeDir, sub);
    if (!existsSync(subDir)) continue;
    for (const prefix of readdirSync(subDir)) {
      const prefixDir = join(subDir, prefix);
      for (const name of readdirSync(prefixDir)) {
        utimesSync(join(prefixDir, name), when, when);
      }
      utimesSync(prefixDir, when, when);
    }
    utimesSync(subDir, when, when);
  }
  utimesSync(storeDir, when, when);
}

describe("policy", () => {
  it("parses sizes written as numbers or with units", () => {
    expect(parseSizeLimit(1024, -1)).toBe(1024);
    expect(parseSizeLimit("100MB", -1)).toBe(100 * 1024 * 1024);
    expect(parseSizeLimit("1.5GB", -1)).toBe(1.5 * 1024 * 1024 * 1024);
    expect(parseSizeLimit(" 512 kb ", -1)).toBe(512 * 1024);
    expect(parseSizeLimit("10", -1)).toBe(10);
    expect(parseSizeLimit("10MBX", -1)).toBe(-1);
    expect(parseSizeLimit(-5, -1)).toBe(-1);
    expect(parseSizeLimit(null, -1)).toBe(-1);
  });

  it("merges a partial fileStore block over the defaults and falls back on junk", () => {
    const policy = resolveRetentionPolicy({
      fileStore: {
        retentionDays: 7,
        maxBytesPerProject: "20MB",
        compress: false,
        keepLastPerSession: -3,
        orphanStoreDays: "soon",
      },
    });
    expect(policy.retentionDays).toBe(7);
    expect(policy.maxBytesPerProject).toBe(20 * 1024 * 1024);
    expect(policy.compress).toBe(false);
    expect(policy.keepLastPerSession).toBe(DEFAULT_RETENTION_POLICY.keepLastPerSession);
    expect(policy.orphanStoreDays).toBe(DEFAULT_RETENTION_POLICY.orphanStoreDays);
    expect(resolveRetentionPolicy(undefined)).toEqual(DEFAULT_RETENTION_POLICY);
    expect(resolveRetentionPolicy({ fileStore: "garbage" })).toEqual(DEFAULT_RETENTION_POLICY);
  });
});

describe("collectSnapshotsByProject", () => {
  it("groups sessions by the project store they belong to and reads pending state", async () => {
    const agentDir = tempDir("agent");
    const a = makeProject();
    const b = makeProject();
    writeSession(agentDir, a.dir, [
      snapshotEntry(10, 0, "aaaa0000", null, "snap-0"),
      reviewTurn(10, 0, "src/a.ts"),
      approval(9, "src/a.ts", "approved"),
      snapshotEntry(8, 1, "aaaa0001", "aaaa0000", "snap-1"),
      reviewTurn(8, 1, "src/b.ts"),
      approval(7, "src/c.ts", "rejected"),
      {
        customType: "unrevert-point",
        daysAgo: 7,
        data: { rolledBackToLeaf: "x", preRollbackTreeHash: "unrevert-tree" },
      },
      {
        customType: "file-approval",
        daysAgo: 6,
        data: {
          path: "src/d.ts",
          status: "approved",
          timestamp: 1,
          snapshotTreeHash: "approval-tree",
        },
      },
    ]);
    writeSession(agentDir, b.dir, [snapshotEntry(1, 0, "bbbb0000", null)]);
    // 项目目录已经不存在：按原始路径算 store 键，并打上"目录已不在"的标记
    const goneCwd = "/nonexistent/path/for-retention-test";
    writeSession(agentDir, goneCwd, [snapshotEntry(1, 0, "cccc0000", null)]);
    // 连 cwd 都没有的会话：归属完全判断不出来
    writeSession(agentDir, null, [snapshotEntry(1, 0, "eeee0000", null)]);
    writeSession(agentDir, b.dir, []);

    const byProject = await collectSnapshotsByProject(join(agentDir, "sessions"));

    const goneHash = computeProjectHash(goneCwd);
    expect([...byProject.keys()].sort()).toEqual(
      [UNKNOWN_PROJECT, a.hash, b.hash, goneHash].sort(),
    );
    const aSessions = byProject.get(a.hash)!;
    expect(aSessions).toHaveLength(1);
    expect(aSessions[0]!.cwd).toBe(a.dir);
    expect(aSessions[0]!.projectDirMissing).toBeUndefined();
    // 第 0 轮：a.ts 在第 9 天被批准 → 已审完；第 1 轮：b.ts 从没审过 → 待审
    expect(aSessions[0]!.snapshots.map((s) => [s.entryId, s.turnIndex, s.pending])).toEqual([
      ["snap-0", 0, false],
      ["snap-1", 1, true],
    ]);
    expect(aSessions[0]!.snapshots[1]!.baselineTreeHash).toBe("aaaa0000");
    expect([...aSessions[0]!.pinnedTreeHashes].sort()).toEqual(["approval-tree", "unrevert-tree"]);
    expect(
      byProject.get(b.hash)!.flatMap((s) => s.snapshots.map((x) => x.snapshotTreeHash)),
    ).toEqual(["bbbb0000"]);
    expect(byProject.get(goneHash)![0]!.projectDirMissing).toBe(true);
    expect(byProject.get(UNKNOWN_PROJECT)![0]!.projectHash).toBeNull();
    expect(byProject.get(UNKNOWN_PROJECT)).toHaveLength(1);
  });

  it("only reads past the header for projects in scope", async () => {
    const agentDir = tempDir("agent");
    const a = makeProject();
    const b = makeProject();
    writeSession(agentDir, a.dir, [snapshotEntry(1, 0, "aaaa0000", null)]);
    writeSession(agentDir, b.dir, [snapshotEntry(1, 0, "bbbb0000", null)]);

    const byProject = await collectSnapshotsByProject(
      join(agentDir, "sessions"),
      new Set([a.hash]),
    );

    expect([...byProject.keys()]).toEqual([a.hash]);
  });

  it("ignores files that are not session files and survives a missing sessions root", async () => {
    const agentDir = tempDir("agent");
    mkdirSync(join(agentDir, "sessions", "--some-bucket--"), { recursive: true });
    writeFileSync(join(agentDir, "sessions", "--some-bucket--", "junk.jsonl"), "not json\n");
    writeFileSync(
      join(agentDir, "sessions", "--some-bucket--", "notes.txt"),
      '{"type":"session","cwd":"/x"}\n',
    );
    expect(await collectSnapshotsByProject(join(agentDir, "sessions"))).toEqual(new Map());
    expect(await collectSnapshotsByProject(join(agentDir, "nowhere"))).toEqual(new Map());
  });
});

describe("selectLiveTrees", () => {
  interface Spec {
    daysAgo: number;
    hash: string;
    pending?: boolean;
    baseline?: string | null;
  }

  const session = (projectHash: string | null, specs: Spec[]): SessionSnapshots => ({
    file: "x.jsonl",
    cwd: "/x",
    projectHash,
    pinnedTreeHashes: new Set<string>(),
    snapshots: specs.map(
      (spec, index): SnapshotRef => ({
        entryId: `e${index}`,
        turnIndex: index,
        timestamp: spec.daysAgo < 0 ? 0 : NOW - spec.daysAgo * DAY,
        snapshotTreeHash: spec.hash,
        baselineTreeHash: spec.baseline ?? null,
        pending: spec.pending ?? false,
      }),
    ),
  });

  it("keeps the newest window and everything inside the retention period", () => {
    // 29 天前 … 今天，一天一个
    const specs = Array.from({ length: 30 }, (_, index) => ({
      daysAgo: 29 - index,
      hash: `t${index}`,
    }));
    const wide = selectLiveTrees(
      [session("p", specs)],
      { ...DEFAULT_RETENTION_POLICY, minKeepDays: 0 },
      NOW,
    );
    expect(wide.snapshotsKept).toBe(30);

    const narrow = selectLiveTrees(
      [session("p", specs)],
      { ...DEFAULT_RETENTION_POLICY, retentionDays: 5, keepLastPerSession: 3, minKeepDays: 0 },
      NOW,
    );
    // 最近 3 个 ∪ 5 天内的（t25~t29）= t25~t29
    expect([...narrow.live]).toEqual(["t25", "t26", "t27", "t28", "t29"]);
    expect(narrow.snapshotsDropped).toBe(25);
  });

  it("always keeps a session's latest snapshot even with the window closed", () => {
    const only = selectLiveTrees(
      [
        session("p", [
          { daysAgo: 400, hash: "old-latest" },
          { daysAgo: 410, hash: "older" },
        ]),
      ],
      { ...DEFAULT_RETENTION_POLICY, retentionDays: 0, keepLastPerSession: 0, minKeepDays: 0 },
      NOW,
    );
    expect([...only.live]).toEqual(["old-latest"]);
  });

  it("keeps pending snapshots and baselines; neither the latest nor a pending one is an eviction candidate", () => {
    const result = selectLiveTrees(
      [
        session("p", [
          { daysAgo: 400, hash: "latest", baseline: "latest-base" },
          { daysAgo: 410, hash: "pending-old", pending: true },
          { daysAgo: 420, hash: "plain-old" },
        ]),
      ],
      { ...DEFAULT_RETENTION_POLICY, retentionDays: 1, keepLastPerSession: 1, minKeepDays: 0 },
      NOW,
    );
    expect(result.live.has("pending-old")).toBe(true);
    expect(result.live.has("latest-base")).toBe(true);
    expect(result.live.has("plain-old")).toBe(false);
    expect(result.evictable).toEqual([]);
  });

  it("treats trees pinned by approvals / unrevert points as live", () => {
    const pinned = session("p", []);
    pinned.pinnedTreeHashes.add("pinned-by-approval");
    const result = selectLiveTrees([pinned], DEFAULT_RETENTION_POLICY, NOW);
    expect(result.live.has("pinned-by-approval")).toBe(true);
  });

  it("treats snapshots with an unreadable timestamp as unknown age and keeps them", () => {
    const result = selectLiveTrees(
      [
        session("p", [
          { daysAgo: 10, hash: "latest" },
          { daysAgo: -1, hash: "no-timestamp" },
        ]),
      ],
      { ...DEFAULT_RETENTION_POLICY, retentionDays: 1, keepLastPerSession: 1, minKeepDays: 0 },
      NOW,
    );
    expect(result.live.has("no-timestamp")).toBe(true);
  });

  it("protects every snapshot of a session whose project cannot be resolved", () => {
    const result = selectLiveTrees(
      [
        session(null, [
          { daysAgo: 300, hash: "a" },
          { daysAgo: 301, hash: "b" },
        ]),
      ],
      { ...DEFAULT_RETENTION_POLICY, retentionDays: 1, keepLastPerSession: 1, minKeepDays: 0 },
      NOW,
    );
    expect([...result.live].sort()).toEqual(["a", "b"]);
    expect(result.evictable).toEqual([]);
  });

  it("excludes fresh snapshots from the eviction candidates", () => {
    const result = selectLiveTrees(
      [
        session("p", [
          { daysAgo: 1, hash: "latest" },
          { daysAgo: 0.5, hash: "fresh" },
        ]),
      ],
      { ...DEFAULT_RETENTION_POLICY, minKeepDays: 2 },
      NOW,
    );
    // 两个都留着（都在保留期内），但半天前那个太新，不能当淘汰候选
    expect(result.snapshotsKept).toBe(2);
    expect(result.evictable).toEqual([]);
  });
});

describe("pruneProjectStore", () => {
  /** count 个快照，隔天一个到今天；条目的 baseline 指向上一轮；extra 追加在同一个会话文件里 */
  async function seed(
    agentDir: string,
    project: { dir: string; hash: string },
    count: number,
    extra: SessionEntrySpec[] = [],
  ) {
    const git = openStore(agentDir, project.hash);
    const trees = seedSnapshots(git, count);
    writeSession(agentDir, project.dir, [
      ...trees.map((treeHash, index) =>
        snapshotEntry(
          (count - 1 - index) * 2,
          index,
          treeHash,
          index > 0 ? trees[index - 1]! : null,
        ),
      ),
      ...extra,
    ]);
    const sessions = (
      await collectSnapshotsByProject(join(agentDir, "sessions"), new Set([project.hash]))
    ).get(project.hash)!;
    return { git, trees, sessions };
  }

  it("drops snapshots outside the window together with blobs only they used", async () => {
    const agentDir = tempDir("agent");
    const project = makeProject();
    const { git, trees, sessions } = await seed(agentDir, project, 12);
    const policy: RetentionPolicy = {
      ...DEFAULT_RETENTION_POLICY,
      retentionDays: 5,
      keepLastPerSession: 2,
      minKeepDays: 0,
      compress: false,
    };

    const report = await pruneProjectStore(git, sessions, policy, { now: NOW, compress: false });

    // 5 天内的：t9（4 天前）、t10（2 天前）、t11（今天）；最近 2 个也在其中；
    // 外加 t9 的基线 t8。t0~t7 连同只有它们用到的 blob 一起清掉
    for (const [index, treeHash] of trees.entries()) {
      expect(git.hasObject(treeHash), `tree ${index}`).toBe(index >= 8);
    }
    expect(git.hasObject(git.hashContent("shared content"))).toBe(true);
    expect(git.hasObject(git.hashContent(uniqueContent(0)))).toBe(false);
    expect(git.hasObject(git.hashContent(uniqueContent(11)))).toBe(true);
    expect(report.snapshotsSeen).toBe(12);
    expect(report.snapshotsDropped).toBe(9);
    expect(report.snapshotsKept).toBe(3);
    expect(report.objectsDeleted).toBeGreaterThan(0);
    expect(report.storedBytesAfter).toBeLessThan(report.storedBytesBefore);
  });

  it("dryRun reports the same decision without touching the store", async () => {
    const agentDir = tempDir("agent");
    const project = makeProject();
    const { git, trees, sessions } = await seed(agentDir, project, 6);
    const policy: RetentionPolicy = {
      ...DEFAULT_RETENTION_POLICY,
      retentionDays: 3,
      keepLastPerSession: 1,
      minKeepDays: 0,
      compress: false,
    };

    const dry = await pruneProjectStore(git, sessions, policy, { now: NOW, dryRun: true });
    for (const treeHash of trees) expect(git.hasObject(treeHash)).toBe(true);
    expect(dry.snapshotsDropped).toBeGreaterThan(0);

    const real = await pruneProjectStore(git, sessions, policy, { now: NOW, compress: false });
    expect(real.snapshotsDropped).toBe(dry.snapshotsDropped);
    expect(real.storedBytesAfter).toBeLessThan(dry.storedBytesBefore);
    // 预演估的"清完之后"和真实的相差不超过一个磁盘块的零头
    expect(Math.abs(real.storedBytesAfter - dry.storedBytesAfter)).toBeLessThanOrEqual(64);
  });

  it("evicts the oldest evictable snapshots to get under maxBytesPerProject, never the latest or a pending one", async () => {
    const agentDir = tempDir("agent");
    const project = makeProject();
    // 第 4 个快照那一轮还有文件没审完（审查记录和快照在同一个会话文件里）
    const { git, trees, sessions } = await seed(agentDir, project, 10, [
      reviewTurn(9, 4, "src/pending.ts"),
    ]);
    // 上限正好放得下"该留的"：待审的 t4、最近的 t7 t8 t9 和共用文件。按真实字节数算，
    // 不用"每个快照一样大"去估（树对象的哈希长度会差一个字节）
    const survivors = [4, 7, 8, 9].flatMap((index) => [
      trees[index]!,
      git.hashContent(uniqueContent(index)),
    ]);
    survivors.push(git.hashContent("shared content"));
    const policy: RetentionPolicy = {
      ...DEFAULT_RETENTION_POLICY,
      retentionDays: 365,
      keepLastPerSession: 100,
      minKeepDays: 0,
      maxBytesPerProject: survivors.reduce((sum, hash) => sum + git.storedSizeOf(hash), 0),
      compress: false,
    };

    const report = await pruneProjectStore(git, sessions, policy, { now: NOW, compress: false });

    expect(git.getStoreSize()).toBe(policy.maxBytesPerProject);
    // 从最旧的开始淘汰，跳过待审的那个：0、1、2、3、5、6 没了，正好 6 个
    expect(report.evictedForCap).toBe(6);
    expect(git.hasObject(trees[9])).toBe(true); // 最新
    expect(git.hasObject(trees[4])).toBe(true); // 待审
    for (const [index, treeHash] of trees.entries()) {
      expect(git.hasObject(treeHash), `tree ${index}`).toBe(index >= 7 || index === 4);
    }
  });

  it("compresses legacy plain objects when asked", async () => {
    const agentDir = tempDir("agent");
    const project = makeProject();
    const { git, trees, sessions } = await seed(agentDir, project, 3);
    expect(git.getStoreStats().compressedObjects).toBe(0);

    const report = await pruneProjectStore(git, sessions, DEFAULT_RETENTION_POLICY, {
      now: NOW,
      compress: true,
    });

    expect(report.compression?.compressed).toBe(3);
    expect(git.getStoreStats().compressedObjects).toBe(3);
    for (const treeHash of trees) {
      expect(git.readTree(treeHash)!.get("shared.txt")).toBe("shared content");
    }
  });
});

describe("planStoreSweep", () => {
  it("removes empty skeletons and stores untouched for orphanStoreDays, keeps the rest", () => {
    const storeRoot = tempDir("store-root");
    const skeleton = join(storeRoot, "aaaa1111");
    const orphan = join(storeRoot, "aaaa2222");
    const recent = join(storeRoot, "aaaa3333");
    new InternalGit(skeleton, { compress: false });
    new InternalGit(orphan, { compress: false }).writeTree(new Map([["a.txt", "old"]]));
    new InternalGit(recent, { compress: false }).writeTree(new Map([["a.txt", "new"]]));
    backdateStore(skeleton, 30);
    backdateStore(orphan, 120);
    backdateStore(recent, 10);

    const plan = planStoreSweep(listStores(storeRoot), DEFAULT_RETENTION_POLICY, { now: NOW });

    expect(plan.storesSeen).toBe(3);
    expect(plan.removed.map((s) => [s.projectHash, s.reason])).toEqual([
      ["aaaa1111", "empty"],
      ["aaaa2222", "orphan"],
    ]);
    expect(plan.kept.map((s) => s.projectHash)).toEqual(["aaaa3333"]);
    expect(plan.filesSeen).toBe(listStores(storeRoot).reduce((sum, store) => sum + store.files, 0));
  });

  it("never removes a protected or freshly written store", () => {
    const storeRoot = tempDir("store-root");
    const fresh = join(storeRoot, "bbbb1111");
    const guarded = join(storeRoot, "bbbb2222");
    new InternalGit(fresh, { compress: false }).writeTree(new Map([["a.txt", "just written"]]));
    new InternalGit(guarded, { compress: false }).writeTree(
      new Map([["a.txt", "old but guarded"]]),
    );
    backdateStore(guarded, 400);

    const plan = planStoreSweep(listStores(storeRoot), DEFAULT_RETENTION_POLICY, {
      now: NOW,
      protect: new Set(["bbbb2222"]),
    });

    expect(plan.removed).toEqual([]);
    expect(plan.kept.map((s) => s.projectHash).sort()).toEqual(["bbbb1111", "bbbb2222"]);
  });

  it("removes a store whose project directory is gone once it is older than retentionDays", () => {
    const storeRoot = tempDir("store-root");
    const gone = join(storeRoot, "eeee1111");
    const goneButFresh = join(storeRoot, "eeee2222");
    const goneButGuarded = join(storeRoot, "eeee3333");
    const present = join(storeRoot, "eeee4444");
    for (const dir of [gone, goneButFresh, goneButGuarded, present]) {
      new InternalGit(dir, { compress: false }).writeTree(new Map([["a.txt", dir]]));
    }
    backdateStore(gone, 40);
    backdateStore(goneButFresh, 10);
    backdateStore(goneButGuarded, 40);
    backdateStore(present, 40);

    const plan = planStoreSweep(listStores(storeRoot), DEFAULT_RETENTION_POLICY, {
      now: NOW,
      protect: new Set(["eeee3333"]),
      missingProjectDirs: new Set(["eeee1111", "eeee2222", "eeee3333"]),
    });

    // 40 天 > retentionDays 30：不等 orphanStoreDays 90，现在就删
    expect(plan.removed.map((s) => [s.projectHash, s.reason])).toEqual([
      ["eeee1111", "project-gone"],
    ]);
    expect(plan.kept.map((s) => s.projectHash).sort()).toEqual([
      "eeee2222",
      "eeee3333",
      "eeee4444",
    ]);
    // retentionDays 关掉后退回 orphanStoreDays（90 天）：40 天的还不删
    const noRetention = planStoreSweep(
      listStores(storeRoot),
      { ...DEFAULT_RETENTION_POLICY, retentionDays: 0 },
      { now: NOW, missingProjectDirs: new Set(["eeee1111"]) },
    );
    expect(noRetention.removed).toEqual([]);
    expect(noRetention.kept.map((s) => s.projectHash)).toContain("eeee1111");
  });

  it("drops the oldest stores first when the total exceeds maxBytesTotal", () => {
    const storeRoot = tempDir("store-root");
    const hashes = ["cccc1111", "cccc2222", "cccc3333"];
    hashes.forEach((hash, index) => {
      new InternalGit(join(storeRoot, hash), { compress: false }).writeTree(
        new Map([["a.txt", `store ${index} ${"x".repeat(400)}`]]),
      );
    });
    backdateStore(join(storeRoot, hashes[0]!), 40);
    backdateStore(join(storeRoot, hashes[1]!), 20);
    backdateStore(join(storeRoot, hashes[2]!), 10);
    const total = listStores(storeRoot).reduce((sum, store) => sum + store.bytes, 0);

    // 三个大小相近的 store：上限卡在 80%，删掉最旧的那个（剩 2/3）就降下来了
    const plan = planStoreSweep(
      listStores(storeRoot),
      { ...DEFAULT_RETENTION_POLICY, maxBytesTotal: Math.floor(total * 0.8) },
      { now: NOW },
    );

    expect(plan.removed.map((s) => [s.projectHash, s.reason])).toEqual([["cccc1111", "total-cap"]]);
    expect(plan.kept.map((s) => s.projectHash)).toEqual(["cccc2222", "cccc3333"]);
  });
});

describe("runFileStoreMaintenance", () => {
  it("dryRun changes nothing; the real run removes orphan stores, prunes and records the throttle marker", async () => {
    const agentDir = tempDir("agent");
    const live = makeProject();
    const dead = makeProject();
    const liveGit = openStore(agentDir, live.hash);
    const liveTrees = seedSnapshots(liveGit, 6);
    writeSession(
      agentDir,
      live.dir,
      liveTrees.map((treeHash, index) =>
        snapshotEntry((5 - index) * 2, index, treeHash, index > 0 ? liveTrees[index - 1]! : null),
      ),
    );
    const deadGit = openStore(agentDir, dead.hash);
    const deadTree = deadGit.writeTree(new Map([["gone.txt", "old project"]])).treeHash;
    writeSession(agentDir, dead.dir, [snapshotEntry(200, 0, deadTree)]);
    backdateStore(join(agentDir, "file-store", dead.hash), 200);
    const skeleton = join(agentDir, "file-store", "dddd1111");
    new InternalGit(skeleton, { compress: false });
    backdateStore(skeleton, 30);
    const policy: Partial<RetentionPolicy> = {
      retentionDays: 3,
      keepLastPerSession: 1,
      minKeepDays: 0,
      compress: false,
    };

    const dry = await runFileStoreMaintenance({ agentDir, policy, dryRun: true, now: NOW });
    expect(dry.throttled).toBe(false);
    expect(dry.stores.removed.map((s) => s.projectHash).sort()).toEqual(
      ["dddd1111", dead.hash].sort(),
    );
    expect(existsSync(join(agentDir, "file-store", dead.hash))).toBe(true);
    expect(liveGit.hasObject(liveTrees[0]!)).toBe(true);
    expect(existsSync(join(agentDir, "file-store", ".maintenance.json"))).toBe(false);

    const real = await runFileStoreMaintenance({ agentDir, policy, now: NOW });
    expect(existsSync(join(agentDir, "file-store", dead.hash))).toBe(false);
    expect(existsSync(skeleton)).toBe(false);
    // 保留 3 天 + 每会话最近 1 个：10 天前到 4 天前的都没了，只剩最新一个（2 天前的在期内）
    expect(liveGit.hasObject(liveTrees[5]!)).toBe(true);
    expect(liveGit.hasObject(liveTrees[4]!)).toBe(true);
    expect(liveGit.hasObject(liveTrees[0]!)).toBe(false);
    expect(real.projects).toHaveLength(1);
    expect(real.projects[0]!.projectHash).toBe(live.hash);
    // dead 项目的目录还在、会话还引用着快照，但 store 200 天没动 → 按"项目多久没动"整个删；
    // 报告里把这个数单独列出来，免得以为是无人引用的垃圾
    expect(real.removedStoresWithSessions).toBe(1);
    expect(dry.removedStoresWithSessions).toBe(1);
    expect(existsSync(join(agentDir, "file-store", ".maintenance.json"))).toBe(true);

    // 节流：间隔内再跑一次什么也不做；force 可以越过
    const again = await runFileStoreMaintenance({ agentDir, policy, now: NOW + HOUR });
    expect(again.throttled).toBe(true);
    const forced = await runFileStoreMaintenance({
      agentDir,
      policy,
      now: NOW + HOUR,
      force: true,
    });
    expect(forced.throttled).toBe(false);
  });

  it("scopes project pruning to projectHashes and protects the current project at the directory level", async () => {
    const agentDir = tempDir("agent");
    const current = makeProject();
    const other = makeProject();
    const currentGit = openStore(agentDir, current.hash);
    const currentTrees = seedSnapshots(currentGit, 4);
    writeSession(
      agentDir,
      current.dir,
      currentTrees.map((treeHash, index) => snapshotEntry((3 - index) * 2, index, treeHash)),
    );
    const otherGit = openStore(agentDir, other.hash);
    seedSnapshots(otherGit, 4);
    writeSession(
      agentDir,
      other.dir,
      currentTrees.map((treeHash, index) => snapshotEntry((3 - index) * 2, index, treeHash)),
    );
    // 两个项目的对象都拨到 200 天前：按 orphanStoreDays 都该整个删掉
    backdateStore(join(agentDir, "file-store", current.hash), 200);
    backdateStore(join(agentDir, "file-store", other.hash), 200);
    const policy: Partial<RetentionPolicy> = {
      retentionDays: 3,
      keepLastPerSession: 1,
      minKeepDays: 0,
      compress: false,
    };

    const report = await runFileStoreMaintenance({
      agentDir,
      policy,
      now: NOW,
      projectHashes: new Set([current.hash]),
      protect: new Set([current.hash]),
    });

    expect(report.stores.removed.map((s) => s.projectHash)).toEqual([other.hash]);
    expect(existsSync(join(agentDir, "file-store", other.hash))).toBe(false);
    expect(report.projects.map((p) => p.projectHash)).toEqual([current.hash]);
    expect(currentGit.hasObject(currentTrees[3]!)).toBe(true);
    expect(currentGit.hasObject(currentTrees[0]!)).toBe(false);
  });

  it("drops a store outright once its project directory is gone and it is older than retentionDays", async () => {
    const agentDir = tempDir("agent");
    const project = makeProject();
    const git = openStore(agentDir, project.hash);
    const trees = seedSnapshots(git, 4);
    writeSession(
      agentDir,
      project.dir,
      trees.map((treeHash, index) => snapshotEntry((3 - index) * 2, index, treeHash)),
    );
    // 项目目录被删了（测试用临时目录、删掉的 worktree）；store 40 天没动
    rmSync(project.dir, { recursive: true, force: true });
    backdateStore(join(agentDir, "file-store", project.hash), 40);
    const policy: Partial<RetentionPolicy> = {
      retentionDays: 3,
      keepLastPerSession: 1,
      minKeepDays: 0,
      compress: false,
    };

    const report = await runFileStoreMaintenance({ agentDir, policy, now: NOW });

    expect(report.stores.removed.map((s) => [s.projectHash, s.reason])).toEqual([
      [project.hash, "project-gone"],
    ]);
    expect(report.projects).toEqual([]);
    expect(existsSync(join(agentDir, "file-store", project.hash))).toBe(false);

    // 目录还在（哪怕几天没动）就不走这条：只会按快照策略清
    const agentDir2 = tempDir("agent");
    const project2 = makeProject();
    const git2 = openStore(agentDir2, project2.hash);
    const trees2 = seedSnapshots(git2, 4);
    writeSession(
      agentDir2,
      project2.dir,
      trees2.map((treeHash, index) => snapshotEntry((3 - index) * 2, index, treeHash)),
    );
    backdateStore(join(agentDir2, "file-store", project2.hash), 40);
    const kept = await runFileStoreMaintenance({ agentDir: agentDir2, policy, now: NOW });
    expect(kept.stores.removed).toEqual([]);
    expect(existsSync(join(agentDir2, "file-store", project2.hash))).toBe(true);
    expect(git2.hasObject(trees2[3]!)).toBe(true);
  });

  it("writes the session scan cache only when it actually ran, and reuses it next time", async () => {
    const agentDir = tempDir("agent");
    const project = makeProject();
    const git = openStore(agentDir, project.hash);
    const trees = seedSnapshots(git, 3);
    writeSession(
      agentDir,
      project.dir,
      trees.map((treeHash, index) => snapshotEntry((2 - index) * 2, index, treeHash)),
    );
    const cacheFile = join(agentDir, "file-store", SCAN_CACHE_FILE);
    const policy: Partial<RetentionPolicy> = {
      retentionDays: 3,
      keepLastPerSession: 1,
      minKeepDays: 0,
      compress: false,
    };

    await runFileStoreMaintenance({ agentDir, policy, dryRun: true, now: NOW });
    expect(existsSync(cacheFile)).toBe(false);

    await runFileStoreMaintenance({ agentDir, policy, now: NOW });
    expect(existsSync(cacheFile)).toBe(true);
    const cache = sessionScanCacheFromJson(readFileSync(cacheFile, "utf-8"));
    // 缓存里只有路径 / 大小 / 修改时间和快照哈希，没有任何消息内容
    expect(cache.size).toBe(1);
    const text = readFileSync(cacheFile, "utf-8");
    expect(text).toContain(trees[0]!); // 快照哈希在
    expect(text).not.toContain("unique content");

    // 会话文件没变：第二次扫描直接吃缓存，结果一样
    const reused = new Map(cache);
    const byProject = await collectSnapshotsByProject(
      join(agentDir, "sessions"),
      new Set([project.hash]),
      reused,
    );
    expect(byProject.get(project.hash)![0]!.snapshots.map((s) => s.snapshotTreeHash)).toEqual(
      trees,
    );
    expect(reused.size).toBe(1);
  });
});

describe("collectSnapshotsByProject scan cache", () => {
  const entryLine = (treeHash: string, turnIndex: number) =>
    `${JSON.stringify({
      type: "custom",
      id: randomUUID(),
      parentId: randomUUID(),
      timestamp: new Date(NOW).toISOString(),
      customType: "step-snapshot",
      data: { baselineTreeHash: null, snapshotTreeHash: treeHash, diff: null, turnIndex },
    })}\n`;

  it("returns the same sessions from the cache and re-reads a file that changed", async () => {
    const agentDir = tempDir("agent");
    const a = makeProject();
    const b = makeProject();
    const fileA = writeSession(agentDir, a.dir, [snapshotEntry(1, 0, "aaaa0000", null)]);
    writeSession(agentDir, b.dir, [snapshotEntry(1, 0, "bbbb0000", null)]);
    const root = join(agentDir, "sessions");

    const fresh = await collectSnapshotsByProject(root);
    const cache = sessionScanCacheFromJson(sessionScanCacheToJson(new Map()));
    const cached = await collectSnapshotsByProject(root, undefined, cache);

    expect([...cached.keys()].sort()).toEqual([...fresh.keys()].sort());
    expect(cached.get(a.hash)![0]!.snapshots).toEqual(fresh.get(a.hash)![0]!.snapshots);
    expect(cached.get(a.hash)![0]!.pinnedTreeHashes).toBeInstanceOf(Set);
    expect(cache.size).toBe(2);

    // 追加一轮快照：文件大小变了，必须重读
    appendFileSync(fileA, entryLine("aaaa0001", 1));
    const afterAppend = await collectSnapshotsByProject(root, undefined, cache);
    expect(afterAppend.get(a.hash)![0]!.snapshots.map((s) => s.snapshotTreeHash)).toEqual([
      "aaaa0000",
      "aaaa0001",
    ]);
  });

  it("re-reads a session that was skipped as out of scope once the scope changes", async () => {
    const agentDir = tempDir("agent");
    const a = makeProject();
    const b = makeProject();
    writeSession(agentDir, a.dir, [snapshotEntry(1, 0, "aaaa0000", null)]);
    writeSession(agentDir, b.dir, [snapshotEntry(1, 0, "bbbb0000", null)]);
    const root = join(agentDir, "sessions");
    const cache = new Map();

    const onlyA = await collectSnapshotsByProject(root, new Set([a.hash]), cache);
    expect([...onlyA.keys()]).toEqual([a.hash]);

    const onlyB = await collectSnapshotsByProject(root, new Set([b.hash]), cache);
    expect([...onlyB.keys()]).toEqual([b.hash]);
    expect(onlyB.get(b.hash)![0]!.snapshots[0]!.snapshotTreeHash).toBe("bbbb0000");
  });

  it("forgets files that no longer exist and does not trust a cache entry for a different file state", async () => {
    const agentDir = tempDir("agent");
    const a = makeProject();
    const file = writeSession(agentDir, a.dir, [snapshotEntry(1, 0, "aaaa0000", null)]);
    const junk = join(agentDir, "sessions", "--junk--", "x.jsonl");
    mkdirSync(join(agentDir, "sessions", "--junk--"), { recursive: true });
    writeFileSync(junk, "not a session\n");
    const root = join(agentDir, "sessions");
    const cache = new Map();

    await collectSnapshotsByProject(root, undefined, cache);
    expect(cache.size).toBe(2);

    rmSync(junk);
    await collectSnapshotsByProject(root, undefined, cache);
    expect([...cache.keys()]).toEqual([file]);

    // 缓存里的 mtime 和磁盘对不上（比如时钟回拨后文件被改过）：重读，并以磁盘为准
    cache.get(file)!.mtimeMs -= 5000;
    const result = await collectSnapshotsByProject(root, undefined, cache);
    expect(result.get(a.hash)![0]!.snapshots[0]!.snapshotTreeHash).toBe("aaaa0000");
    expect(cache.get(file)!.mtimeMs).toBe(statSync(file).mtimeMs);
  });
});
