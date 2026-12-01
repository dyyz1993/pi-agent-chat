/**
 * 会话优先侧栏的纯逻辑：合并 / 筛选 / 分组 / 搜索（lib/session-list.ts）、
 * 未读迁移判定（stores/use-unread-store.ts 的 computeNewlyUnread）、cron 人话（lib/cron-describe.ts）、
 * 行上的小 helper（components/session-first/SessionRow.tsx）。
 */
import { describe, expect, it } from "vitest";

import type { SessionMeta, SessionStatus } from "../../../src/shared/modules/project";
import {
  filterSessions,
  groupSessionsByProject,
  isDelegateSession,
  isMainSession,
  isSubagentSession,
  mergeSessionLists,
  parentIdsOfMatchingSubtasks,
  rowStatusOf,
  sortSessionsForSidebar,
  startOfLocalDay,
  subagentChildrenOf,
  type FilterSessionsOptions,
} from "../../../src/mainview/lib/session-list";
import { computeNewlyUnread } from "../../../src/mainview/stores/use-unread-store";
import { describeCron } from "../../../src/mainview/lib/cron-describe";
import {
  isIsolatedWorktreePath,
  projectLabel,
  sessionRowTitle,
} from "../../../src/mainview/components/session-first/SessionRow";

function session(
  id: string,
  extra: Partial<SessionMeta> & { status?: SessionStatus } = {},
): SessionMeta {
  return {
    sessionId: id,
    name: "",
    sessionPath: `/tmp/${id}.jsonl`,
    projectPath: "/proj",
    parentSessionPath: null,
    delegateParentSessionId: null,
    delegateType: null,
    messageCount: 1,
    firstMessage: "",
    createdAt: 1,
    updatedAt: 1,
    status: "idle",
    ...extra,
  };
}

const labelFor = (p: string) => projectLabel(p, (date) => `默认 · ${date}`);
const now = new Date(2026, 11, 1, 15, 0).getTime();

function opts(overrides: Partial<FilterSessionsOptions> = {}): FilterSessionsOptions {
  return {
    segment: "recent",
    filter: "all",
    search: "",
    statuses: {},
    isUnread: () => false,
    now,
    ...overrides,
  };
}

describe("session kinds", () => {
  it("tells subagent / delegate / main sessions apart", () => {
    expect(isSubagentSession(session("sess_sub_1", { delegateParentSessionId: "p" }))).toBe(true);
    expect(isSubagentSession(session("sess_sub_1"))).toBe(false);
    expect(isDelegateSession(session("sess_coord_1", { delegateParentSessionId: "p" }))).toBe(true);
    expect(isDelegateSession(session("s", { delegateType: "coordinator" }))).toBe(true);
    expect(isDelegateSession(session("s", { delegateParentSessionId: "p" }))).toBe(true);
    expect(isMainSession(session("s"))).toBe(true);
    expect(isMainSession(session("sess_sub_1", { delegateParentSessionId: "p" }))).toBe(false);
  });
});

describe("mergeSessionLists", () => {
  it("dedupes by sessionId and prefers the first (fresher) list's entry", () => {
    const recent = [session("a", { updatedAt: 100, pinned: true })];
    const byProject = [session("a", { updatedAt: 1 }), session("b", { updatedAt: 5 })];
    const merged = mergeSessionLists(recent, byProject);
    expect(merged.map((s) => s.sessionId).sort()).toEqual(["a", "b"]);
    expect(merged.find((s) => s.sessionId === "a")).toMatchObject({ updatedAt: 100, pinned: true });
  });

  it("lets the local store's optimistic name / pinned win over a stale server entry", () => {
    // renameSession / togglePinSession 先改 store；服务端要到下一次扫描才跟上
    const recent = [
      session("a", { name: "old name", updatedAt: 100 }),
      session("b", { name: "B", pinned: true, updatedAt: 9 }),
    ];
    const byProject = [
      session("a", { name: "renamed", updatedAt: 1 }),
      session("b", { name: "B", pinned: false, updatedAt: 1 }),
    ];
    const merged = mergeSessionLists(recent, byProject);
    expect(merged.find((s) => s.sessionId === "a")).toMatchObject({
      name: "renamed",
      updatedAt: 100,
    });
    expect(merged.find((s) => s.sessionId === "b")).toMatchObject({ pinned: false });
    // 本地名字为空（刚建）或 pinned 未定义 → 用服务端的
    const merged2 = mergeSessionLists(
      [session("c", { name: "From server", pinned: true })],
      [session("c", { name: "" })],
    );
    expect(merged2[0]).toMatchObject({ name: "From server", pinned: true });
  });
});

