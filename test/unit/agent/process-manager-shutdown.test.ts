/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";
import { AgentProcessManager } from "../../../src/shared/agent/process-manager";

function fakeServer() {
  return {
    broadcastEvent: vi.fn(),
  } as never;
}

function fakeManaged(name: string, options?: { stopError?: Error }) {
  const stop = options?.stopError
    ? vi.fn(async () => {
        throw options.stopError;
      })
    : vi.fn(async () => {});
  const unsubscribe = vi.fn();
  return {
    name,
    unsubscribe,
    _activeSessionId: name,
    client: {
      stop,
      getProcessSnapshot: () => ({ pid: undefined }),
    },
    info: { sessionId: name, projectPath: "/proj", sessionPath: "", status: "idle" },
    lastActiveAt: Date.now(),
    activeBackgroundTools: new Set<string>(),
  };
}

describe("AgentProcessManager.shutdown", () => {
  it("stops and deduplicates active pool clients and warm-pool clients, then clears tracking maps", async () => {
    const manager = new AgentProcessManager(fakeServer());
    const internals = manager as unknown as {
      clients: Map<string, unknown>;
      processByCwd: Map<string, Set<unknown>>;
      warmPool: Map<string, Array<{ managed: unknown; cwd: string; createdAt: number }>>;
      lastLspState: Map<string, unknown>;
      leafIds: Map<string, string | null>;
      shuttingDown: boolean;
      reapManagedChild: (managed: unknown) => Promise<void>;
    };

    const active = fakeManaged("sess-active");
    const failing = fakeManaged("sess-failing", { stopError: new Error("pipe closed") });
    const warm = fakeManaged("warm-standby");
    const reaped: unknown[] = [];
    internals.reapManagedChild = vi.fn(async (managed: unknown) => {
      reaped.push(managed);
    });

    internals.clients.set("sess-active", active);
    internals.clients.set("sess-failing", failing);
    internals.processByCwd.set("/proj", new Set([active, failing]));
    internals.warmPool.set("/proj", [{ managed: warm, cwd: "/proj", createdAt: Date.now() }]);
    internals.lastLspState.set("sess-active", { state: "ready", servers: [] });
    internals.leafIds.set("sess-active", "leaf-1");

    await manager.shutdown();

    expect(internals.shuttingDown).toBe(true);
    // 每个底层进程只停一次（clients 和 processByCwd 里共用同一对象不能重复停）
    expect(active.client.stop).toHaveBeenCalledTimes(1);
    expect(failing.client.stop).toHaveBeenCalledTimes(1);
    expect(warm.client.stop).toHaveBeenCalledTimes(1);
    expect(active.unsubscribe).toHaveBeenCalledTimes(1);
    expect(warm.unsubscribe).toHaveBeenCalledTimes(1);
    // 即使 client.stop 抛错，仍要走到 pid 兜底 reap
    expect(reaped).toHaveLength(3);
    expect(reaped).toContain(active);
    expect(reaped).toContain(failing);
    expect(reaped).toContain(warm);
    expect(internals.clients.size).toBe(0);
    expect(internals.processByCwd.size).toBe(0);
    expect(internals.warmPool.size).toBe(0);
    expect(internals.lastLspState.size).toBe(0);
    expect(internals.leafIds.size).toBe(0);
  });

  it("refuses new preforkForProject spawns once shuttingDown is set", async () => {
    const manager = new AgentProcessManager(fakeServer());
    const internals = manager as unknown as {
      warmPending: Set<string>;
      warmPool: Map<string, unknown[]>;
    };

    await manager.shutdown();
    manager.preforkForProject("/proj");

    expect(internals.warmPending.size).toBe(0);
    expect(internals.warmPool.size).toBe(0);
  });
});
