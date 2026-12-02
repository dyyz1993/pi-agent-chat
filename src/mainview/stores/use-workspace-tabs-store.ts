/**
 * 工作区页签（会话优先第 2 期 PR-E）：聊天内容区顶上一条浏览器式页签——「对话」+ 可关闭的面板页签
 * （文件 / 审查 / 审批 / Bash / Git / 自动化 / 插件 / 状态 …），从「+」加，关了从「+」恢复；面板占满内容区。
 * 页签按会话记（换会话各是各的），不持久化：刷新回到只有「对话」。
 */
import { create } from "zustand";
import type { PanelTabId } from "../layouts/types";

export type WorkspacePanelId =
  | "files"
  | "review"
  | "approvals"
  | "bash"
  | "git"
  | "automations"
  | "plugins"
  | "status"
  | "agent"
  | "resources"
  | "goal"
  | "rpc"
  | "learning"
  | "rules"
  | "hooks"
  | "snapshot"
  | "permissions";

/**
 * 插件 UI 面板的页签 id（第 4 期 PR-H）：`plugin:<扩展名>:<面板 id>`，由扩展声明（`_compat` 的
 * `registerUiPanel`）、清单来自 `use-ui-panels-store`。内置面板上面那组字面量，插件面板是动态的。
 */
export type PluginPanelId = `plugin:${string}:${string}`;
export type AnyPanelId = WorkspacePanelId | PluginPanelId;

export const PLUGIN_PANEL_PREFIX = "plugin:";

export function isPluginPanelId(id: string): id is PluginPanelId {
  return id.startsWith(PLUGIN_PANEL_PREFIX);
}

/** `plugin:<扩展名>:<面板 id>` → 两段（扩展名里不能有冒号；面板 id 里可以有） */
export function parsePluginPanelId(id: PluginPanelId): { extension: string; panelId: string } {
  const rest = id.slice(PLUGIN_PANEL_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon === -1) return { extension: rest, panelId: "" };
  return { extension: rest.slice(0, colon), panelId: rest.slice(colon + 1) };
}

/**
 * 「+」里排在前面的（用户点名的）；其余在"更多"里。
 * 没有 "bash"（用户 2026-12-02：「它没有所谓的 bash 了，它应该就是工具了」）：工具调用是「过程」里的一行行，
 * 点开看输出；后台进程也在那里。id 还留在类型里是为了老配置里持久化过的页签不至于炸。
 */
export const PRIMARY_PANELS: readonly WorkspacePanelId[] = [
  "files",
  "review",
  "approvals",
  "git",
  "automations",
  "plugins",
  "status",
];
export const MORE_PANELS: readonly WorkspacePanelId[] = [
  "agent",
  "resources",
  "goal",
  "rules",
  "hooks",
  "snapshot",
  "learning",
  "rpc",
  "permissions",
];
export const ALL_PANELS: readonly WorkspacePanelId[] = [...PRIMARY_PANELS, ...MORE_PANELS];

export type WorkspaceTab = "chat" | AnyPanelId;

/** 右栏 tab → 工作区面板（`openStatusPanel(tab)` 的老调用方——资源面板的快捷钮、Goal、Loop 段——自动落到页签上） */
export const TAB_TO_PANEL: Record<PanelTabId, WorkspacePanelId> = {
  changeReview: "review",
  git: "git",
  files: "files",
  status: "status",
  goal: "goal",
  agent: "agent",
  resources: "plugins",
  rpc: "rpc",
  learning: "learning",
  rules: "rules",
  permissions: "approvals",
  hooks: "hooks",
  snapshot: "snapshot",
};

/** 记多少个会话的页签（和别的按会话的表一样封顶，防内存无限长） */
const MAX_SESSIONS = 50;

interface PanelRequest {
  panel: WorkspacePanelId;
  nonce: number;
}

interface WorkspaceTabsState {
  tabsBySession: Record<string, AnyPanelId[]>;
  activeBySession: Record<string, WorkspaceTab>;
  /** 「文件」页签正显示着：资源管理器点文件就在页签右边预览，不再往聊天区盖 FileOverlay */
  filesPanelActive: boolean;
  setFilesPanelActive: (active: boolean) => void;
  /** 聊天视图挂着（有地方画面板）：这时 openStatusPanel(tab) 走页签，不再弹右栏 */
  hostMounted: boolean;
  setHostMounted: (mounted: boolean) => void;
  /** 别的入口（openStatusPanel 等）请求打开某个面板；MainLayout 消费 */
  panelRequest: PanelRequest | null;
  requestPanel: (panel: WorkspacePanelId) => void;
  tabsOf: (sessionId: string) => readonly AnyPanelId[];
  activeOf: (sessionId: string) => WorkspaceTab;
  /** 打开（没有就加到末尾）并激活 */
  openPanel: (sessionId: string, panel: AnyPanelId) => void;
  closePanel: (sessionId: string, panel: AnyPanelId) => void;
  activateChat: (sessionId: string) => void;
  /** 把一个面板挪到末尾（页签拖动排序用，暂时没人调） */
  movePanelToEnd: (sessionId: string, panel: AnyPanelId) => void;
}

function capSessions<T>(map: Record<string, T>): Record<string, T> {
  const keys = Object.keys(map);
  if (keys.length <= MAX_SESSIONS) return map;
  const next = { ...map };
  for (const key of keys.slice(0, keys.length - MAX_SESSIONS)) delete next[key];
  return next;
}

export const useWorkspaceTabsStore = create<WorkspaceTabsState>((set, get) => ({
  tabsBySession: {},
  activeBySession: {},
  filesPanelActive: false,
  setFilesPanelActive: (active) => set({ filesPanelActive: active }),
  hostMounted: false,
  setHostMounted: (mounted) => set({ hostMounted: mounted }),
  panelRequest: null,
  requestPanel: (panel) => set({ panelRequest: { panel, nonce: Date.now() + Math.random() } }),

  tabsOf: (sessionId) => get().tabsBySession[sessionId] ?? [],
  activeOf: (sessionId) => get().activeBySession[sessionId] ?? "chat",

  openPanel: (sessionId, panel) =>
    set((s) => {
      const prev = s.tabsBySession[sessionId] ?? [];
      const tabs = prev.includes(panel) ? prev : [...prev, panel];
      return {
        tabsBySession: capSessions({ ...s.tabsBySession, [sessionId]: tabs }),
        activeBySession: capSessions({ ...s.activeBySession, [sessionId]: panel }),
      };
    }),
  closePanel: (sessionId, panel) =>
    set((s) => {
      const prev = s.tabsBySession[sessionId] ?? [];
      if (!prev.includes(panel)) return s;
      const tabs = prev.filter((p) => p !== panel);
      const active = s.activeBySession[sessionId];
      return {
        tabsBySession: capSessions({ ...s.tabsBySession, [sessionId]: tabs }),
        // 关掉的是当前页签 → 回到「对话」
        activeBySession: capSessions({
          ...s.activeBySession,
          [sessionId]: active === panel ? "chat" : (active ?? "chat"),
        }),
      };
    }),
  activateChat: (sessionId) =>
    set((s) => ({ activeBySession: capSessions({ ...s.activeBySession, [sessionId]: "chat" }) })),
  movePanelToEnd: (sessionId, panel) =>
    set((s) => {
      const prev = s.tabsBySession[sessionId] ?? [];
      if (!prev.includes(panel)) return s;
      const tabs = [...prev.filter((p) => p !== panel), panel];
      return { tabsBySession: capSessions({ ...s.tabsBySession, [sessionId]: tabs }) };
    }),
}));
