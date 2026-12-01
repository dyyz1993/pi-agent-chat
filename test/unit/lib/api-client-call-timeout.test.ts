/**
 * `apiClient.call(method, params, { timeoutMs })`：单次调用自己的超时。
 * 用在 SSH 机器上的 `agent.start`——第一次要往远端传运行时（几十秒到一分钟），缺省 30 秒等不到
 * （2026-12-01 真机验收抓到）。没传就沿用 rpc-core 缺省 / 长任务方法的 5 分钟。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  call: vi.fn(async () => ({ ok: true })),
  subscribe: vi.fn(async () => "sub-1"),
}));

vi.mock("@dyyz1993/rpc-core", () => ({
  WebSocketTransport: class {
    connect = vi.fn(async () => {});
    close = vi.fn();
    isConnected = vi.fn(() => false);
  },
  IPCTransport: class {},
  createTypedClient: vi.fn(() => ({ call: fake.call, subscribe: fake.subscribe })),
}));

vi.mock("../../../src/mainview/lib/proxy", () => ({
  tryEnable: vi.fn(async () => false),
}));

describe("api-client per-call timeout", () => {
  let apiClient: { call: (m: string, p: unknown, o?: { timeoutMs?: number }) => Promise<unknown> };

  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("../../../src/mainview/lib/api-client");
    fake.call.mockClear();
    const mod = await import("../../../src/mainview/lib/api-client");
    apiClient = mod.apiClient as unknown as typeof apiClient;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes timeoutMs through when given and leaves the default alone otherwise", async () => {
    await apiClient.call("agent.start", { sessionId: "s1" }, { timeoutMs: 300_000 });
    expect(fake.call).toHaveBeenLastCalledWith("agent.start", { sessionId: "s1" }, { timeoutMs: 300_000 });

    await apiClient.call("agent.getState", { sessionId: "s1" });
    expect(fake.call).toHaveBeenLastCalledWith("agent.getState", { sessionId: "s1" }, undefined);
  });
});
