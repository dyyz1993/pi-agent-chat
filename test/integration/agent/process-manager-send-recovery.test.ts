/**
 * @vitest-environment node
 *
 * Verifies that AgentProcessManager.send() owns stale-session recovery.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { getProjectSessionDir } from "../../../src/shared/lib/pi-agent-paths";

const rpcClientMockState = vi.hoisted(() => ({
  instances: [] as Array<{ start: ReturnType<typeof vi.fn> }>,
  startMode: "immediate" as "immediate" | "deferred",
  startResolvers: [] as Array<() => void>,
}));

vi.mock("../../../src/server-config", () => ({
  config: {
    piCliPath: "/fake/pi-cli.js",
    piExtensionsDir: "/fake/path/to/extensions",
    sandboxEnabled: true,
  },
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// 在 upstream-backend 接缝上替身：process-manager 的默认分支通过
// UpstreamRpcClient + asRpcClientAPI 构造客户端。
vi.mock("../../../src/shared/agent/upstream-backend", () => ({
  UpstreamRpcClient: class {
    start = vi.fn(() => {
      if (rpcClientMockState.startMode === "deferred") {
        return new Promise<void>((resolve) => {
          rpcClientMockState.startResolvers.push(resolve);
        });
      }
      return Promise.resolve();
    });
    stop = vi.fn().mockResolvedValue(undefined);
    prompt = vi.fn().mockResolvedValue(undefined);
    onEvent = vi.fn().mockReturnValue(vi.fn());
    channel = vi.fn().mockReturnValue({ onReceive: vi.fn() });
    getProcessSnapshot = vi.fn().mockReturnValue({ pid: 4242, exitCode: null, signalCode: null });

    constructor() {
      rpcClientMockState.instances.push(this);
    }
  },
  asRpcClientAPI: (client: unknown) => client,
}));

import type { AgentProcessManager as APM } from "../../../src/shared/agent/process-manager";
import { AgentProcessManager } from "../../../src/shared/agent/process-manager";

interface ManagedClientShape {
  client: {
    prompt: (content: string, images?: unknown[]) => Promise<void>;
    abort: () => Promise<void>;
    reload: () => Promise<void>;
    stop?: () => Promise<void>;
    steer?: (content: string, images?: unknown[]) => Promise<void>;
    waitForIdle?: (timeout?: number) => Promise<void>;
  };
  info: {
    sessionId: string;
    projectPath: string;
    sessionPath: string;
    status: string;
    holdEvents: unknown[];
  };
  unsubscribe: () => void;
  _activeSessionId: string;
  lastActiveAt: number;
  activeBackgroundTools: Set<string>;
}

interface InternalAPM {
  clients: Map<string, ManagedClientShape>;
  processByCwd: Map<string, Set<ManagedClientShape>>;
  sessionPaths: Map<string, string>;
  sessionProjectPaths: Map<string, string>;
  lastLspState: Map<
    string,
    { state: string; servers: unknown[]; mode?: string; activeLanguages?: string[] }
  >;
  evictLRU: (currentPoolKey: string) => void;
}

function internals(manager: APM): InternalAPM {
  return manager as unknown as InternalAPM;
}

class MockRPCServer {
  emitEvent = vi.fn().mockResolvedValue(undefined);
}

function createManager(): APM {
  return new AgentProcessManager(new MockRPCServer() as never);
}

function makeManaged(
  sessionId: string,
  projectPath: string,
  sessionPath: string,
): ManagedClientShape {
  return {
    client: {
      prompt: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      reload: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    },
    info: {
      sessionId,
      projectPath,
      sessionPath,
      status: "idle",
      holdEvents: [],
    },
    unsubscribe: () => {},
    _activeSessionId: sessionId,
    lastActiveAt: Date.now(),
    activeBackgroundTools: new Set(),
  };
}

describe("AgentProcessManager.send stale-session recovery", () => {
  let manager: APM;

  beforeEach(() => {
    vi.clearAllMocks();
    rpcClientMockState.instances.length = 0;
    rpcClientMockState.startMode = "immediate";
    rpcClientMockState.startResolvers.length = 0;
    manager = createManager();
  });

  it("rebuilds from persisted manager metadata before sending", async () => {
    const sessionId = "sess_coord_stale";
    const projectPath = "/fake/project";
    const sessionPath = "/fake/sessions/sess_coord_stale.jsonl";
    const m = internals(manager);
    m.sessionProjectPaths.set(sessionId, projectPath);
    m.sessionPaths.set(sessionId, sessionPath);

    const managed = makeManaged(sessionId, projectPath, sessionPath);
    const startSpy = vi.spyOn(manager, "start").mockImplementation(async () => {
      m.clients.set(sessionId, managed);
      return { agentId: sessionId, status: "started" };
    });

    const ok = await manager.send(sessionId, "hello");

    expect(ok).toBe(true);
    expect(startSpy).toHaveBeenCalledWith(
      sessionId,
      projectPath,
      sessionPath,
      expect.objectContaining({ forceNewProcess: false }),
    );
    expect(managed.client.prompt).toHaveBeenCalledWith("hello", undefined);
  });

  it("rebuilds from disk session data when manager metadata is missing", async () => {
    // 会话根目录跟着 PI_CODING_AGENT_DIR 走，所以把它指到一次性目录。以前这里直接拼
    // join(homedir(), ".pi", "agent", "sessions", …)：存根写进的是用户真实的会话目录，
    // 断言失败时还不清理。
    const agentDir = mkdtempSync(join(tmpdir(), `pi-send-recovery-agent-${Date.now()}`));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const sessionId = `sess_coord_after_restart_${Date.now()}`;
    const projectPath = join(tmpdir(), `pi-send-recovery-project-${Date.now()}`);
    const sessionRoot = getProjectSessionDir(projectPath);
    const sessionPath = join(sessionRoot, `${sessionId}.jsonl`);
    try {
      const m = internals(manager);
      mkdirSync(projectPath, { recursive: true });
      mkdirSync(sessionRoot, { recursive: true });
      writeFileSync(
        sessionPath,
        JSON.stringify({
          type: "session",
          version: 3,
          id: sessionId,
          timestamp: "2026-06-05T00:00:00.000Z",
          cwd: projectPath,
        }) + "\n",
        "utf-8",
      );

      const startSpy = vi.spyOn(manager, "start");

      const ok = await manager.send(sessionId, "hello after restart");

      expect(ok).toBe(true);
      expect(startSpy).toHaveBeenCalledWith(
        sessionId,
        projectPath,
        sessionPath,
        expect.objectContaining({ forceNewProcess: false }),
      );
      expect(m.sessionProjectPaths.get(sessionId)).toBe(projectPath);
      expect(m.sessionPaths.get(sessionId)).toBe(sessionPath);
    } finally {
      vi.unstubAllEnvs();
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  it("returns false when no active client or session metadata exists", async () => {
    const ok = await manager.send("missing-session", "hello");

    expect(ok).toBe(false);
  });

  it("starts independent clients without replacing pooled sessions", async () => {
    const projectPath = join(tmpdir(), `pi-start-lock-project-${Date.now()}`);
    const oldSessionId = "session-old";
    const newSessionId = "session-new";
    const thirdSessionId = "session-third";
    const oldSessionPath = "/fake/sessions/session-old.jsonl";
    const newSessionPath = "/fake/sessions/session-new.jsonl";
    const thirdSessionPath = "/fake/sessions/session-third.jsonl";
    const m = internals(manager);
    const pooled = makeManaged(oldSessionId, projectPath, oldSessionPath);

    m.clients.set(oldSessionId, pooled);
    m.processByCwd.set(projectPath, new Set([pooled]));

    const first = await manager.start(newSessionId, projectPath, newSessionPath);
    const second = await manager.start(thirdSessionId, projectPath, thirdSessionPath);

    expect(first.status).toBe("started");
    expect(second.status).toBe("started");
    expect(m.clients.get(oldSessionId)).toBe(pooled);
    expect(m.clients.has(newSessionId)).toBe(true);
    expect(m.clients.has(thirdSessionId)).toBe(true);
    expect(rpcClientMockState.instances).toHaveLength(2);
    rmSync(projectPath, { recursive: true, force: true });
  });

  it("starts a separate client for each requested session", async () => {
    const projectPath = join(tmpdir(), `pi-separate-client-project-${Date.now()}`);
    const oldSessionId = "session-old";
    const firstSessionId = "session-first";
    const secondSessionId = "session-second";
    const oldSessionPath = "/fake/sessions/session-old.jsonl";
    const firstSessionPath = "/fake/sessions/session-first.jsonl";
    const secondSessionPath = "/fake/sessions/session-second.jsonl";
    const m = internals(manager);
    const pooled = makeManaged(oldSessionId, projectPath, oldSessionPath);

    m.clients.set(oldSessionId, pooled);
    m.processByCwd.set(projectPath, new Set([pooled]));

    const first = await manager.start(firstSessionId, projectPath, firstSessionPath);
    const second = await manager.start(secondSessionId, projectPath, secondSessionPath);

    expect(first.status).toBe("started");
    expect(second.status).toBe("started");
    expect(m.clients.get(oldSessionId)).toBe(pooled);
    expect(m.clients.has(firstSessionId)).toBe(true);
    expect(m.clients.has(secondSessionId)).toBe(true);
    expect(rpcClientMockState.instances).toHaveLength(2);
    rmSync(projectPath, { recursive: true, force: true });
  });

  it("joins concurrent starts for the same session instead of spawning duplicates", async () => {
    const projectPath = join(tmpdir(), `pi-concurrent-start-project-${Date.now()}`);
    const sessionId = "session-concurrent";
    const sessionPath = "/fake/sessions/session-concurrent.jsonl";
    const m = internals(manager);
    rpcClientMockState.startMode = "deferred";

    const firstStart = manager.start(sessionId, projectPath, sessionPath);
    await vi.waitFor(() => {
      expect(rpcClientMockState.instances).toHaveLength(1);
    });

    const secondStart = manager.start(sessionId, projectPath, sessionPath);
    await Promise.resolve();

    expect(rpcClientMockState.instances).toHaveLength(1);
    rpcClientMockState.startResolvers[0]?.();

    await expect(Promise.all([firstStart, secondStart])).resolves.toEqual([
      { agentId: sessionId, status: "started" },
      { agentId: sessionId, status: "started" },
    ]);
    expect(m.clients.has(sessionId)).toBe(true);
    rmSync(projectPath, { recursive: true, force: true });
  });

  it("auto-fallbacks to steer when agent is already streaming", async () => {
    const sessionId = "sess-streaming-auto-fallback";
    const projectPath = "/fake/project";
    const sessionPath = "/fake/sessions/sess-streaming-auto-fallback.jsonl";
    const m = internals(manager);
    m.sessionProjectPaths.set(sessionId, projectPath);
    m.sessionPaths.set(sessionId, sessionPath);

    const steerFn = vi.fn().mockResolvedValue(undefined);
    const managed = makeManaged(sessionId, projectPath, sessionPath);
    managed.client = { ...managed.client, steer: steerFn };
    managed.info.status = "streaming";
    m.clients.set(sessionId, managed);

    const ok = await manager.send(sessionId, "interrupt me");

    // Should succeed via steer fallback instead of throwing "Agent is streaming"
    expect(ok).toBe(true);
    expect(steerFn).toHaveBeenCalledWith("interrupt me", undefined);
    expect(managed.client.prompt).not.toHaveBeenCalled();
  });

  it("waits for idle and retries prompt before steering when the client supports it", async () => {
    const sessionId = "sess-streaming-wait-idle";
    const projectPath = "/fake/project";
    const sessionPath = "/fake/sessions/sess-streaming-wait-idle.jsonl";
    const m = internals(manager);
    m.sessionProjectPaths.set(sessionId, projectPath);
    m.sessionPaths.set(sessionId, sessionPath);

    const managed = makeManaged(sessionId, projectPath, sessionPath);
    const steerFn = vi.fn().mockResolvedValue(undefined);
    const waitForIdle = vi.fn().mockImplementation(async () => {
      managed.info.status = "idle";
    });
    managed.client = { ...managed.client, steer: steerFn, waitForIdle };
    managed.info.status = "streaming";
    m.clients.set(sessionId, managed);

    const ok = await manager.send(sessionId, "send after idle");

    expect(ok).toBe(true);
    expect(waitForIdle).toHaveBeenCalledWith(8_000);
    expect(managed.client.prompt).toHaveBeenCalledWith("send after idle", undefined);
    expect(steerFn).not.toHaveBeenCalled();
  });

  it("still uses prompt when agent is idle despite streaming guard path", async () => {
    const sessionId = "sess-idle-send";
    const projectPath = "/fake/project";
    const sessionPath = "/fake/sessions/sess-idle-send.jsonl";
    const m = internals(manager);
    m.sessionProjectPaths.set(sessionId, projectPath);
    m.sessionPaths.set(sessionId, sessionPath);

    const managed = makeManaged(sessionId, projectPath, sessionPath);
    managed.info.status = "idle";
    m.clients.set(sessionId, managed);

    const ok = await manager.send(sessionId, "normal message");

    expect(ok).toBe(true);
    expect(managed.client.prompt).toHaveBeenCalledWith("normal message", undefined);
  });

  it("defers reload while streaming — no abort, applied at the turn boundary", async () => {
    const sessionId = "sess-streaming-reload";
    const projectPath = "/fake/project";
    const sessionPath = "/fake/sessions/sess-streaming-reload.jsonl";
    const m = internals(manager);
    const managed = makeManaged(sessionId, projectPath, sessionPath);
    managed.info.status = "streaming";
    m.clients.set(sessionId, managed);

    const result = await manager.reload(sessionId);

    // 流式中不打断：不 abort、不立刻 reload，仅挂起
    expect(managed.client.abort).not.toHaveBeenCalled();
    expect(managed.client.reload).not.toHaveBeenCalled();
    expect(managed.info.status).toBe("streaming");
    expect(result).toEqual({ deferred: true });

    // 回合结束（agent_end → idle）后自动执行挂起的 reload
    managed.info.status = "idle";
    await manager.flushDeferredReload(sessionId);

    expect(managed.client.abort).not.toHaveBeenCalled();
    expect(managed.client.reload).toHaveBeenCalledTimes(1);
    expect(managed.info.status).toBe("idle");
  });

  it("clears cached LSP state when an idle process is evicted", () => {
    const m = internals(manager);
    const evicted = makeManaged("sess-evicted", "/old-project", "/fake/sessions/evicted.jsonl");
    evicted.lastActiveAt = 1;
    m.clients.set(evicted._activeSessionId, evicted);
    m.processByCwd.set("/old-project", new Set([evicted]));
    m.lastLspState.set(evicted._activeSessionId, {
      state: "ready",
      servers: [{ name: "typescript" }],
    });

    const currentEntries = Array.from({ length: 4 }, (_, index) => {
      const managed = makeManaged(
        `sess-current-${index}`,
        "/current-project",
        `/fake/sessions/current-${index}.jsonl`,
      );
      managed.lastActiveAt = 10 + index;
      m.clients.set(managed._activeSessionId, managed);
      return managed;
    });
    m.processByCwd.set("/current-project", new Set(currentEntries));

    m.evictLRU("/current-project");

    expect(m.clients.has(evicted._activeSessionId)).toBe(false);
    expect(m.lastLspState.has(evicted._activeSessionId)).toBe(false);
    expect(evicted.client.stop).toHaveBeenCalledTimes(1);
  });
});
