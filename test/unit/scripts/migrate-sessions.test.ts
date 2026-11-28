/**
 * @vitest-environment node
 *
 * scripts/migrate-sessions.mjs 的单元测试。
 *
 * 覆盖：dry-run 零写入、首行非头（有头/无头）、尾部 leaf_pointer（目标=末条/更早分支）、
 * 尾部/中间 delegate_info、v1、重复 id、cwd 不存在、截断行、正常/空/空白文件、
 * 幂等、备份字节数+sha、原子性（校验失败与 tmp 打开失败时原文件不变）、
 * --backup-dir 不可用时拒绝写入、--only glob、--json 报告不含消息内容、
 * 100MB 级文件流式处理 + 写入中途 SIGKILL 后原文件不变。
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
  closeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(path.dirname(__dirname)), "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-sessions.mjs");

// ---------------------------------------------------------------------------
// fixture 构造（内容固定，便于逐字节断言）
// ---------------------------------------------------------------------------
const SECRET = "TOPSECRET-migration-test-payload";
const T0 = "2026-01-01T00:00:00.000Z";

const H = (id: string, cwd = "/tmp/zc-mig-proj", version = 3): string =>
  JSON.stringify({ type: "session", version, id, timestamp: T0, cwd });
const M = (id: string, parentId: string | null, role: "user" | "assistant", text: string): string =>
  JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: T0,
    message: { role, content: [{ type: "text", text }] },
  });
const LP = (id: string, leafId: string): string =>
  JSON.stringify({ type: "leaf_pointer", id, parentId: null, timestamp: T0, leafId });
const DI = (ts = T0): string =>
  JSON.stringify({
    type: "delegate_info",
    id: "delegate_info",
    parentId: null,
    timestamp: ts,
    delegateType: "coordinator",
    agent: "developer",
    createdAt: 1,
  });

const tmpRoots: string[] = [];

function mkDir(label: string): string {
  const dir = path.join(
    tmpdir(),
    `zc-migrate-test-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tmpRoots.push(dir);
  return dir;
}

function writeSession(dir: string, name: string, lines: string[], trailingNewline = true): string {
  const p = path.join(dir, name);
  writeFileSync(p, lines.join("\n") + (trailingNewline && lines.length ? "\n" : ""), {
    mode: 0o600,
  });
  return p;
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function readLines(file: string): string[] {
  return readFileSync(file, "utf8").trimEnd().split("\n");
}

function readJson(file: string): ReportLike {
  return JSON.parse(readFileSync(file, "utf8")) as ReportLike;
}

interface ReportLike {
  mode?: string;
  totalFiles?: number;
  wouldFix?: number;
  fixed?: number;
  files?: Array<{ rel: string; written?: boolean; issues: Array<{ code: string }> }>;
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runTool(args: string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync("node", [SCRIPT, ...args], {
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: err.code ?? 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "",
    };
  }
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop() as string;
    for (const name of readdirSync(cur)) {
      const p = path.join(cur, name);
      const st = statSync(p);
      if (st.isDirectory()) stack.push(p);
      else out.push(p);
    }
  }
  return out.sort();
}

// in-process import（脚本头部有 CLI 守卫，import 不会自动跑 main）
interface RawLineRef {
  rawLineNo: number;
  parseableIdx: number;
  type: string;
}

interface MigrateState {
  bytes: number;
  sha256: string;
  messageCount: number;
  entryCount: number;
  parseableCount: number;
  rawLineCount: number;
  unparsableCount: number;
}

interface MigrateCtx {
  abs: string;
  rel: string;
  bucketName: string | null;
  sessionIdStem: string;
}

interface MigratePlan {
  issues: Array<{ code: string; detail: string }>;
  actions: Array<{ code: string; count?: number; detail?: string }>;
  needsWrite: boolean;
  branchPositionChanged: boolean;
  moveHeader: (RawLineRef & { id: string | null; raw: string }) | null;
  synthesizedHeader: Record<string, unknown> | null;
  tailRemovals: RawLineRef[];
}

interface MigrateModule {
  analyzeFile: (file: string) => Promise<MigrateState>;
  planFile: (state: MigrateState, ctx: MigrateCtx) => MigratePlan;
  migrateFile: (
    abs: string,
    state: MigrateState,
    plan: MigratePlan,
    backupDir: string,
    ctx: MigrateCtx,
    counter: number,
  ) => Promise<{
    backupPath: string;
    sidecarPath: { path: string } | null;
    verify: { ok: boolean };
  }>;
}

let mod: MigrateModule;

beforeAll(async () => {
  const modUrl = pathToFileURL(SCRIPT).href;
  mod = (await import(/* @vite-ignore */ modUrl)) as unknown as MigrateModule;
});

afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

// ---------------------------------------------------------------------------
// 基础场景
// ---------------------------------------------------------------------------
describe("migrate-sessions: dry-run", () => {
  it("dry-run 只读零写入，报告问题与计划动作，报告不含消息内容", async () => {
    const root = mkDir("dryrun");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    writeSession(bucket, "bad.jsonl", [
      DI(),
      H("s1"),
      M("m1", null, "user", SECRET),
      M("m2", "m1", "assistant", "reply-word"),
      LP("lp1", "m1"),
    ]);
    writeSession(bucket, "good.jsonl", [H("s2"), M("m3", null, "user", "hello-word")]);

    const before = listFilesRecursive(sessions);
    const beforeSha = before.map((f) => [f, sha256File(f)] as const);

    const jsonPath = path.join(root, "report.json");
    const res = await runTool(["--sessions", sessions, "--json", jsonPath]);
    expect(res.code).toBe(0);

    // 零写入：目录内文件集合与字节都不变（--json 报告写在 sessions 之外）
    expect(listFilesRecursive(sessions)).toEqual(before);
    for (const [f, sha] of beforeSha) expect(sha256File(f)).toBe(sha);

    const report = readJson(jsonPath);
    expect(report.mode).toBe("dry-run");
    expect(report.totalFiles).toBe(2);
    expect(report.wouldFix).toBe(1);
    expect(report.fixed).toBe(0);
    const bad = report.files.find((f: { rel: string }) => f.rel.endsWith("bad.jsonl"));
    expect(bad.written).toBe(false);
    const codes = bad.issues.map((i: { code: string }) => i.code);
    expect(codes).toContain("first-line-not-header");
    expect(codes).toContain("trailing-leaf-pointer");
    expect(codes).toContain("middle-delegate-info");
    expect(codes).toContain("branch-position-changes");
    // 隐私：报告与 stdout 不出现消息内容
    expect(JSON.stringify(report)).not.toContain(SECRET);
    expect(res.stdout).not.toContain(SECRET);
    expect(res.stdout).not.toContain("reply-word");
  });

  it("--only glob 只处理匹配的文件", async () => {
    const root = mkDir("glob");
    const sessions = path.join(root, "sessions");
    mkdirSync(path.join(sessions, "--a--"), { recursive: true });
    mkdirSync(path.join(sessions, "--b--"), { recursive: true });
    writeSession(path.join(sessions, "--a--"), "a.jsonl", [
      DI(),
      H("a1"),
      M("m1", null, "user", "x"),
    ]);
    writeSession(path.join(sessions, "--b--"), "b.jsonl", [
      DI(),
      H("b1"),
      M("m2", null, "user", "y"),
    ]);

    const jsonPath = path.join(root, "report.json");
    const res = await runTool([
      "--sessions",
      sessions,
      "--only",
      "--a--/*.jsonl",
      "--json",
      jsonPath,
    ]);
    expect(res.code).toBe(0);
    const report = readJson(jsonPath);
    expect(report.totalFiles).toBe(1);
    expect(report.files[0].rel).toBe("--a--/a.jsonl");
  });
});

