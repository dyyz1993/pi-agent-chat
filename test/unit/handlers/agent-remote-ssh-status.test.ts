/**
 * remote-agent-child（Standard SSH）会话的远程状态 RPC 由本进程回答，不走远端的 remote-ssh 扩展：
 * 扩展只认 ssh-command 的配置，会答 {enabled:false, configured:false}，前端翻成 "disconnected" → 每个远程会话都挂着
 * "Remote connection lost"、输入框被锁（2026-12-01 xyz-mac 真机验收抓到）。连接测试也从本机跑（走 channel 会让远端
 * 机器去 ssh 自己的 hostname）。不是 remote-agent-child 的会话照旧走扩展 channel。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

const agentMocks = vi.hoisted(() => ({
  callChannel: vi.fn(async () => ({ enabled: false, configured: false })),
  getRemoteAgentChildStatus: vi.fn(async () => null),
  testRemoteAgentChildConnection: vi.fn(async () => null),
  stop: vi.fn(async () => true),
  start: vi.fn(async () => ({ status: "started" as const })),
  getRemoteProjectByLocalPath: vi.fn(async () => null),
}));

vi.mock("../../../src/shared/agent/process-manager", () => ({
  AgentProcessManager: class {
    removeServer = vi.fn();
    updateServer = vi.fn();
    serverCount = vi.fn(() => 1);
    start = agentMocks.start;
    callChannel = agentMocks.callChannel;
    stop = agentMocks.stop;
    getRemoteAgentChildStatus = agentMocks.getRemoteAgentChildStatus;
    testRemoteAgentChildConnection = agentMocks.testRemoteAgentChildConnection;
  },
}));

vi.mock("../../../src/shared/lib/project-config", () => ({
  listDisabledSkills: vi.fn(async () => []),
  setDisabledSkill: vi.fn(async () => []),
  listDisabledPlugins: vi.fn(async () => []),
  setDisabledPlugin: vi.fn(async () => []),
  getRemoteProjectByLocalPath: agentMocks.getRemoteProjectByLocalPath,
}));

import { register } from "../../../src/shared/handlers/agent";
import { createMockServer, type MockServer } from "../../helpers/mock-server";

describe("agent remote ssh status handlers (remote-agent-child)", () => {
  let server: MockServer;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = join(tmpdir(), `agent-remote-status-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.PI_CODING_AGENT_DIR = join(tempDir, "agent");
    await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    server = createMockServer();
    register(server as unknown as Parameters<typeof register>[0], {} as Parameters<typeof register>[1]);
  });

  afterEach(async () => {
    delete process.env.PI_CODING_AGENT_DIR;
    await rm(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("answers remoteSshGetStatus from the local runtime state for a remote-agent-child session", async () => {
    const local = {
      enabled: true,
      configured: true,
      status: "connected" as const,
      host: "devbox",
      remoteCwd: "/srv/project",
      localCwd: "/shadow/ssh-devbox",
    };
    agentMocks.getRemoteAgentChildStatus.mockResolvedValueOnce(local);

    const getStatus = server.handlers.get("agent.remoteSshGetStatus")!;
    const result = await getStatus({ sessionId: "s-remote" });

    expect(result).toEqual(local);
    expect(agentMocks.getRemoteAgentChildStatus).toHaveBeenCalledWith("s-remote");
    expect(agentMocks.callChannel).not.toHaveBeenCalled();
  });

  it("falls back to the remote-ssh channel for other sessions (local / ssh-command)", async () => {
    const getStatus = server.handlers.get("agent.remoteSshGetStatus")!;
    const result = await getStatus({ sessionId: "s-local" });

    expect(result).toEqual({ enabled: false, configured: false });
    expect(agentMocks.callChannel).toHaveBeenCalledWith(
      "s-local",
      "remote-ssh",
      expect.any(String),
      {},
    );
  });

  it("tests the connection from this machine for a remote-agent-child session", async () => {
    const localTest = {
      ok: true,
      exitCode: 0,
      stdout: "pi-agent-chat-ssh-ok\n/srv/project\n",
      stderr: "",
      status: { enabled: true, configured: true, status: "connected" as const, host: "devbox" },
    };
    agentMocks.testRemoteAgentChildConnection.mockResolvedValueOnce(localTest);

    const testConnection = server.handlers.get("agent.remoteSshTestConnection")!;
    const result = await testConnection({
      sessionId: "s-remote",
      host: "devbox",
      remoteCwd: "/srv/project",
    });

    expect(result).toEqual(localTest);
    expect(agentMocks.testRemoteAgentChildConnection).toHaveBeenCalledWith("s-remote", {
      remoteCwd: "/srv/project",
      command: undefined,
    });
    expect(agentMocks.callChannel).not.toHaveBeenCalled();
  });

  it("keeps the channel path for testConnection on other sessions", async () => {
    const testConnection = server.handlers.get("agent.remoteSshTestConnection")!;
    await testConnection({ sessionId: "s-local", host: "devbox", remoteCwd: "/srv/project" });

    expect(agentMocks.callChannel).toHaveBeenCalledWith(
      "s-local",
      "remote-ssh",
      expect.any(String),
      { host: "devbox", remoteCwd: "/srv/project" },
    );
  });
});
