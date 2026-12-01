/**
 * @vitest-environment happy-dom
 *
 * 插件 UI 面板在前端的渲染冒烟（第 4 期 PR-H）：「+」菜单里的「插件面板」组 → 加成页签 → WorkspacePanel
 * 画沙箱 iframe（没有 allow-same-origin）→ 父窗口这头的 postMessage 桥（ready → init；call → agent.callUiPanel → result）。
 * store 是真的（use-ui-panels-store / use-workspace-tabs-store），只 mock RPC。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: (ns?: string | string[]) => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.includes(":")
        ? key
        : `${Array.isArray(ns) ? ns[0] : (ns ?? "common")}:${key}${vars ? `:${JSON.stringify(vars)}` : ""}`,
  }),
}));

vi.mock("../../../src/mainview/components/chat/UIPendingCenter", () => ({
  useProjectPendingCount: () => 0,
}));

const mockApiCall = vi.fn();
const mockApiSubscribe = vi.fn();
vi.mock("../../../src/mainview/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/mainview/lib/api-client")>();
  // 保留原型上的方法（use-session-store 在 import 时就调 onReconnect），只换 call / subscribe
  const apiClientMock = Object.create(actual.apiClient) as Record<string, unknown>;
  apiClientMock.call = (...args: unknown[]) => mockApiCall(...args);
  apiClientMock.subscribe = (...args: unknown[]) => mockApiSubscribe(...args);
  return { ...actual, apiClient: apiClientMock };
});

import { WorkspacePanel } from "../../../src/mainview/components/workspace/WorkspacePanel";
import { WorkspaceTabs } from "../../../src/mainview/components/workspace/WorkspaceTabs";
import { PANEL_MESSAGE_MARK } from "../../../src/mainview/lib/plugin-panel-runtime";
import { useSessionStore } from "../../../src/mainview/stores/use-session-store";
import { useUiPanelsStore, resetUiPanelEventSubscriptionForTests } from "../../../src/mainview/stores/use-ui-panels-store";
import { isPluginPanelId, parsePluginPanelId, useWorkspaceTabsStore } from "../../../src/mainview/stores/use-workspace-tabs-store";

const PANEL = {
  id: "plugin:demo:board",
  extension: "demo",
  panelId: "board",
  title: "Demo board",
  icon: "sparkles",
  html: "<!doctype html><html><head></head><body><h1>Demo</h1><script>window.panelRan = true</script></body></html>",
};

beforeEach(() => {
  mockApiCall.mockReset();
  mockApiSubscribe.mockReset();
  mockApiCall.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "ui-panels.list") return { panels: params.sessionId === "s1" ? [PANEL] : [] };
    if (method === "ui-panels.call") {
      if (params.method === "boom") return { ok: false, error: "demo failure" };
      return { ok: true, result: { echoed: (params.params as { text?: string }).text } };
    }
    return {};
  });
  mockApiSubscribe.mockResolvedValue("sub-1");
  resetUiPanelEventSubscriptionForTests();
  useUiPanelsStore.setState({ panelsBySession: {}, loadingBySession: {} });
  useWorkspaceTabsStore.setState({ tabsBySession: {}, activeBySession: {} });
  useSessionStore.setState({ activeSessionId: "s1" });
});
afterEach(cleanup);

describe("plugin panel ids", () => {
  it("recognises and parses plugin ids", () => {
    expect(isPluginPanelId("plugin:demo:board")).toBe(true);
    expect(isPluginPanelId("files")).toBe(false);
    expect(parsePluginPanelId("plugin:demo:board")).toEqual({ extension: "demo", panelId: "board" });
    expect(parsePluginPanelId("plugin:demo:with:colons")).toEqual({ extension: "demo", panelId: "with:colons" });
    expect(parsePluginPanelId("plugin:noid")).toEqual({ extension: "noid", panelId: "" });
  });
});

describe("WorkspaceTabs + plugin panels", () => {
  it("lists the session's plugin panels under their own group, adds them as tabs, and brings them back after closing", async () => {
    render(<WorkspaceTabs sessionId="s1" />);
    await waitFor(() => expect(useUiPanelsStore.getState().panelsBySession.s1).toHaveLength(1));
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    const option = await screen.findByTestId("workspace-tab-option-plugin-demo-board");
    expect(option.getAttribute("data-kind")).toBe("plugin");
    expect(option.textContent).toContain("Demo board");
    expect(option.textContent).toContain("demo");
    expect(screen.getByTestId("workspace-tab-option-files").getAttribute("data-kind")).toBe("builtin");

    fireEvent.click(option);
    const tab = screen.getByTestId("workspace-tab-plugin:demo:board");
    expect(tab.getAttribute("data-kind")).toBe("plugin");
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.textContent).toContain("Demo board");
    expect(useWorkspaceTabsStore.getState().activeOf("s1")).toBe("plugin:demo:board");
    // 加过的不再列（查完把菜单收起来，别影响后面）
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    expect(screen.queryByTestId("workspace-tab-option-plugin-demo-board")).toBeNull();
    fireEvent.click(screen.getByTestId("workspace-tab-add"));

    fireEvent.click(screen.getByTestId("workspace-tab-close-plugin:demo:board"));
    expect(useWorkspaceTabsStore.getState().activeOf("s1")).toBe("chat");
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    expect(screen.getByTestId("workspace-tab-option-plugin-demo-board")).toBeTruthy();
  });

  it("reloads the panel list when the add menu opens (panels appear once the agent is up)", async () => {
    let panels: unknown[] = [];
    mockApiCall.mockImplementation(async (method: string) =>
      method === "ui-panels.list" ? { panels } : {},
    );
    render(<WorkspaceTabs sessionId="s1" />);
    await waitFor(() => expect(mockApiCall.mock.calls.some((c) => c[0] === "ui-panels.list")).toBe(true));
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    expect(screen.queryByTestId("workspace-tab-option-plugin-demo-board")).toBeNull();

    panels = [PANEL];
    fireEvent.click(screen.getByTestId("workspace-tab-add")); // 关
    fireEvent.click(screen.getByTestId("workspace-tab-add")); // 开 → 再拉一次
    await screen.findByTestId("workspace-tab-option-plugin-demo-board");
  });
});

describe("WorkspacePanel + PluginPanelFrame", () => {
  it("renders a sandboxed iframe (no same-origin) with the runtime injected before the panel's own html", async () => {
    useUiPanelsStore.setState({ panelsBySession: { s1: [PANEL] } });
    useWorkspaceTabsStore.getState().openPanel("s1", "plugin:demo:board");
    render(<WorkspacePanel panel={"plugin:demo:board"} />);
    const frame = await screen.findByTestId("plugin-panel-frame");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcdoc.indexOf("<script>(function")).toBeLessThan(srcdoc.indexOf("<script>window.panelRan"));
    expect(srcdoc).toContain("<h1>Demo</h1>");
    expect(screen.getByTestId("workspace-panel-plugin:demo:board").textContent).toContain("Demo board");
  });

  it("bridges postMessage: ready → init with context; call → agent.callUiPanel → result; events from the extension → event", async () => {
    useUiPanelsStore.setState({ panelsBySession: { s1: [PANEL] } });
    document.documentElement.classList.add("dark");
    try {
      render(<WorkspacePanel panel={"plugin:demo:board"} />);
      const frame = (await screen.findByTestId("plugin-panel-frame")) as HTMLIFrameElement;
      const postMessage = vi.fn();
      Object.defineProperty(frame, "contentWindow", { value: { postMessage }, configurable: true });

      // 别的窗口发来的同形消息一律忽略
      fireEvent(window, new MessageEvent("message", { source: {} as Window, data: { [PANEL_MESSAGE_MARK]: 1, type: "ready" } }));
      expect(postMessage).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", { source: frame.contentWindow, data: { [PANEL_MESSAGE_MARK]: 1, type: "ready" } }),
        );
      });
      expect(postMessage).toHaveBeenCalledTimes(1);
      const init = postMessage.mock.calls[0][0] as { type: string; context: Record<string, unknown> };
      expect(init[PANEL_MESSAGE_MARK]).toBe(1);
      expect(init.type).toBe("init");
      expect(init.context).toMatchObject({ panelId: "plugin:demo:board", extension: "demo", sessionId: "s1", theme: "dark" });

      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: frame.contentWindow,
            data: { [PANEL_MESSAGE_MARK]: 1, type: "call", id: 7, method: "echo", params: { text: "hi" } },
          }),
        );
      });
      await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
      expect(mockApiCall.mock.calls.find((c) => c[0] === "ui-panels.call")?.[1]).toEqual({
        sessionId: "s1",
        panelId: "plugin:demo:board",
        method: "echo",
        params: { text: "hi" },
        timeoutMs: undefined,
      });
      expect(postMessage.mock.calls[1][0]).toEqual({
        [PANEL_MESSAGE_MARK]: 1,
        type: "result",
        id: 7,
        ok: true,
        result: { echoed: "hi" },
      });

      // 扩展拒绝的也回 result（ok:false），面板里的 promise 才会 reject
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: frame.contentWindow,
            data: { [PANEL_MESSAGE_MARK]: 1, type: "call", id: 8, method: "boom" },
          }),
        );
      });
      await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(3));
      expect(postMessage.mock.calls[2][0]).toEqual({
        [PANEL_MESSAGE_MARK]: 1,
        type: "result",
        id: 8,
        ok: false,
        error: "demo failure",
      });
    } finally {
      document.documentElement.classList.remove("dark");
    }
  });

  it("shows a loading state while the panel list is unknown", () => {
    render(<WorkspacePanel panel={"plugin:demo:board"} />);
    expect(screen.getByTestId("plugin-panel-loading")).toBeTruthy();
    expect(screen.queryByTestId("plugin-panel-frame")).toBeNull();
  });
});