describe("migrate-sessions: --write 最小修复", () => {
  it("首行非头且有头：头挪到第一行，消息逐字节不变，备份字节数+sha 一致", async () => {
    const root = mkDir("nofirst");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const headerLine = H("s1");
    const m1 = M("m1", null, "user", SECRET);
    const m2 = M("m2", "m1", "assistant", "ok");
    const originalLines = [DI(), headerLine, m1, m2];
    writeSession(bucket, "bad.jsonl", originalLines);
    const originalBytes = Buffer.byteLength(originalLines.join("\n") + "\n");

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);

    const lines = readLines(path.join(bucket, "bad.jsonl"));
    expect(lines[0]).toBe(headerLine); // 头在第一行，逐字节等于原文
    expect(lines).toContain(DI()); // 中间的 delegate_info 原样保留（report-only）
    expect(lines[lines.length - 1]).toBe(m2); // 最后一条真实条目成为叶子
    // 消息条目逐字节不变 + 条目数守恒（4 条目全保留 + 中间 di 不动）
    expect(lines).toEqual([headerLine, DI(), m1, m2]);

    // 备份：存在、字节数一致、sha 一致
    const backup = path.join(backupDir, "--tmp-proj--", "bad.jsonl");
    expect(existsSync(backup)).toBe(true);
    expect(statSync(backup).size).toBe(originalBytes);
    expect(sha256File(backup)).toBe(
      createHash("sha256")
        .update(originalLines.join("\n") + "\n")
        .digest("hex"),
    );

    // 无移除项 → 不应有侧车文件；无残留 tmp
    expect(existsSync(path.join(bucket, "s1.migration.json"))).toBe(false);
    for (const f of readdirSync(bucket)) expect(f.includes(".migrate-tmp-")).toBe(false);
  });

  it("无头：合成最小 v3 头（id=stem，cwd 取自兄弟文件头），原内容进备份", async () => {
    const root = mkDir("noheader");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const orphan = M("m1", null, "user", "orphan-msg");
    writeSession(bucket, "orphan.jsonl", [orphan]);
    writeSession(bucket, "sib.jsonl", [
      H("sib", "/tmp/zc-mig-proj-sib"),
      M("m0", null, "user", "sib"),
    ]);

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);

    const lines = readLines(path.join(bucket, "orphan.jsonl"));
    expect(lines.length).toBe(2);
    const header = JSON.parse(lines[0]) as {
      type: string;
      version: number;
      id: string;
      cwd?: string;
    };
    expect(header.type).toBe("session");
    expect(header.version).toBe(3);
    expect(header.id).toBe("orphan");
    expect(header.cwd).toBe("/tmp/zc-mig-proj-sib"); // 从兄弟文件头推定
    expect(lines[1]).toBe(orphan); // 原首行逐字节保留

    // 原文件在备份里（逐字节）
    expect(sha256File(path.join(backupDir, "--tmp-proj--", "orphan.jsonl"))).toBe(
      createHash("sha256")
        .update(orphan + "\n")
        .digest("hex"),
    );
  });

  it("尾部 leaf_pointer（目标=最后一条消息）：移除后该消息成为叶子，侧车记录 leafId，分支位置不变", async () => {
    const root = mkDir("lptail");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    writeSession(bucket, "sess-lp.jsonl", [
      H("sess-lp"),
      M("m1", null, "user", "q"),
      M("m2", "m1", "assistant", "a"),
      LP("lp1", "m2"),
    ]);

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);

    const lines = readLines(path.join(bucket, "sess-lp.jsonl"));
    expect(lines.length).toBe(3); // 头 + 2 消息，leaf_pointer 已移除
    expect(JSON.parse(lines[2]).id).toBe("m2");

    const sidecar = JSON.parse(readFileSync(path.join(bucket, "sess-lp.migration.json"), "utf8"));
    expect(sidecar.removedLeafPointers).toHaveLength(1);
    expect(sidecar.removedLeafPointers[0].leafId).toBe("m2");
    expect(sidecar.branchPositionChanged).toBe(false);
    // 侧车里保留被移除条目的原文（数据不丢）
    expect(sidecar.removedLeafPointers[0].rawLine).toBe(LP("lp1", "m2"));
  });

  it("尾部 leaf_pointer（目标=更早分支）：报告分支位置会变，侧车记录原位置", async () => {
    const root = mkDir("lpbranch");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    writeSession(bucket, "branch.jsonl", [
      H("branch"),
      M("m1", null, "user", "q1"),
      M("m2", "m1", "assistant", "a1"),
      M("m3", "m1", "user", "q2"), // m3 是文件最后一条，但用户停在 m2
      LP("lp1", "m2"),
    ]);

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("branch-position-changes");

    const sidecar = JSON.parse(readFileSync(path.join(bucket, "branch.migration.json"), "utf8"));
    expect(sidecar.removedLeafPointers[0].leafId).toBe("m2");
    expect(sidecar.branchPositionChanged).toBe(true);

    const lines = readLines(path.join(bucket, "branch.jsonl"));
    expect(lines.length).toBe(4);
    expect(JSON.parse(lines[3]).id).toBe("m3");
  });

  it("尾部 delegate_info：移到侧车文件（原文保留），会话文件末尾恢复为真实条目", async () => {
    const root = mkDir("ditail");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const diTail = DI("2026-06-01T00:00:00.000Z");
    writeSession(bucket, "coord.jsonl", [
      H("coord"),
      M("m1", null, "user", "q"),
      M("m2", "m1", "assistant", "a"),
      diTail,
    ]);

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);

    const lines = readLines(path.join(bucket, "coord.jsonl"));
    expect(lines.length).toBe(3);
    expect(lines.some((l) => l.includes("delegate_info"))).toBe(false);

    const sidecar = JSON.parse(readFileSync(path.join(bucket, "coord.migration.json"), "utf8"));
    expect(sidecar.movedDelegateInfo).toHaveLength(1);
    expect(sidecar.movedDelegateInfo[0].rawLine).toBe(diTail); // 原文逐字节
    expect(sidecar.removedLeafPointers).toHaveLength(0);
  });

  it("混合尾部（leaf_pointer + delegate_info 交错）：全部移除，真实条目成为叶子", async () => {
    const root = mkDir("mixedtail");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    writeSession(bucket, "mix.jsonl", [
      H("mix"),
      M("m1", null, "user", "q"),
      LP("lp1", "m1"),
      DI(),
      LP("lp2", "m1"),
    ]);

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);

    const lines = readLines(path.join(bucket, "mix.jsonl"));
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[1]).id).toBe("m1");
    const sidecar = JSON.parse(readFileSync(path.join(bucket, "mix.migration.json"), "utf8"));
    expect(sidecar.removedLeafPointers).toHaveLength(2);
    expect(sidecar.movedDelegateInfo).toHaveLength(1);
  });

  it("全空白行文件：合成头让它能打开，原空白行保留", async () => {
    const root = mkDir("blank");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    writeSession(bucket, "blank.jsonl", ["", "   ", ""]);

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);

    // 末尾是空白行，不能用 trimEnd 读；直接断言原始字节
    const raw = readFileSync(path.join(bucket, "blank.jsonl"), "utf8");
    const headerEnd = raw.indexOf("\n");
    expect(JSON.parse(raw.slice(0, headerEnd)).type).toBe("session"); // 头在第一行
    expect(raw.slice(headerEnd + 1)).toBe("\n   \n\n"); // 原空白行逐字节保留
  });

  it("无结尾换行的文件：迁移后补换行，保留行逐字节不变", async () => {
    const root = mkDir("nonl");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const m1 = M("m1", null, "user", "q");
    writeSession(bucket, "nonl.jsonl", [H("nonl"), m1, LP("lp1", "m1")], false);

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);

    const buf = readFileSync(path.join(bucket, "nonl.jsonl"));
    expect(buf[buf.length - 1]).toBe(0x0a);
    expect(readLines(path.join(bucket, "nonl.jsonl"))).toEqual([H("nonl"), m1]);
  });
});

