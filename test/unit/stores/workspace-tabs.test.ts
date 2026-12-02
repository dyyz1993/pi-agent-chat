/**
 * 工作区页签（第 2 期 PR-E）：按会话记的页签 / 激活态；openStatusPanel(tab) 在聊天视图里落到页签上。
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  ALL_PANELS,
  MORE_PANELS,
  PRIMARY_PANELS,
  TAB_TO_PANEL,
  useWorkspaceTabsStore,
} from "../../../src/mainview/stores/use-workspace-tabs-store";
import { useLayoutStore } from "../../../src/mainview/layouts/use-layout-store";
import { PANEL_TABS } from "../../../src/mainview/layouts/types";

describe("useWorkspaceTabsStore", () => {
  beforeEach(() => {
    useWorkspaceTabsStore.setState({
      tabsBySession: {},
      activeBySession: {},
      hostMounted: false,
      panelRequest: null,
      filesPanelActive: false,
    });
    useLayoutStore.setState({ statusPanel: "hidden", activePanelTab: "status", breakpoint: "desktop" });
  });

  it("opens a panel (adding it once) and closes back to chat when the active one is closed", () => {
    const s = useWorkspaceTabsStore.getState();
    s.openPanel("a", "files");
    s.openPanel("a", "git");
    s.openPanel("a", "files");
    expect(useWorkspaceTabsStore.getState().tabsOf("a")).toEqual(["files", "git"]);
    expect(useWorkspaceTabsStore.getState().activeOf("a")).toBe("files");

    useWorkspaceTabsStore.getState().closePanel("a", "files");
    expect(useWorkspaceTabsStore.getState().tabsOf("a")).toEqual(["git"]);
    expect(useWorkspaceTabsStore.getState().activeOf("a")).toBe("chat");

    // 关的不是当前页签：激活态不变
    useWorkspaceTabsStore.getState().openPanel("a", "status");
    useWorkspaceTabsStore.getState().closePanel("a", "git");
    expect(useWorkspaceTabsStore.getState().activeOf("a")).toBe("status");
  });

  it("keeps tabs per session", () => {
    useWorkspaceTabsStore.getState().openPanel("a", "bash");
    expect(useWorkspaceTabsStore.getState().tabsOf("b")).toEqual([]);
    expect(useWorkspaceTabsStore.getState().activeOf("b")).toBe("chat");
    useWorkspaceTabsStore.getState().openPanel("b", "bash");
    useWorkspaceTabsStore.getState().activateChat("a");
    expect(useWorkspaceTabsStore.getState().activeOf("a")).toBe("chat");
    expect(useWorkspaceTabsStore.getState().tabsOf("a")).toEqual(["bash"]);
  });

  it("caps how many sessions it remembers", () => {
    for (let i = 0; i < 60; i++) useWorkspaceTabsStore.getState().openPanel(`s${i}`, "status");
    expect(Object.keys(useWorkspaceTabsStore.getState().tabsBySession).length).toBe(50);
    expect(Object.keys(useWorkspaceTabsStore.getState().activeBySession).length).toBe(50);
  });

  // 第 4 期 K6：没有 Bash 面板了（工具调用是「过程」里的一行行），primary 剩 7 个
  it("exposes the 7 primary panels plus the rest, and maps every right-sidebar tab onto a panel", () => {
    expect(PRIMARY_PANELS).toEqual([
      "files",
      "review",
      "approvals",
      "git",
      "automations",
      "plugins",
      "status",
    ]);
    expect(new Set(ALL_PANELS).size).toBe(ALL_PANELS.length);
    expect(MORE_PANELS.every((p) => !PRIMARY_PANELS.includes(p))).toBe(true);
    for (const tab of PANEL_TABS) {
      expect(ALL_PANELS).toContain(TAB_TO_PANEL[tab.id]);
    }
  });
});

describe("openStatusPanel with the workspace host mounted", () => {
  beforeEach(() => {
    useWorkspaceTabsStore.setState({ tabsBySession: {}, activeBySession: {}, hostMounted: true, panelRequest: null });
    useLayoutStore.setState({ statusPanel: "hidden", activePanelTab: "status", breakpoint: "desktop" });
  });

  it("routes to the workspace tab and leaves the hidden right sidebar hidden", () => {
    useLayoutStore.getState().openStatusPanel("changeReview");
    const request = useWorkspaceTabsStore.getState().panelRequest;
    expect(request?.panel).toBe("review");
    expect(useLayoutStore.getState().statusPanel).toBe("hidden");
  });

  it("still switches the right sidebar tab when the sidebar is already open", () => {
    useLayoutStore.setState({ statusPanel: "pinned", activePanelTab: "status" });
    useLayoutStore.getState().openStatusPanel("git");
    expect(useWorkspaceTabsStore.getState().panelRequest?.panel).toBe("git");
    expect(useLayoutStore.getState().statusPanel).toBe("pinned");
    expect(useLayoutStore.getState().activePanelTab).toBe("git");
  });

  it("without a tab it just shows the sidebar as before", () => {
    useLayoutStore.getState().openStatusPanel();
    expect(useWorkspaceTabsStore.getState().panelRequest).toBeNull();
    expect(useLayoutStore.getState().statusPanel).toBe("visible");
  });
});
