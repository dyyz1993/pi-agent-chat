export type Breakpoint = "mobile" | "tablet" | "desktop" | "wide";

export type PanelVisibility = "pinned" | "visible" | "hidden";

export type PanelTabId =
  | "changeReview"
  | "git"
  | "files"
  | "status"
  | "goal"
  | "agent"
  | "resources"
  | "rpc"
  | "learning"
  | "rules"
  | "permissions"
  | "hooks"
  | "snapshot";

export interface PanelTab {
  id: PanelTabId;
  label: string;
}

export const PANEL_TABS: PanelTab[] = [
  { id: "changeReview", label: "审核" },
  { id: "git", label: "Git" },
  { id: "files", label: "文件" },
  // 顶部 tab 条是横向滚动、滚动条隐藏的：1440 宽只放得下前 5 个，所以「资源」要排在前面才找得到
  { id: "resources", label: "资源" },
  { id: "status", label: "状态" },
  { id: "goal", label: "Goal" },
  { id: "agent", label: "Agent" },
  { id: "rpc", label: "RPC" },
  { id: "learning", label: "Learning" },
  { id: "rules", label: "Rules" },
  { id: "permissions", label: "Permissions" },
  { id: "hooks", label: "Hooks" },
  { id: "snapshot", label: "快照" },
];
