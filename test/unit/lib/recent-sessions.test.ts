/** 侧栏三段的纯计算（hooks/useRecentSessions.ts 导出的 filter / group）。 */
import { describe, expect, it } from "vitest";

import type { SessionMeta, SessionStatus } from "../../../src/shared/modules/project";
import {
  filterRecentSessions,
  groupRecentSessions,
} from "../../../src/mainview/hooks/useRecentSessions";
import {
  isIsolatedWorktreePath,
  projectLabel,
  sessionRowTitle,
} from "../../../src/mainview/components/home/SessionRow";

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

describe("filterRecentSessions", () => {
  const now = new Date(2026, 11, 1, 15, 0).getTime();
  const today = new Date(2026, 11, 1, 9, 0).getTime();
  const list = [
    session("a", { updatedAt: today, pinned: true }),
    session("b", { updatedAt: today - 86_400_000 }),
    session("c", { updatedAt: today, pinned: true }),
  ];

  it("recent / groups segments return everything", () => {
    expect(filterRecentSessions(list, {}, "recent", "all", now)).toHaveLength(3);
    expect(filterRecentSessions(list, {}, "groups", "all", now)).toHaveLength(3);
  });

  it("filters segment: running uses live statuses over the snapshot", () => {
    const statuses: Record<string, SessionStatus> = { b: "streaming", c: "permission" };
    const running = filterRecentSessions(list, statuses, "filters", "running", now);
    expect(running.map((s) => s.sessionId)).toEqual(["b", "c"]);
    expect(filterRecentSessions(list, {}, "filters", "running", now)).toEqual([]);
  });

  it("filters segment: pinned / today", () => {
    expect(
      filterRecentSessions(list, {}, "filters", "pinned", now).map((s) => s.sessionId),
    ).toEqual(["a", "c"]);
    expect(filterRecentSessions(list, {}, "filters", "today", now).map((s) => s.sessionId)).toEqual(
      ["a", "c"],
    );
  });
});

describe("groupRecentSessions", () => {
  it("groups by project path and orders groups by their newest session", () => {
    const groups = groupRecentSessions(
      [
        session("a", { projectPath: "/p1", updatedAt: 10 }),
        session("b", { projectPath: "/p2", updatedAt: 30 }),
        session("c", { projectPath: "/p1", updatedAt: 20 }),
      ],
      labelFor,
    );
    expect(groups.map((g) => g.projectPath)).toEqual(["/p2", "/p1"]);
    expect(groups[1].sessions.map((s) => s.sessionId)).toEqual(["a", "c"]);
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