describe("migrate-sessions: 只报告不改", () => {
  it("v1 格式不改（上游自己迁移），报告里说明", async () => {
    const root = mkDir("v1");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const v1 = JSON.stringify({
      type: "session",
      version: 1,
      id: "v1s",
      timestamp: T0,
      cwd: "/tmp/zc-mig-proj",
    });
    const rawMsg = JSON.stringify({
      type: "message",
      timestamp: T0,
      message: { role: "user", content: "old" },
    });
    const file = writeSession(bucket, "v1.jsonl", [v1, rawMsg]);

    const backupDir = path.join(root, "backup");
    const before = sha256File(file);
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);
    expect(sha256File(file)).toBe(before); // 未改写
    expect(res.stdout).toContain("v1-format");
    // 没写 → 备份目录里没有这个文件
    expect(existsSync(path.join(backupDir, "--tmp-proj--"))).toBe(false);
  });

  it("重复 id 不改，报告计数与样例", async () => {
    const root = mkDir("dupid");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const file = writeSession(bucket, "dup.jsonl", [
      H("dup"),
      M("m1", null, "user", "q"),
      M("m1", "m1", "assistant", "dup-id"), // 重复 id
    ]);

    const backupDir = path.join(root, "backup");
    const before = sha256File(file);
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);
    expect(sha256File(file)).toBe(before);
    expect(res.stdout).toContain("duplicate-entry-ids");
  });

  it("存储的 cwd 已不存在：报告且不改", async () => {
    const root = mkDir("cwd");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const missingDir = path.join(root, "gone-project");
    const file = writeSession(bucket, "gone.jsonl", [
      H("gone", missingDir),
      M("m1", null, "user", "q"),
    ]);
    expect(existsSync(missingDir)).toBe(false);

    const backupDir = path.join(root, "backup");
    const before = sha256File(file);
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);
    expect(sha256File(file)).toBe(before);
    expect(res.stdout).toContain("cwd-missing");
  });

  it("截断的最后一行：报告 unparsable-lines，不改文件", async () => {
    const root = mkDir("trunc");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const truncated = '{"type":"message","id":"mx","parentId":"m1","mess'; // 截断
    const file = writeSession(bucket, "trunc.jsonl", [
      H("trunc"),
      M("m1", null, "user", "q"),
      truncated,
    ]);

    const backupDir = path.join(root, "backup");
    const before = sha256File(file);
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);
    expect(sha256File(file)).toBe(before);
    expect(res.stdout).toContain("unparsable-lines");
  });

  it("正常文件 clean；0 字节文件 report-only 不改", async () => {
    const root = mkDir("clean");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const goodFile = writeSession(bucket, "good.jsonl", [H("good"), M("m1", null, "user", "q")]);
    const emptyFile = path.join(bucket, "empty.jsonl");
    writeFileSync(emptyFile, "");

    const backupDir = path.join(root, "backup");
    const beforeGood = sha256File(goodFile);
    const res = await runTool([
      "--sessions",
      sessions,
      "--write",
      "--backup-dir",
      backupDir,
      "--verbose",
    ]);
    expect(res.code).toBe(0);
    expect(sha256File(goodFile)).toBe(beforeGood);
    expect(statSync(emptyFile).size).toBe(0);
    expect(res.stdout).toContain("empty-file");
    expect(res.stdout).toContain("clean");
  });
});