describe("sortSessionsForSidebar", () => {
  it("pinned first, then most recent", () => {
    const sorted = sortSessionsForSidebar([
      session("old", { updatedAt: 1 }),
      session("pin-old", { updatedAt: 2, pinned: true }),
      session("new", { updatedAt: 9 }),
      session("pin-new", { updatedAt: 8, pinned: true }),
    ]);
    expect(sorted.map((s) => s.sessionId)).toEqual(["pin-new", "pin-old", "new", "old"]);
  });
});

describe("filterSessions", () => {
  const list = [
    session("a", { updatedAt: 10, pinned: true }),
    session("b", { updatedAt: 20 }),
    session("c", { updatedAt: 30 }),
    session("sess_sub_x", { updatedAt: 40, delegateParentSessionId: "c" }),
  ];

  it("hides subagent sessions from recent/groups and keeps everything else (pinned first)", () => {
    expect(filterSessions(list, opts()).map((s) => s.sessionId)).toEqual(["a", "c", "b"]);
    expect(filterSessions(list, opts({ segment: "groups" })).map((s) => s.sessionId)).toEqual([
      "a",
      "c",
      "b",
    ]);
  });

  it("filters: running / pending / pinned / unread / today use live statuses over snapshots", () => {
    const statuses: Record<string, SessionStatus> = { b: "streaming", c: "permission" };
    expect(
      filterSessions(list, opts({ segment: "filters", filter: "running", statuses })).map(
        (s) => s.sessionId,
      ),
    ).toEqual(["c", "b"]);
    expect(
      filterSessions(list, opts({ segment: "filters", filter: "pending", statuses })).map(
        (s) => s.sessionId,
      ),
    ).toEqual(["c"]);
    expect(
      filterSessions(list, opts({ segment: "filters", filter: "pinned" })).map((s) => s.sessionId),
    ).toEqual(["a"]);
    expect(
      filterSessions(
        list,
        opts({ segment: "filters", filter: "unread", isUnread: (id) => id === "b" }),
      ).map((s) => s.sessionId),
    ).toEqual(["b"]);
    const today = startOfLocalDay(now) + 1000;
    expect(
      filterSessions(
        [session("t", { updatedAt: today }), session("y", { updatedAt: today - 10_000 })],
        opts({ segment: "filters", filter: "today" }),
      ).map((s) => s.sessionId),
    ).toEqual(["t"]);
  });

  it("filters → 子任务 flattens subagent and delegate sessions", () => {
    const withDelegate = [
      ...list,
      session("sess_coord_1", { delegateParentSessionId: "c", updatedAt: 50 }),
    ];
    const ids = filterSessions(withDelegate, opts({ segment: "filters", filter: "subtasks" })).map(
      (s) => s.sessionId,
    );
    expect(ids).toEqual(["sess_coord_1", "sess_sub_x"]);
  });

  it("search matches title / first message / path and keeps a parent whose subtask matched", () => {
    const l = [
      session("p", { firstMessage: "fix the login bug" }),
      session("sess_sub_1", {
        delegateParentSessionId: "p",
        firstMessage: "explore the auth module",
      }),
      session("q", { projectPath: "/work/ui", firstMessage: "unrelated" }),
    ];
    expect(filterSessions(l, opts({ search: "LOGIN" })).map((s) => s.sessionId)).toEqual(["p"]);
    expect(filterSessions(l, opts({ search: "/work/ui" })).map((s) => s.sessionId)).toEqual(["q"]);
    // 子任务命中（auth）、父没命中 → 父留下
    expect(filterSessions(l, opts({ search: "auth module" })).map((s) => s.sessionId)).toEqual([
      "p",
    ]);
    expect([...parentIdsOfMatchingSubtasks(l, "auth module")]).toEqual(["p"]);
    expect(parentIdsOfMatchingSubtasks(l, "   ").size).toBe(0);
  });

  it("returns empty on no match", () => {
    expect(filterSessions(list, opts({ search: "zzz" }))).toEqual([]);
  });
});

describe("groupSessionsByProject", () => {
  it("groups by project path and orders groups by their newest session", () => {
    const groups = groupSessionsByProject(
      [
        session("a", { projectPath: "/p1", updatedAt: 10 }),
        session("b", { projectPath: "/p2", updatedAt: 30 }),
        session("c", { projectPath: "/p1", updatedAt: 20 }),
      ],
      labelFor,
    );
    expect(groups.map((g) => g.projectPath)).toEqual(["/p2", "/p1"]);
    expect(groups[1].sessions.map((s) => s.sessionId)).toEqual(["c", "a"]);
  });

  it("subagentChildrenOf lists the subagent sessions under a parent", () => {
    const l = [
      session("p"),
      session("sess_sub_1", { delegateParentSessionId: "p" }),
      session("sess_sub_2", { delegateParentSessionId: "other" }),
    ];
    expect(subagentChildrenOf(l, l[0]).map((s) => s.sessionId)).toEqual(["sess_sub_1"]);
  });
});

