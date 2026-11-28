/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";

import {
  getAgentsOperation,
  getCurrentAgentOperation,
  getLatestAgentChangeOperation,
  getTierModelsOperation,
  setTierModelsOperation,
  switchAgentOperation,
} from "../../../src/shared/agent/agent-client-command-operations";

function makeManaged(send: ReturnType<typeof vi.fn>) {
  return {
    client: {
      send,
    },
  };
}

describe("agent client command operations", () => {
  it("gets and sets tier model mappings through the command client", async () => {
    const send = vi.fn().mockResolvedValue({ data: { models: { pro: "p/m" } } });
    const managed = makeManaged(send);

    await expect(
      getTierModelsOperation({
        sessionId: "sess-1",
        getActiveManaged: () => managed,
        ensureManagedClient: vi.fn(),
        retryDelayMs: 0,
      }),
    ).resolves.toEqual({ models: { pro: "p/m" } });

    await expect(
      setTierModelsOperation({
        sessionId: "sess-1",
        models: { max: "p/max" },
        getActiveManaged: () => managed,
      }),
    ).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith({ type: "set_tier_models", models: { max: "p/max" } });
  });

  it("normalizes agent lists and switches agents", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          agents: [{ name: "reviewer", source: "project", filePath: "/agents/reviewer.md" }],
        },
      })
      .mockResolvedValueOnce({ data: { agentName: "reviewer", tools: ["read"], tier: "pro" } });
    const managed = makeManaged(send);

    await expect(
      getAgentsOperation({
        sessionId: "sess-1",
        getActiveManaged: () => managed,
        ensureManagedClient: vi.fn(),
      }),
    ).resolves.toEqual({
      agents: [{ name: "reviewer", source: "project", filePath: "/agents/reviewer.md" }],
    });

    await expect(
      switchAgentOperation({
        sessionId: "sess-1",
        agentName: "reviewer",
        getActiveManaged: () => managed,
        ensureManagedClient: vi.fn(),
      }),
    ).resolves.toEqual({ agentName: "reviewer", tools: ["read"], tier: "pro" });
  });

  it("returns null current agent when no client is available", async () => {
    await expect(
      getCurrentAgentOperation({
        sessionId: "sess-1",
        getActiveManaged: () => null,
        ensureManagedClient: vi.fn().mockResolvedValue(null),
      }),
    ).resolves.toEqual({ agentName: null });
  });

  it("restores latest agent change after ensuring an inactive session client", async () => {
    const send = vi.fn().mockResolvedValue({
      data: {
        agentName: "frontend-dev",
        timestamp: "2026-07-01T00:00:00.000Z",
      },
    });
    const restored = makeManaged(send);
    const ensureManagedClient = vi.fn().mockResolvedValue(restored);

    await expect(
      getLatestAgentChangeOperation({
        sessionId: "sess-sub-1",
        getActiveManaged: () => null,
        ensureManagedClient,
      }),
    ).resolves.toEqual({
      agentName: "frontend-dev",
      timestamp: "2026-07-01T00:00:00.000Z",
    });

    expect(ensureManagedClient).toHaveBeenCalledWith("sess-sub-1");
    expect(send).toHaveBeenCalledWith({ type: "get_latest_agent_change" });
  });
});

/**
 * 上游后端的 UpstreamRpcClient 只有类型化方法、没有 send(command)。这几个操作以前
 * 只发 fork 时代的原始命令，在上游后端上以 "send is not a function" 失败并被吞成空
 * 结果（app 层 e2e 里 agent.getAgents 恒为空）。有类型化方法时必须走它。
 */
describe("agent client command operations with a typed runtime client (no send)", () => {
  function makeTypedManaged(overrides: Record<string, unknown> = {}) {
    const client = {
      getTierModels: vi.fn().mockResolvedValue({ fast: "p/f", pro: "p/p", max: "p/m" }),
      setTierModels: vi.fn().mockResolvedValue(undefined),
      getAgents: vi.fn().mockResolvedValue([
        { name: "build", source: "builtin", filePath: "" },
        {
          name: "reviewer",
          description: "reviews",
          source: "project",
          filePath: "/agents/reviewer.md",
        },
      ]),
      switchAgent: vi
        .fn()
        .mockResolvedValue({ agentName: "reviewer", tools: ["read"], tier: "pro" }),
      getCurrentAgent: vi.fn().mockResolvedValue({ agentName: "reviewer" }),
      getLatestAgentChange: vi.fn().mockResolvedValue({
        agentName: "reviewer",
        agentConfig: { tier: "pro" },
        timestamp: "2026-11-28T00:00:00.000Z",
      }),
      ...overrides,
    };
    return { client };
  }
  const access = (managed: { client: unknown }) => ({
    sessionId: "sess-1",
    getActiveManaged: () => managed,
    ensureManagedClient: vi.fn(),
  });

  it("reads agents, the current agent and the latest change through the typed methods", async () => {
    const managed = makeTypedManaged();

    await expect(getAgentsOperation(access(managed))).resolves.toEqual({
      agents: [
        { name: "build", source: "builtin", filePath: "" },
        {
          name: "reviewer",
          description: "reviews",
          source: "project",
          filePath: "/agents/reviewer.md",
        },
      ],
    });
    await expect(getCurrentAgentOperation(access(managed))).resolves.toEqual({
      agentName: "reviewer",
    });
    await expect(getLatestAgentChangeOperation(access(managed))).resolves.toEqual({
      agentName: "reviewer",
      agentConfig: { tier: "pro" },
      timestamp: "2026-11-28T00:00:00.000Z",
    });
    await expect(
      switchAgentOperation({ ...access(managed), agentName: "reviewer" }),
    ).resolves.toEqual({ agentName: "reviewer", tools: ["read"], tier: "pro" });
    expect((managed.client.switchAgent as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([
      "reviewer",
    ]);
  });

  it("maps a typed switchAgent rejection to the switch_agent failed error", async () => {
    const managed = makeTypedManaged({
      switchAgent: vi
        .fn()
        .mockRejectedValue(new Error("upstream backend: switchAgent not implemented")),
    });
    await expect(
      switchAgentOperation({ ...access(managed), agentName: "reviewer" }),
    ).rejects.toThrow(/switch_agent failed: .*switchAgent not implemented/);
  });

  it("reads and writes tier models through the typed methods", async () => {
    const managed = makeTypedManaged();
    await expect(getTierModelsOperation({ ...access(managed), retryDelayMs: 0 })).resolves.toEqual({
      models: { fast: "p/f", pro: "p/p", max: "p/m" },
    });
    await expect(
      setTierModelsOperation({ ...access(managed), models: { pro: "p/other" } }),
    ).resolves.toEqual({ ok: true });
    expect((managed.client.setTierModels as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([
      { pro: "p/other" },
    ]);
  });

  it("returns a null latest change when the typed method resolves null", async () => {
    const managed = makeTypedManaged({ getLatestAgentChange: vi.fn().mockResolvedValue(null) });
    await expect(getLatestAgentChangeOperation(access(managed))).resolves.toBeNull();
  });
});