describe("migrate-sessions: 安全规则", () => {
  it("幂等：对已迁移文件再跑 --write 不产生任何改动", async () => {
    const root = mkDir("idempotent");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    writeSession(bucket, "fix.jsonl", [
      DI(),
      H("fix"),
      M("m1", null, "user", "q"),
      LP("lp1", "m1"),
    ]);

    const backup1 = path.join(root, "backup1");
    await runTool(["--sessions", sessions, "--write", "--backup-dir", backup1]);
    const afterFirst = sha256File(path.join(bucket, "fix.jsonl"));

    const jsonPath = path.join(root, "second.json");
    const backup2 = path.join(root, "backup2");
    const res = await runTool([
      "--sessions",
      sessions,
      "--write",
      "--backup-dir",
      backup2,
      "--json",
      jsonPath,
    ]);
    expect(res.code).toBe(0);
    expect(sha256File(path.join(bucket, "fix.jsonl"))).toBe(afterFirst);

    const report = readJson(jsonPath);
    expect(report.wouldFix).toBe(0);
    expect(report.fixed).toBe(0);
    // 第二个备份目录里没有任何文件
    if (existsSync(backup2)) {
      expect(listFilesRecursive(backup2)).toHaveLength(0);
    }
  });

  it("备份目录无法创建时拒绝写入（原文件不变，退出码非 0）", async () => {
    const root = mkDir("nobackup");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const blocker = path.join(root, "blocker");
    writeFileSync(blocker, "i am a file"); // 把备份目录的父路径变成普通文件
    const impossibleBackup = path.join(blocker, "sub", "backup");
    const file = writeSession(bucket, "fix.jsonl", [
      DI(),
      H("fix2"),
      M("m1", null, "user", "q"),
      LP("lp1", "m1"),
    ]);

    const before = sha256File(file);
    const res = await runTool([
      "--sessions",
      sessions,
      "--write",
      "--backup-dir",
      impossibleBackup,
    ]);
    expect(res.code).not.toBe(0);
    expect(sha256File(file)).toBe(before); // 原文件未动
  });

  it("原子性：校验失败时原文件不变、无残留临时文件（备份已生成）", async () => {
    const root = mkDir("atomic");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const file = writeSession(bucket, "atomic.jsonl", [
      DI(),
      H("atomic"),
      M("m1", null, "user", "q"),
      LP("lp1", "m1"),
    ]);
    const before = sha256File(file);

    const ctx: MigrateCtx = {
      abs: file,
      rel: "--tmp-proj--/atomic.jsonl",
      bucketName: "--tmp-proj--",
      sessionIdStem: "atomic",
    };
    const state = await mod.analyzeFile(file);
    const plan = mod.planFile(state, ctx);
    expect(plan.needsWrite).toBe(true);

    // 篡改统计，使临时文件校验必然失败
    const tampered = { ...state, messageCount: state.messageCount + 100 };
    const backupDir = path.join(root, "backup");
    await expect(mod.migrateFile(file, tampered, plan, backupDir, ctx, 1)).rejects.toThrow(
      /verification failed/,
    );

    expect(sha256File(file)).toBe(before); // 原文件逐字节不变
    expect(existsSync(path.join(backupDir, "--tmp-proj--", "atomic.jsonl"))).toBe(true); // 备份已生成
    for (const f of readdirSync(bucket)) expect(f.includes(".migrate-tmp-")).toBe(false); // 临时文件已清理
  });

  it("原子性：临时文件已存在（wx 拒绝覆盖）时抛错且不动任何文件", async () => {
    const root = mkDir("tmpexists");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    const file = writeSession(bucket, "tmpx.jsonl", [
      DI(),
      H("tmpx"),
      M("m1", null, "user", "q"),
      LP("lp1", "m1"),
    ]);
    const before = sha256File(file);

    const ctx: MigrateCtx = {
      abs: file,
      rel: "--tmp-proj--/tmpx.jsonl",
      bucketName: "--tmp-proj--",
      sessionIdStem: "tmpx",
    };
    const state = await mod.analyzeFile(file);
    const plan = mod.planFile(state, ctx);
    const backupDir = path.join(root, "backup");
    mkdirSync(backupDir, { recursive: true });

    const tmpPath = path.join(bucket, `.tmpx.jsonl.migrate-tmp-${process.pid}-1`);
    writeFileSync(tmpPath, "pre-existing content — must not be clobbered");
    await expect(mod.migrateFile(file, state, plan, backupDir, ctx, 1)).rejects.toThrow();
    expect(sha256File(file)).toBe(before);
    expect(readFileSync(tmpPath, "utf8")).toBe("pre-existing content — must not be clobbered");
  });

  it("侧车文件已存在时不覆盖（保留原侧车内容）", async () => {
    const root = mkDir("sidecarexists");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    mkdirSync(bucket, { recursive: true });
    writeSession(bucket, "sc.jsonl", [H("sc"), M("m1", null, "user", "q"), LP("lp1", "m1")]);
    const sidecarPath = path.join(bucket, "sc.migration.json");
    writeFileSync(sidecarPath, '{"existing": true}\n');

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);
    expect(readFileSync(sidecarPath, "utf8")).toBe('{"existing": true}\n');
    // 会话文件本身仍被迁移
    const lines = readLines(path.join(bucket, "sc.jsonl"));
    expect(lines.length).toBe(2);
  });

  it("不跟随符号链接、跳过非 jsonl 与更深层文件", async () => {
    const root = mkDir("links");
    const sessions = path.join(root, "sessions");
    const bucket = path.join(sessions, "--tmp-proj--");
    const dataDir = path.join(bucket, "data", "sess-1", "ext");
    mkdirSync(dataDir, { recursive: true });

    const outside = path.join(root, "outside.jsonl");
    writeSession(root, "outside.jsonl", [DI(), H("outside"), M("m1", null, "user", "q")]);
    try {
      symlinkSync(outside, path.join(bucket, "link.jsonl"));
    } catch {
      // 平台不支持 symlink 时跳过该分支
    }
    writeSession(dataDir, "ext-data.jsonl", [H("ext"), M("m1", null, "user", "q")]); // 更深层：跳过
    writeFileSync(path.join(bucket, "notes.txt"), "not a session");

    const backupDir = path.join(root, "backup");
    const res = await runTool(["--sessions", sessions, "--write", "--backup-dir", backupDir]);
    expect(res.code).toBe(0);
    // 外部文件（经符号链接）与深层文件都没被改（仍是写入时的原始字节）
    expect(readFileSync(outside, "utf8")).toContain('"delegate_info"');
    expect(sha256File(path.join(dataDir, "ext-data.jsonl"))).toBe(
      createHash("sha256")
        .update([H("ext"), M("m1", null, "user", "q")].join("\n") + "\n")
        .digest("hex"),
    );
    expect(res.stdout).toContain("符号链接");
  });
});

