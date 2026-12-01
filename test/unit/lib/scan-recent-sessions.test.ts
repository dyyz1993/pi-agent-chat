/**
 * 跨项目"最近"扫描（scanRecentSessions）：全局按 mtime 排序、置顶优先、只解析前 limit 个、
 * 项目目录没了的不列、空文件跳过。sessions root 用 mock 指到临时目录，不碰真实的 ~/.pi。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, utimes, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

const TEST_ROOT = join(tmpdir(), `pi-recent-sessions-${process.pid}`);
const SESSIONS_ROOT = join(TEST_ROOT, "sessions");
const PROJECT_A = join(TEST_ROOT, "project-a");
const PROJECT_B = join(TEST_ROOT, "project-b");
const GONE_PROJECT = join(TEST_ROOT, "gone-project");

vi.mock(import("../../../src/shared/lib/project-config"), () => ({
  listRecentProjects: vi.fn().mockResolvedValue([]),
  listPinnedSessionIds: vi.fn().mockResolvedValue(["pinned-old"]),
}));

vi.mock(import("../../../src/shared/lib/pi-agent-paths"), () => ({
  getSessionsRoot: () => SESSIONS_ROOT,
  getProjectSessionDir: (projectPath: string) =>
    join(SESSIONS_ROOT, projectPath.replace(/\//g, "-")),
}));

const { scanRecentSessions, RECENT_SESSIONS_MAX_LIMIT } =
  await import("../../../src/shared/lib/session-scanner");

function jsonl(id: string, cwd: string): string {
  return (
    JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd }) +
    "\n" +
    JSON.stringify({
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "hello " + id }] },
    }) +
    "\n"
  );
}

async function createSession(dir: string, id: string, cwd: string, ageMinutes: number) {
  await mkdir(join(SESSIONS_ROOT, dir), { recursive: true });
  const file = join(SESSIONS_ROOT, dir, `${id}.jsonl`);
  await writeFile(file, jsonl(id, cwd), "utf-8");
  const mtime = new Date(Date.now() - ageMinutes * 60_000);
  await utimes(file, mtime, mtime);
  return file;
}

describe("scanRecentSessions", () => {
  beforeEach(async () => {
    await mkdir(SESSIONS_ROOT, { recursive: true });
    await mkdir(PROJECT_A, { recursive: true });
    await mkdir(PROJECT_B, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
  });

  it("returns nothing for an empty / missing sessions root", async () => {
    expect(await scanRecentSessions()).toEqual({ sessions: [], truncated: false });
    await rm(SESSIONS_ROOT, { recursive: true, force: true });
    expect(await scanRecentSessions()).toEqual({ sessions: [], truncated: false });
  });

  it("merges projects, sorts by recency with pinned first, skips empty files and vanished projects", async () => {
    await createSession("dir-a", "a-new", PROJECT_A, 1);
    await createSession("dir-a", "a-old", PROJECT_A, 600);
    await createSession("dir-b", "b-new", PROJECT_B, 5);
    await createSession("dir-b", "pinned-old", PROJECT_B, 5_000);
    await createSession("dir-b", "gone", GONE_PROJECT, 2);
    await mkdir(join(SESSIONS_ROOT, "dir-b"), { recursive: true });
    await writeFile(join(SESSIONS_ROOT, "dir-b", "empty.jsonl"), "", "utf-8");

    const scan = await scanRecentSessions();
    expect(scan.sessions.map((s) => s.sessionId)).toEqual([
      "pinned-old",
      "a-new",
      "b-new",
      "a-old",
    ]);
    expect(scan.truncated).toBe(false);
    const pinned = scan.sessions[0];
    expect(pinned.pinned).toBe(true);
    expect(pinned.projectPath).toBe(PROJECT_B);
    expect(pinned.messageCount).toBe(1);
    expect(pinned.firstMessage).toContain("hello pinned-old");
    // 新会话排第二（按 mtime），置顶的不按时间
    expect(scan.sessions[1].sessionId).toBe("a-new");
  });

  it("only parses the first `limit` candidates and reports truncation (pinned ones always come along)", async () => {
    for (let index = 0; index < 8; index += 1) {
      await createSession("dir-a", `s${index}`, PROJECT_A, index + 1);
    }
    await createSession("dir-a", "pinned-old", PROJECT_A, 100_000);

    const scan = await scanRecentSessions(3);
    // 置顶 + 最近 2 个（limit 不含置顶的名额时至少带上置顶）
    expect(scan.sessions.map((s) => s.sessionId)).toEqual(["pinned-old", "s0", "s1"]);
    expect(scan.truncated).toBe(true);

    const all = await scanRecentSessions(50);
    expect(all.sessions).toHaveLength(9);
    expect(all.truncated).toBe(false);
  });

  it("clamps the limit into [1, MAX]", async () => {
    await createSession("dir-a", "only", PROJECT_A, 1);
    const negative = await scanRecentSessions(-5);
    expect(negative.sessions.map((s) => s.sessionId)).toEqual(["only"]);
    const huge = await scanRecentSessions(RECENT_SESSIONS_MAX_LIMIT * 10);
    expect(huge.sessions).toHaveLength(1);
  });
});
