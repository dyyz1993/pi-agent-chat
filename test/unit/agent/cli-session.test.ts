/**
 * @vitest-environment node
 *
 * CLI 异常死亡后的孤儿清理（cli-session.ts）：什么时候清、进程树怎么读、怎么核对身份再杀。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  descendantsOf,
  mergeRecorded,
  parseProcStat,
  parsePsTree,
  readProcTree,
  reapRecorded,
  shouldReapCliSession,
  verifyRecorded,
  type ProcessFact,
} from "../../../src/shared/agent/upstream-backend/cli-session";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 一棵小树：100(CLI) → 200(bash) → 300(sleep)；100 → 400(mcp)；999 是无关进程。 */
const TREE: ProcessFact[] = [
  { pid: 100, ppid: 1, start: "t100" },
  { pid: 200, ppid: 100, start: "t200" },
  { pid: 300, ppid: 200, start: "t300" },
  { pid: 400, ppid: 100, start: "t400" },
  { pid: 500, ppid: 400, start: "t500" },
  { pid: 999, ppid: 1, start: "t999" },
];

describe("shouldReapCliSession", () => {
  const base = { stopRequested: false, exitCode: null, signalCode: "SIGKILL", remote: false };

  it("reaps after a crash: killed by a signal or a non-zero exit the app did not ask for", () => {
    expect(shouldReapCliSession(base)).toBe(true);
    expect(shouldReapCliSession({ ...base, signalCode: "SIGTERM" })).toBe(true);
    expect(shouldReapCliSession({ ...base, signalCode: null, exitCode: 1 })).toBe(true);
  });

  it("never reaps after the app's own stop(), a clean self-exit, or a remote CLI", () => {
    expect(shouldReapCliSession({ ...base, stopRequested: true })).toBe(false);
    expect(shouldReapCliSession({ ...base, signalCode: null, exitCode: 0 })).toBe(false);
    expect(shouldReapCliSession({ ...base, remote: true })).toBe(false);
    expect(shouldReapCliSession({ ...base, remote: true, stopRequested: true })).toBe(false);
  });
});

describe("process tree readers", () => {
  it("parses ps -axo pid=,ppid=,lstart= and ignores junk lines", () => {
    const parsed = parsePsTree(
      "  501    1 Mon Nov 30 11:40:01 2026\n  777  501 Tue Dec  1 09:00:00 2026  \n\nPID PPID\n",
    );
    expect(parsed).toEqual([
      { pid: 501, ppid: 1, start: "Mon Nov 30 11:40:01 2026" },
      { pid: 777, ppid: 501, start: "Tue Dec  1 09:00:00 2026" },
    ]);
  });

  it("parses /proc/<pid>/stat after the last ')' even when comm contains spaces and parens", () => {
    const stat =
      "31337 (My (evil) name) S 100 31337 31337 0 -1 4194560 10 0 0 0 5 3 0 0 20 0 1 0 987654 1";
    expect(parseProcStat(31337, stat)).toEqual({ pid: 31337, ppid: 100, start: "ticks:987654" });
    expect(parseProcStat(1, "garbage without parens")).toBeNull();
    expect(parseProcStat(1, "1 (init) S 0")).toBeNull();
  });

  it("reads every numeric /proc entry for the full tree and only the asked pids for the subset", () => {
    const root = mkdtempSync(path.join(tmpdir(), "cli-session-proc-"));
    tmpDirs.push(root);
    // state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime
    // cstime priority nice num_threads itrealvalue starttime rest…
    const stat = (pid: number, comm: string, ppid: number, startTime: number): string =>
      `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startTime} 0`;
    for (const name of [10, 20, 30]) mkdirSync(path.join(root, String(name)));
    mkdirSync(path.join(root, "cpuinfo"));
    writeFileSync(path.join(root, "10", "stat"), stat(10, "node", 1, 111));
    writeFileSync(path.join(root, "20", "stat"), stat(20, "bash", 10, 222));
    // 30 没有 stat 文件、cpuinfo 不是进程：都跳过
    expect(readProcTree(root)).toEqual([
      { pid: 10, ppid: 1, start: "ticks:111" },
      { pid: 20, ppid: 10, start: "ticks:222" },
    ]);
    expect(readProcTree(path.join(tmpdir(), "definitely-missing-proc"))).toEqual([]);
  });
});