describe("migrate-sessions: 流式处理", () => {
  const bigDir = mkDir("big");
  const bigSessions = path.join(bigDir, "sessions");
  const bigBucket = path.join(bigSessions, "--tmp-big--");
  const bigFile = path.join(bigBucket, "big.jsonl");
  let bigBeforeSha = "";

  beforeAll(async () => {
    mkdirSync(bigBucket, { recursive: true });
    // ~1.4M 行 × ~110B ≈ 150MB：证明逐行流式处理 100MB 级会话。
    // 实现上没有整文件缓冲：forEachLine 用 1MB 流块 + 跨块行拼接。
    const fd = openSync(bigFile, "w");
    writeSync(fd, H("big") + "\n");
    writeSync(fd, M("m0", null, "user", "start") + "\n");
    const line = M("mx", "m0", "assistant", "x".repeat(80)) + "\n";
    let buf = "";
    for (let i = 0; i < 1_400_000; i++) {
      buf += line;
      if (buf.length >= 32 * 1024 * 1024) {
        writeSync(fd, buf);
        buf = "";
      }
    }
    if (buf) writeSync(fd, buf);
    writeSync(fd, LP("lpbig", "m0") + "\n");
    closeSync(fd);
    bigBeforeSha = sha256File(bigFile);
  });

  it("100MB 级文件 dry-run 正确分类（逐行流式）", async () => {
    const jsonPath = path.join(bigDir, "big-report.json");
    const res = await runTool([
      "--sessions",
      bigSessions,
      "--only",
      "--tmp-big--/big.jsonl",
      "--json",
      jsonPath,
    ]);
    expect(res.code).toBe(0);
    const report = readJson(jsonPath);
    const entry = report.files.find((f: { rel: string }) => f.rel.endsWith("big.jsonl"));
    expect(entry.bytes).toBeGreaterThan(100 * 1024 * 1024);
    expect(entry.issues.map((i: { code: string }) => i.code)).toContain("trailing-leaf-pointer");
    expect(sha256File(bigFile)).toBe(bigBeforeSha);
  }, 300000);

  it("写入中途 SIGKILL：原文件保持逐字节不变（rename 只在校验后发生）", async () => {
    const { spawn } = await import("node:child_process");
    const backupDir = path.join(bigDir, "backup");
    const child = spawn(
      "node",
      [SCRIPT, "--sessions", bigSessions, "--write", "--backup-dir", backupDir],
      {
        stdio: "ignore",
      },
    );
    // 轮询等临时文件出现（说明已进入写入阶段），然后立刻 SIGKILL
    const tmpPattern = ".big.jsonl.migrate-tmp-";
    const deadline = Date.now() + 120000;
    let sawTmp = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        if (readdirSync(bigBucket).some((f) => f.includes(tmpPattern))) {
          sawTmp = true;
          child.kill("SIGKILL");
          break;
        }
      } catch {
        /* ignore */
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((resolve) => child.on("exit", resolve));
    if (!sawTmp) {
      // 未能在写入阶段命中（时序异常）：失败以暴露假设，不静默通过
      expect.unreachable("未能观察到写入阶段临时文件，无法注入崩溃");
    }
    expect(child.signalCode === "SIGKILL" || child.exitCode !== 0).toBe(true);
    expect(sha256File(bigFile)).toBe(bigBeforeSha); // 原文件逐字节不变
    // 清理残留 tmp
    for (const f of readdirSync(bigBucket)) {
      if (f.includes(tmpPattern)) rmSync(path.join(bigBucket, f));
    }
  }, 300000);
});
