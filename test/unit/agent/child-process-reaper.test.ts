import { describe, expect, it, vi } from "vitest";
import {
  defaultProcessDeps,
  readClientPid,
  reapChildProcess,
  settleClientThenReap,
  type ProcessSignalDeps,
} from "../../../src/shared/agent/child-process-reaper";

function makeDeps(overrides?: Partial<ProcessSignalDeps>): {
  deps: ProcessSignalDeps;
  signals: Array<{ pid: number; signal: "SIGTERM" | "SIGKILL" }>;
  sleeps: number[];
} {
  const signals: Array<{ pid: number; signal: "SIGTERM" | "SIGKILL" }> = [];
  const sleeps: number[] = [];
  const deps: ProcessSignalDeps = {
    isAlive: () => false,
    kill: (pid, signal) => {
      signals.push({ pid, signal });
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    ...overrides,
  };
  return { deps, signals, sleeps };
}

describe("reapChildProcess", () => {
  it("no-ops for missing or invalid pids", async () => {
    const { deps, signals } = makeDeps();
    await expect(reapChildProcess(undefined, deps)).resolves.toBe(false);
    await expect(reapChildProcess(null, deps)).resolves.toBe(false);
    await expect(reapChildProcess(0, deps)).resolves.toBe(false);
    await expect(reapChildProcess(1, deps)).resolves.toBe(false);
    await expect(reapChildProcess(Number.NaN, deps)).resolves.toBe(false);
    expect(signals).toEqual([]);
  });

  it("no-ops when the child is already dead", async () => {
    const { deps, signals } = makeDeps({ isAlive: () => false });
    await expect(reapChildProcess(1234, deps)).resolves.toBe(false);
    expect(signals).toEqual([]);
  });

  it("sends SIGTERM only when the child dies from it", async () => {
    let dead = false;
    const { deps, signals, sleeps } = makeDeps({
      isAlive: () => !dead,
      kill: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGTERM") dead = true;
      },
    });
    await expect(reapChildProcess(1234, deps)).resolves.toBe(true);
    expect(signals).toEqual([{ pid: 1234, signal: "SIGTERM" }]);
    expect(sleeps).toEqual([500]);
  });

  it("escalates to SIGKILL when SIGTERM is not enough", async () => {
    const aliveUntilKill = vi.fn<(pid: number) => boolean>();
    let killed = false;
    const { deps, signals } = makeDeps({
      isAlive: (pid) => {
        aliveUntilKill(pid);
        return !killed;
      },
      kill: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGKILL") killed = true;
      },
    });
    await expect(reapChildProcess(4321, deps)).resolves.toBe(true);
    expect(signals).toEqual([
      { pid: 4321, signal: "SIGTERM" },
      { pid: 4321, signal: "SIGKILL" },
    ]);
    expect(aliveUntilKill).toHaveBeenCalled();
  });

  it("never throws when kill fails", async () => {
    const { deps, signals } = makeDeps({
      isAlive: () => true,
      kill: () => {
        throw new Error("ESRCH");
      },
    });
    await expect(reapChildProcess(1234, deps)).resolves.toBe(true);
    expect(signals).toEqual([]);
  });

  it("default deps use process signals without throwing on dead pids", async () => {
    // A pid that cannot exist in this test process context; the default
    // isAlive must return false rather than throw.
    await expect(reapChildProcess(3_999_999, defaultProcessDeps)).resolves.toBe(false);
  });
});

describe("settleClientThenReap", () => {
  it("lets the client's own stop sequence finish and sends nothing when the child exits", async () => {
    // 上游后端：stop() 关 stdin → 子进程 orderly shutdown 后退出 → stop() resolve
    const stopCalls: number[] = [];
    const client = {
      stop: async () => {
        stopCalls.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    };
    const { deps, signals } = makeDeps({ isAlive: () => false });
    await expect(settleClientThenReap(client, 1234, deps)).resolves.toBe(false);
    expect(stopCalls).toHaveLength(1);
    expect(signals).toEqual([]);
  });

  it("escalates only after stop() settled and the child is still alive (fork-era client)", async () => {
    let killed = false;
    const { deps, signals } = makeDeps({
      isAlive: () => !killed,
      kill: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGTERM") killed = true;
      },
    });
    await expect(settleClientThenReap({ stop: async () => {} }, 4321, deps)).resolves.toBe(true);
    expect(signals).toEqual(["SIGTERM"]);
  });

  it("does not signal before the client's stop sequence has had its chance", async () => {
    // 以前 agent.stop 一返回就 reap：子进程还没来得及退就被 SIGTERM + SIGKILL，
    // 上游永远走不完 orderly shutdown。
    let exited = false;
    const { deps, signals } = makeDeps({
      isAlive: () => !exited,
      kill: (_pid, signal) => {
        signals.push(signal);
      },
    });
    const client = {
      stop: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        exited = true;
      },
    };
    await settleClientThenReap(client, 1234, deps);
    expect(signals).toEqual([]);
  });

  it("stops waiting after the bound when stop() never settles, then reaps", async () => {
    let killed = false;
    const { deps, signals } = makeDeps({
      isAlive: () => !killed,
      kill: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGTERM") killed = true;
      },
    });
    const never = { stop: () => new Promise<void>(() => {}) };
    const started = Date.now();
    await expect(settleClientThenReap(never, 4321, deps, 20)).resolves.toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(signals).toEqual(["SIGTERM"]);
  });

  it("reaps directly for clients without stop() and never throws when stop() rejects", async () => {
    const { deps, signals } = makeDeps({ isAlive: () => false });
    await expect(settleClientThenReap({}, 1234, deps)).resolves.toBe(false);
    await expect(settleClientThenReap(null, 1234, deps)).resolves.toBe(false);
    await expect(
      settleClientThenReap(
        {
          stop: async () => {
            throw new Error("boom");
          },
        },
        1234,
        deps,
      ),
    ).resolves.toBe(false);
    expect(signals).toEqual([]);
  });
});

describe("readClientPid", () => {
  it("reads pid from a getProcessSnapshot-bearing client", () => {
    expect(readClientPid({ getProcessSnapshot: () => ({ pid: 777, exitCode: null }) })).toBe(777);
  });

  it("returns undefined for clients without the helper", () => {
    expect(readClientPid({})).toBeUndefined();
    expect(readClientPid(null)).toBeUndefined();
    expect(readClientPid(undefined)).toBeUndefined();
  });

  it("returns undefined when the snapshot throws or has no pid", () => {
    expect(
      readClientPid({
        getProcessSnapshot: () => {
          throw new Error("gone");
        },
      }),
    ).toBeUndefined();
    expect(readClientPid({ getProcessSnapshot: () => ({}) })).toBeUndefined();
  });
});
