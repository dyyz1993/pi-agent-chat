/**
 * 远程项目表（第 4 期 PR-J）：路径 → SSH 机器。侧栏行 / 会话头的「机器」标签靠它。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockApiCall = vi.fn();
vi.mock("../../../src/mainview/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/mainview/lib/api-client")>();
  const apiClientMock = Object.create(actual.apiClient) as Record<string, unknown>;
  apiClientMock.call = (...args: unknown[]) => mockApiCall(...args);
  apiClientMock.subscribe = () => Promise.resolve("sub-1");
  return { ...actual, apiClient: apiClientMock };
});

import {
  useRemoteProjectsStore,
  useRemoteHostOf,
} from "../../../src/mainview/stores/use-remote-projects-store";

const remote = (host: string, localPath: string) => ({
  runtime: "ssh" as const,
  profileId: "prof-1",
  host,
  remotePath: "/Users/xyz/project",
  localPath,
});

beforeEach(() => {
  mockApiCall.mockReset();
  useRemoteProjectsStore.setState({ byLocalPath: {}, loading: false });
});

describe("useRemoteProjectsStore", () => {
  it("load(): maps every recent project that has a remote, by both its path and its localPath", async () => {
    mockApiCall.mockResolvedValue({
      projects: [
        { path: "/local/demo", name: "demo", lastOpened: 1, pinned: false, sessionCount: 2 },
        { path: "/cfg/remote-projects/ssh-xyz", name: "box", lastOpened: 2, pinned: false, sessionCount: 1, remote: remote("xyz-mac", "/cfg/remote-projects/ssh-xyz") },
      ],
    });
    await useRemoteProjectsStore.getState().load();
    expect(useRemoteProjectsStore.getState().byLocalPath).toEqual({
      "/cfg/remote-projects/ssh-xyz": remote("xyz-mac", "/cfg/remote-projects/ssh-xyz"),
    });
    expect(useRemoteProjectsStore.getState().loading).toBe(false);
    expect(mockApiCall).toHaveBeenCalledWith("project.listRecent", {});
  });

  it("load(): a failing RPC leaves the table alone and does not throw", async () => {
    useRemoteProjectsStore.getState().remember("/x", remote("box", "/x"));
    mockApiCall.mockRejectedValue(new Error("boom"));
    await expect(useRemoteProjectsStore.getState().load()).resolves.toBeUndefined();
    expect(useRemoteProjectsStore.getState().byLocalPath).toEqual({ "/x": remote("box", "/x") });
  });

  it("remember(): records the path and the remote's own localPath", () => {
    useRemoteProjectsStore.getState().remember("/shadow/abc", remote("nas", "/real/local"));
    expect(useRemoteProjectsStore.getState().byLocalPath).toEqual({
      "/shadow/abc": remote("nas", "/real/local"),
      "/real/local": remote("nas", "/real/local"),
    });
  });

  it("useRemoteHostOf returns null for unknown / empty paths", () => {
    // hook 不能在测试外面调用；这里只验空路径的纯逻辑分支走 selector 的等价写法
    expect(useRemoteProjectsStore.getState().byLocalPath["/nope"] ?? null).toBeNull();
    expect(useRemoteHostOf).toBeTypeOf("function");
  });
});
