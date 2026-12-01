/**
 * rpc-core 对同一 eventType + filter 的 subscribe 是"替换处理器"而不是追加：第二个模块订同一事件会把
 * 第一个的处理器顶掉，unsubscribe 时还会把共享的那条订阅一起拆掉（2026-12-01 首页"最近"列表自己订了
 * agent.session_status_changed，状态推送全断、未读点不亮）。api-client 记着 key，撞了至少要喊一声。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  subscribe: vi.fn(async () => "sub-1"),
  warn: vi.fn(),
}));

vi.mock("@dyyz1993/rpc-core", () => ({
  WebSocketTransport: class {
    connect = vi.fn(async () => {});
    close = vi.fn();
    isConnected = vi.fn(() => false);
  },
  IPCTransport: class {},
  createTypedClient: vi.fn(() => ({ subscribe: fake.subscribe, unsubscribe: vi.fn() })),
}));

vi.mock("../../../src/mainview/lib/proxy", () => ({
  tryEnable: vi.fn(async () => false),
}));

vi.mock("../../../src/shared/lib/logger", () => ({
  createLogger: () => ({ info: vi.fn(), warn: fake.warn, error: vi.fn(), debug: vi.fn() }),
}));

describe("api-client duplicate subscription guard", () => {
  let apiClient: import("../../../src/mainview/lib/api-client").ApiClient;

  beforeEach(async () => {
    vi.resetModules();
    // test/setup.ts globally mocks this module for every test file; the module
    // under test IS api-client, so opt out before the dynamic import.
    vi.doUnmock("../../../src/mainview/lib/api-client");
    fake.subscribe.mockClear();
    fake.warn.mockClear();
    ({ apiClient } = await import("../../../src/mainview/lib/api-client"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns when the same eventType + filter is subscribed again, not for other filters or after unsubscribe", async () => {
    const first = await apiClient.subscribe("agent.session_status_changed" as never, vi.fn() as never);
    expect(fake.warn).not.toHaveBeenCalled();

    await apiClient.subscribe("agent.session_status_changed" as never, vi.fn() as never);
    expect(fake.warn).toHaveBeenCalledTimes(1);
    expect(fake.warn.mock.calls[0]![0]).toContain("duplicate event subscription");

    // 不同 filter 是另一条订阅，不算撞
    await apiClient.subscribe("bash.event" as never, vi.fn() as never, { sessionId: "s1" });
    await apiClient.subscribe("bash.event" as never, vi.fn() as never, { sessionId: "s2" });
    expect(fake.warn).toHaveBeenCalledTimes(1);
    await apiClient.subscribe("bash.event" as never, vi.fn() as never, { sessionId: "s1" });
    expect(fake.warn).toHaveBeenCalledTimes(2);

    // 退订之后再订是正常的
    apiClient.unsubscribe(first);
    await apiClient.subscribe("agent.session_status_changed" as never, vi.fn() as never);
    expect(fake.warn).toHaveBeenCalledTimes(2);
  });
});
