/**
 * @vitest-environment node
 *
 * scripts/file-store-maintain.mjs 的集成测试（真的起 node 跑脚本）。
 *
 * 覆盖：默认 dry-run 零删除、--json 报告、--write 删掉久未使用的项目 store 并按策略
 * 清快照、--archive 在删除前把要删的东西归档（归档里确实有那些文件）、--no-compress。
 * 全部在临时目录里做；脚本默认指向 ~/.pi/agent，所以每个用例都显式传 --agent-dir。
 */
import { execFile } from "node:child_process";
import {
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
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import {
  computeProjectHash,
  InternalGit,
} from "../../../extensions/_compat/file-store/internal-git";
import { resolveProjectIdentity } from "../../../extensions/_compat/storage";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "file-store-maintain.mjs");
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-fs-maintain-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

function writeSession(agentDir: string, cwd: string, entries: Array<Record<string, unknown>>) {
  const bucket = path.join(
    agentDir,
    "sessions",
    `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`,
  );
  mkdirSync(bucket, { recursive: true });
  const id = `sess-${Math.random().toString(36).slice(2)}`;
  const lines = [JSON.stringify({ type: "session", version: 3, id, cwd })];
  for (const entry of entries) {
    lines.push(
      JSON.stringify({ type: "custom", id: `${id}-${lines.length}`, parentId: id, ...entry }),
    );
  }
  const file = path.join(bucket, `${id}.jsonl`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function backdate(dir: string, daysAgo: number) {
  const when = new Date(NOW - daysAgo * DAY);
  for (const sub of ["objects", "metadata"]) {
    const subDir = path.join(dir, sub);
    if (!existsSync(subDir)) continue;
    for (const prefix of readdirSync(subDir)) {
      const prefixDir = path.join(subDir, prefix);
      for (const name of readdirSync(prefixDir)) utimesSync(path.join(prefixDir, name), when, when);
      utimesSync(prefixDir, when, when);
    }
    utimesSync(subDir, when, when);
  }
  utimesSync(dir, when, when);
}

/** 一个"活的"项目：6 个快照、隔天一个到今天 */
function seedProject(agentDir: string) {
  const dir = tempDir("project");
  const hash = computeProjectHash(resolveProjectIdentity(dir));
  const git = new InternalGit(path.join(agentDir, "file-store", hash), { compress: false });
  const trees: string[] = [];
  const entries: Array<Record<string, unknown>> = [];
  for (let index = 0; index < 6; index += 1) {
    const { treeHash } = git.writeTree(
      new Map([[`turn-${index}.txt`, `content ${index} ${"c".repeat(2500)}`]]),
    );
    trees.push(treeHash);
    entries.push({
      timestamp: new Date(NOW - (5 - index) * DAY).toISOString(),
      customType: "step-snapshot",
      data: {
        baselineTreeHash: index > 0 ? trees[index - 1] : null,
        snapshotTreeHash: treeHash,
        diff: { added: [], modified: [], deleted: [] },
        turnIndex: index,
      },
    });
  }
  writeSession(agentDir, dir, entries);
  return { dir, hash, git, trees };
}

async function run(args: string[]) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function makeAgentDir() {
  const agentDir = tempDir("agent");
  mkdirSync(path.join(agentDir, "file-store"), { recursive: true });
  mkdirSync(path.join(agentDir, "sessions"), { recursive: true });
  const live = seedProject(agentDir);

  // 久未使用的项目：200 天没动
  const deadDir = path.join(agentDir, "file-store", "dddd0001");
  const deadGit = new InternalGit(deadDir, { compress: false });
  deadGit.writeTree(new Map([["old.txt", "old project content"]]));
  backdate(deadDir, 200);
  // 空壳
  const skeleton = path.join(agentDir, "file-store", "dddd0002");
  new InternalGit(skeleton, { compress: false });
  backdate(skeleton, 30);
  return { agentDir, live, deadDir, skeleton };
}

describe("scripts/file-store-maintain.mjs", () => {
  it("is a dry-run by default: reports the plan and deletes nothing", async () => {
    const { agentDir, live, deadDir, skeleton } = makeAgentDir();
    const json = path.join(agentDir, "plan.json");

    const { stdout } = await run([
      "--agent-dir",
      agentDir,
      "--retention-days",
      "3",
      "--keep-last",
      "1",
      "--min-keep-days",
      "0",
      "--json",
      json,
    ]);

    expect(stdout).toContain("预演（dry-run，默认）");
    expect(stdout).toContain("预演结束，什么都没删");
    expect(existsSync(deadDir)).toBe(true);
    expect(existsSync(skeleton)).toBe(true);
    expect(live.git.hasObject(live.trees[0]!)).toBe(true);
    const plan = JSON.parse(readFileSync(json, "utf-8")) as {
      dryRun: boolean;
      stores: { removed: Array<{ projectHash: string; reason: string }> };
      projects: Array<{ projectHash: string; snapshotsDropped: number }>;
    };
    expect(plan.dryRun).toBe(true);
    expect(plan.stores.removed.map((s) => [s.projectHash, s.reason]).sort()).toEqual([
      ["dddd0001", "orphan"],
      ["dddd0002", "empty"],
    ]);
    expect(plan.projects.map((p) => p.projectHash)).toEqual([live.hash]);
    // 保留 3 天 + 每会话最近 1 个：快照是 5/4/3/2/1/0 天前的，3 天内没有（边界不含），
    // 最近 1 个是今天那个；但它"最新快照"的身份让 2 天前那个成了基线…… 实际留下的是
    // 2 天前、1 天前、今天三个 + 2 天前那个的基线（3 天前的）。见下一个用例的断言
    expect(plan.projects[0]!.snapshotsDropped).toBe(3);
  });

  it("--write removes orphan stores, prunes snapshots and archives what it deleted", async () => {
    const { agentDir, live, deadDir, skeleton } = makeAgentDir();
    const archive = path.join(agentDir, "deleted.tar.gz");

    const { stdout } = await run([
      "--agent-dir",
      agentDir,
      "--retention-days",
      "3",
      "--keep-last",
      "1",
      "--min-keep-days",
      "0",
      "--no-compress",
      "--archive",
      archive,
      "--write",
    ]);

    expect(stdout).toContain("已归档到");
    expect(stdout).toContain("完成:");
    expect(existsSync(deadDir)).toBe(false);
    expect(existsSync(skeleton)).toBe(false);
    // 快照是 5/4/3/2/1/0 天前的：3 天内的三个（2 天前、1 天前、今天）留下，
    // 外加 2 天前那个的基线（3 天前的）；5 天前、4 天前的清掉
    expect(live.git.hasObject(live.trees[0]!)).toBe(false);
    expect(live.git.hasObject(live.trees[1]!)).toBe(false);
    expect(live.trees.slice(2).every((treeHash) => live.git.hasObject(treeHash))).toBe(true);
    expect(existsSync(path.join(agentDir, "file-store", ".maintenance.json"))).toBe(true);

    // 归档里确实有被删项目 store 的对象文件（在临时目录里解开看）
    const unpack = tempDir("unpack");
    await execFileAsync("tar", ["xzf", archive, "-C", unpack]);
    const archived = readdirSync(path.join(unpack, "dddd0001", "objects"));
    expect(archived.length).toBeGreaterThan(0);
    // 留下来的项目只归档它被清掉的那几个对象（两棵树 + 两个 blob），不是整个 store
    const countFiles = (dir: string): number => {
      if (!existsSync(dir)) return 0;
      return readdirSync(dir, { withFileTypes: true }).reduce(
        (sum, entry) => sum + (entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1),
        0,
      );
    };
    const liveObjectFiles = countFiles(path.join(unpack, live.hash, "objects"));
    expect(liveObjectFiles).toBe(4);
    expect(countFiles(path.join(agentDir, "file-store", live.hash, "objects"))).toBeGreaterThan(
      liveObjectFiles,
    );
    expect(statSync(archive).size).toBeGreaterThan(0);
  });

  it("compresses the remaining plain objects unless --no-compress is given", async () => {
    const a = makeAgentDir();
    await run([
      "--agent-dir",
      a.agentDir,
      "--retention-days",
      "3",
      "--keep-last",
      "1",
      "--min-keep-days",
      "0",
      "--write",
    ]);
    // 留下来的对象里，不小于 compressMinBytes（1024）的都压了：四份 2500 字符的文件内容
    const compressible = a.live.git.scanAllObjects().filter((object) => object.size >= 1024).length;
    expect(compressible).toBe(4);
    expect(a.live.git.getStoreStats().compressedObjects).toBe(compressible);
    expect(a.live.git.getStoreStats().compressedObjects).toBeLessThan(
      a.live.git.getStats().totalObjects,
    );

    const b = makeAgentDir();
    await run([
      "--agent-dir",
      b.agentDir,
      "--retention-days",
      "3",
      "--keep-last",
      "1",
      "--min-keep-days",
      "0",
      "--no-compress",
      "--write",
    ]);
    expect(b.live.git.getStoreStats().compressedObjects).toBe(0);
  });

  it("rejects unknown flags and a non-numeric policy value", async () => {
    await expect(run(["--agent-dir", "/tmp/x", "--bogus"])).rejects.toThrow(/未知参数/);
    await expect(run(["--agent-dir", "/tmp/x", "--keep-last", "abc"])).rejects.toThrow(
      /不是合法数字/,
    );
  });
});