describe("descendantsOf / mergeRecorded / verifyRecorded", () => {
  it("walks the whole subtree but not siblings or unrelated processes", () => {
    expect(
      descendantsOf(100, TREE)
        .map((f) => f.pid)
        .sort((a, b) => a - b),
    ).toEqual([200, 300, 400, 500]);
    expect(descendantsOf(200, TREE).map((f) => f.pid)).toEqual([300]);
    expect(descendantsOf(999, TREE)).toEqual([]);
  });

  it("terminates on broken parent chains that loop", () => {
    const loop: ProcessFact[] = [
      { pid: 1, ppid: 2, start: "a" },
      { pid: 2, ppid: 1, start: "b" },
    ];
    expect(descendantsOf(3, loop)).toEqual([]);
  });

  it("merges snapshots by pid, keeping the newest start time and counting new pids", () => {
    const recorded = new Map<number, string>([[200, "t200-old"]]);
    expect(mergeRecorded(recorded, descendantsOf(100, TREE))).toBe(3);
    expect(recorded.get(200)).toBe("t200");
    expect([...recorded.keys()].sort((a, b) => a - b)).toEqual([200, 300, 400, 500]);
    expect(mergeRecorded(recorded, descendantsOf(100, TREE))).toBe(0);
  });

  it("treats a pid whose start time changed as reused and a vanished pid as gone", () => {
    const recorded = new Map<number, string>([
      [200, "t200"],
      [300, "REUSED"],
      [400, "t400"],
    ]);
    const now = [
      { pid: 200, ppid: 1, start: "t200" }, // 还活着（CLI 死后被过继给 1），身份没变
      { pid: 300, ppid: 1, start: "t300" }, // PID 被复用
    ];
    expect(verifyRecorded(recorded, now)).toEqual({
      alive: [{ pid: 200, ppid: 1, start: "t200" }],
      reused: 1,
      gone: 1,
    });
  });
});

describe("reapRecorded", () => {
  it("group-kills every process that is still itself, parents first, and skips reused pids", async () => {
    const killGroup = vi.fn();
    const kill = vi.fn();
    const recorded = new Map<number, string>([
      [500, "t500"],
      [200, "t200"],
      [300, "REUSED"],
    ]);
    const result = await reapRecorded(recorded, {
      lookup: () => [
        { pid: 200, ppid: 1, start: "t200" },
        { pid: 300, ppid: 1, start: "t300" },
        { pid: 500, ppid: 1, start: "t500" },
      ],
      killGroup,
      kill,
    });
    expect(killGroup.mock.calls.map(([pid]) => pid)).toEqual([200, 500]);
    expect(kill).not.toHaveBeenCalled();
    expect(result).toEqual({ recorded: 3, killed: 2, reused: 1, gone: 0, failed: 0 });
  });

  it("falls back to a single kill when the group is gone and counts what cannot be killed", async () => {
    const killGroup = vi.fn(() => {
      throw new Error("ESRCH");
    });
    const kill = vi.fn((pid: number) => {
      if (pid === 7) throw new Error("EPERM");
    });
    const recorded = new Map<number, string>([
      [7, "a"],
      [8, "b"],
    ]);
    const result = await reapRecorded(recorded, {
      lookup: () => [
        { pid: 7, ppid: 1, start: "a" },
        { pid: 8, ppid: 1, start: "b" },
      ],
      killGroup,
      kill,
    });
    expect(kill.mock.calls.map(([pid]) => pid)).toEqual([7, 8]);
    expect(result).toEqual({ recorded: 2, killed: 1, reused: 0, gone: 0, failed: 1 });
  });

  it("does nothing without a record and never looks anything up", async () => {
    const lookup = vi.fn();
    const result = await reapRecorded(new Map(), { lookup, killGroup: vi.fn(), kill: vi.fn() });
    expect(lookup).not.toHaveBeenCalled();
    expect(result).toEqual({ recorded: 0, killed: 0, reused: 0, gone: 0, failed: 0 });
  });
});
