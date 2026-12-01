/**
 * @vitest-environment happy-dom
 *
 * useRecentSessions：删除后的"挡掉过期扫描"（markSessionDeleted / isSessionDeleted）+ 扫描状态不覆盖实时"在跑"。
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "../../../src/shared/modules/project";

const mockApiCall = vi.fn();

vi.mock("../../../src/mainview/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/mainview/lib/api-client")>();
  return {
    ...actual,
    apiClient: {
      call: (...args: unknown[]) => mockApiCall(...args),
      subscribe: vi.fn(async () => "sub-1"),
      unsubscribe: vi.fn(),
      // 真 use-session-store 在模块初始化时会注册重连回调
      onReconnect: vi.fn(),
    },
  };
});

import {
  isSessionDeleted,
  markSessionDeleted,
  useRecentSessions,
} from "../../../src/mainview/hooks/useRecentSessions";
import { apiClient } from "../../../src/mainview/lib/api-client";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";

function session(id: string): SessionMeta {
  return {
    sessionId: id,
    name: id,
    sessionPath: `/tmp/${id}.jsonl`,
    projectPath: "/p",
    parentSessionPath: null,
    delegateParentSessionId: null,
    delegateType: null,
    messageCount: 1,
    firstMessage: "",
    createdAt: 1,
    updatedAt: 1,
    status: "idle",
  };
}

describe("useRecentSessions", () => {
  beforeEach(() => {
    mockApiCall.mockReset();
    useSessionStore.setState({ sessionStatusMap: {} });
  });
  afterEach(() => {
    // 前面用例的 hook 实例不卸载会留着旁听者，推送一来全部一起重拉（扫描次数就对不上了）
    cleanup();
    vi.useRealTimers();
  });

  it("hides a locally deleted session from the next (stale) scan and forgets it once the server dropped it", async () => {
    let serverSessions = [session("a"), session("b")];
    mockApiCall.mockImplementation(async (method: string) => {
      if (method === "project.getHomeDir") return { dir: "/home/x" };
      if (method === "project.scanRecentSessions") {
        return { sessions: serverSessions, statuses: [], truncated: false };
      }
      return {};
    });
    const { result } = renderHook(() => useRecentSessions());
    await waitFor(() =>
      expect(result.current.sessions.map((s) => s.sessionId)).toEqual(["a", "b"]),
    );

    // 删 a：store 先删，服务端文件还没删——紧接着的扫描仍返回 a，但列表里不能再有它
    act(() => {
      markSessionDeleted("a");
    });
    expect(isSessionDeleted("a")).toBe(true);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.sessions.map((s) => s.sessionId)).toEqual(["b"]);

    // 服务端删掉了：下一次扫描不再返回 a → 从集合里移出（以后同名 id 不会被误挡）
    serverSessions = [session("b")];
    await act(async () => {
      await result.current.refresh();
    });
    expect(isSessionDeleted("a")).toBe(false);
    expect(result.current.sessions.map((s) => s.sessionId)).toEqual(["b"]);
  });

  it("never lets a scanned status override a live streaming entry", async () => {
    useSessionStore.setState({ sessionStatusMap: { run: "streaming" } });
    mockApiCall.mockImplementation(async (method: string) => {
      if (method === "project.getHomeDir") return { dir: "/home/x" };
      if (method === "project.scanRecentSessions") {
        return {
          sessions: [session("run"), session("done")],
          statuses: [
            { sessionId: "run", status: "idle" },
            { sessionId: "done", status: "permission" },
          ],
          truncated: false,
        };
      }
      return {};
    });
    const { result } = renderHook(() => useRecentSessions());
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));
    expect(useSessionStore.getState().sessionStatusMap.run).toBe("streaming");
    expect(useSessionStore.getState().sessionStatusMap.done).toBe("permission");
  });

  it("listens to the status push through the shared subscription and never subscribes on its own", async () => {
    // rpc-core 对同一 eventType + filter 的 subscribe 是"替换处理器"：hook 自己订一次会把
    // setupProjectStatusSubscription 的处理器顶掉、unmount 时还会把共享订阅拆掉（未读点因此不亮，2026-12-01 CI）
    let serverSessions = [session("a")];
    mockApiCall.mockImplementation(async (method: string) => {
      if (method === "project.getHomeDir") return { dir: "/home/x" };
      if (method === "project.scanRecentSessions") {
        return { sessions: serverSessions, statuses: [], truncated: false };
      }
      return {};
    });
    const { result, unmount } = renderHook(() => useRecentSessions());
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    const statusCalls = vi.mocked(apiClient.subscribe).mock.calls.filter(
      (c) => c[0] === "agent.session_status_changed",
    );
    expect(statusCalls).toHaveLength(1);
    const push = statusCalls[0]![1] as (payload: unknown) => void;

    const scans = () =>
      mockApiCall.mock.calls.filter((c) => c[0] === "project.scanRecentSessions").length;
    const before = scans();
    serverSessions = [session("a"), session("b")];
    act(() => {
      push({ sessionId: "b", projectPath: "/p", status: "streaming" });
    });
    // 去抖 400ms 后重拉：新会话出现在"最近"里（只有本实例在听 → 恰好多拉一次）
    await waitFor(
      () => expect(result.current.sessions.map((s) => s.sessionId)).toEqual(["a", "b"]),
      { timeout: 3_000 },
    );
    expect(scans()).toBe(before + 1);

    unmount();
    expect(vi.mocked(apiClient.unsubscribe)).not.toHaveBeenCalled();
  });
});
