/**
 * @vitest-environment happy-dom
 *
 * 工作区页签条（第 2 期 PR-E）的渲染冒烟：「对话」+「+」常在；「+」菜单分主面板 / 更多、加过的不再列；
 * 加一个页签 → 出现在条上、可关；关当前 → 回「对话」；有待处理时右侧出「待处理 N」。store 和 RPC 全部 mock。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { pending } = vi.hoisted(() => ({ pending: { count: 0 } }));

// 只换 useTranslation（真 initReactI18next 留着：PanelContent 的依赖链会 import lib/i18n）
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
  useProjectPendingCount: () => pending.count,
}));

import { WorkspaceTabs } from "../../../src/mainview/components/workspace/WorkspaceTabs";
import { useWorkspaceTabsStore } from "../../../src/mainview/stores/use-workspace-tabs-store";

describe("WorkspaceTabs", () => {
  beforeEach(() => {
    pending.count = 0;
    useWorkspaceTabsStore.setState({ tabsBySession: {}, activeBySession: {} });
  });
  afterEach(cleanup);

  it("always shows the chat tab and the add button; no tabs, no pending chip", () => {
    render(<WorkspaceTabs sessionId="s1" />);
    expect(screen.getByTestId("workspace-tab-chat").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("workspace-tab-add")).toBeTruthy();
    expect(screen.queryByTestId("workspace-pending")).toBeNull();
  });

  it("the add menu lists the primary panels first and the rest under 'more', skipping tabs already added", () => {
    useWorkspaceTabsStore.getState().openPanel("s1", "files");
    render(<WorkspaceTabs sessionId="s1" />);
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    expect(screen.getByTestId("workspace-tab-menu")).toBeTruthy();
    expect(screen.queryByTestId("workspace-tab-option-files")).toBeNull();
    expect(screen.getByTestId("workspace-tab-option-review")).toBeTruthy();
    // 没有 Bash 面板了（第 4 期 K6）：工具调用是「过程」里的一行行
    expect(screen.queryByTestId("workspace-tab-option-bash")).toBeNull();
    expect(screen.getByTestId("workspace-tab-option-hooks")).toBeTruthy();
  });

  it("adding a panel from the menu puts it on the strip, selected; closing it goes back to chat", () => {
    render(<WorkspaceTabs sessionId="s1" />);
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    fireEvent.click(screen.getByTestId("workspace-tab-option-git"));
    const git = screen.getByTestId("workspace-tab-git");
    expect(git.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("workspace-tab-chat").getAttribute("aria-selected")).toBe("false");
    expect(screen.getByTestId("workspace-tab-close-git")).toBeTruthy();

    fireEvent.click(screen.getByTestId("workspace-tab-close-git"));
    expect(screen.queryByTestId("workspace-tab-git")).toBeNull();
    expect(screen.getByTestId("workspace-tab-chat").getAttribute("aria-selected")).toBe("true");
    // 关掉的从「+」里能再加回来
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    expect(screen.getByTestId("workspace-tab-option-git")).toBeTruthy();
  });

  it("closing an inactive tab keeps the active one", () => {
    useWorkspaceTabsStore.getState().openPanel("s1", "status");
    useWorkspaceTabsStore.getState().openPanel("s1", "review");
    useWorkspaceTabsStore.getState().openPanel("s1", "status");
    render(<WorkspaceTabs sessionId="s1" />);
    // 只有当前页签带关闭钮
    expect(screen.queryByTestId("workspace-tab-close-review")).toBeNull();
    expect(screen.getByTestId("workspace-tab-close-status")).toBeTruthy();
    expect(useWorkspaceTabsStore.getState().activeOf("s1")).toBe("status");
  });

  it("shows 'Pending N' when something waits and opens the approvals panel on click", async () => {
    pending.count = 3;
    render(<WorkspaceTabs sessionId="s1" />);
    const chip = screen.getByTestId("workspace-pending");
    expect(chip.textContent).toContain("3");
    fireEvent.click(chip);
    await waitFor(() => expect(useWorkspaceTabsStore.getState().activeOf("s1")).toBe("approvals"));
    expect(screen.getByTestId("workspace-tab-approvals")).toBeTruthy();
  });

  it("renders without a session (home) without crashing", () => {
    render(<WorkspaceTabs sessionId={null} />);
    expect(screen.getByTestId("workspace-tab-chat")).toBeTruthy();
    fireEvent.click(screen.getByTestId("workspace-tab-add"));
    fireEvent.click(screen.getByTestId("workspace-tab-option-status"));
    expect(useWorkspaceTabsStore.getState().tabsBySession).toEqual({});
  });
});