describe("rowStatusOf", () => {
  it("maps runtime statuses to row states", () => {
    const s = session("s");
    expect(rowStatusOf(s, { s: "streaming" })).toBe("running");
    expect(rowStatusOf(s, { s: "compacting" })).toBe("running");
    expect(rowStatusOf(s, { s: "permission" })).toBe("pending");
    expect(rowStatusOf(s, { s: "retrying" })).toBe("retrying");
    expect(rowStatusOf(s, { s: "idle" })).toBe("idle");
    expect(rowStatusOf(session("s", { status: "running" }), {})).toBe("running");
    expect(rowStatusOf(s, {})).toBe("idle");
  });
});

describe("computeNewlyUnread", () => {
  it("marks non-active sessions that went from busy to idle / needs-you", () => {
    const prev = { a: "streaming", b: "streaming", c: "idle", d: "permission" } as const;
    const next = { a: "idle", b: "permission", c: "idle", d: "idle" } as const;
    expect(computeNewlyUnread({ ...prev }, { ...next }, "a")).toEqual(["b", "d"]);
  });

  it("ignores the active session and sessions without a prior busy state", () => {
    expect(computeNewlyUnread({}, { x: "idle" }, null)).toEqual([]);
    expect(computeNewlyUnread({ a: "streaming" }, { a: "idle" }, "a")).toEqual([]);
    expect(computeNewlyUnread({ a: "idle" }, { a: "idle" }, null)).toEqual([]);
  });
});

describe("describeCron", () => {
  it("recognises the common shapes and falls back to raw", () => {
    expect(describeCron("*/5 * * * *")).toEqual({ key: "everyMinutes", minutes: "5" });
    expect(describeCron("0 */2 * * *")).toEqual({ key: "everyHours", hours: "2", minute: "00" });
    expect(describeCron("30 * * * *")).toEqual({ key: "hourlyAt", minute: "30" });
    expect(describeCron("0 9 * * *")).toEqual({ key: "daily", time: "09:00" });
    expect(describeCron("0 9 * * 1-5")).toEqual({ key: "weekdays", time: "09:00" });
    expect(describeCron("30 18 * * fri")).toEqual({ key: "weekly", time: "18:30", weekday: "5" });
    expect(describeCron("0 0 1 * *")).toEqual({ key: "monthly", time: "00:00", day: "1" });
    expect(describeCron("0 9 * * mon-fri")).toEqual({ key: "weekdays", time: "09:00" });
    expect(describeCron("15 14 1 * *")).toEqual({ key: "monthly", time: "14:15", day: "1" });
    expect(describeCron("bad")).toEqual({ key: "raw", cron: "bad" });
    expect(describeCron("1 2 3 4 5 6")).toEqual({ key: "raw", cron: "1 2 3 4 5 6" });
  });
});

describe("SessionRow helpers", () => {
  it("labels the default space as 默认 · YYYY-MM-DD and other paths by basename", () => {
    expect(labelFor("/Users/x/pi-space/2026-12-01")).toBe("默认 · 2026-12-01");
    expect(labelFor("/Users/x/pi-space/2026-12-01/")).toBe("默认 · 2026-12-01");
    expect(labelFor("/Users/x/pi-agent-chat")).toBe("pi-agent-chat");
    expect(labelFor("/x/y/my pi-space")).toBe("my pi-space");
  });

  it("detects isolated worktree directories", () => {
    expect(isIsolatedWorktreePath("/repo/.pi/worktrees/feat-x")).toBe(true);
    expect(isIsolatedWorktreePath("/repo/.claude/worktrees/feat-x")).toBe(true);
    expect(isIsolatedWorktreePath("/repo/.worktrees/feat-x")).toBe(true);
    expect(isIsolatedWorktreePath("/repo")).toBe(false);
  });

  it("prefers the session name, then the first message, then the empty label", () => {
    expect(sessionRowTitle(session("a", { name: "  Fix login  " }), "empty")).toBe("Fix login");
    expect(sessionRowTitle(session("a", { firstMessage: "  hello\n\nworld  " }), "empty")).toBe(
      "hello world",
    );
    expect(sessionRowTitle(session("a"), "empty")).toBe("empty");
    const long = "x".repeat(120);
    expect(sessionRowTitle(session("a", { firstMessage: long }), "empty")).toBe(
      `${"x".repeat(80)}…`,
    );
  });
});
