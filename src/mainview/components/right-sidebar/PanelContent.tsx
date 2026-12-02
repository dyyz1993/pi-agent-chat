import {
  Activity,
  Bot,
  BookOpen,
  Camera,
  ClipboardCheck,
  FolderTree,
  GitBranch,
  KeyRound,
  ListChecks,
  MessageCircleQuestion,
  Plug,
  Repeat,
  Shield,
  Target,
  Terminal,
  Brain,
} from "lucide-react";
import type { PanelTabId } from "../../layouts/types";
import type { WorkspacePanelId } from "../../stores/use-workspace-tabs-store";
import { StatusPanel } from "../status-panel/StatusPanel";
import { TokenStatusBar } from "../chat/TokenStatusBar";
import { useEffectiveSessionId } from "../../hooks/use-effective-session-id";
import { GoalPanel } from "../goal-panel/GoalPanel";
import { ExplorerSidebar } from "../explorer/ExplorerSidebar";
import { GitPanel } from "../git/GitPanel";
import { RpcPanel } from "../rpc-panel/RpcPanel";
import { LearningPanel } from "../learning-panel/LearningPanel";
import { RulesPanel } from "../rules-panel/RulesPanel";
import { PermissionsPanel } from "../permissions-panel/PermissionsPanel";
import { HooksPanel } from "../hooks-panel/HooksPanel";
import { SnapshotPanel } from "../snapshot-panel/SnapshotPanel";
import { AgentPanel } from "../agent-panel/AgentPanel";
import { ResourcePanel } from "../resources-panel/ResourcePanel";
import { ChangeReviewPanel } from "../change-review/ChangeReviewPanel";
import { useExplorerStore } from "../../stores/use-explorer-store";

/** 右栏 13 个 tab 的图标（右栏和「+」菜单共用） */
export const PANEL_TAB_ICONS: Record<PanelTabId, React.ComponentType<{ className?: string }>> = {
  git: GitBranch,
  files: FolderTree,
  status: Activity,
  goal: Target,
  agent: Bot,
  resources: BookOpen,
  rpc: Terminal,
  learning: Brain,
  rules: Shield,
  permissions: KeyRound,
  hooks: ListChecks,
  snapshot: Camera,
  changeReview: ClipboardCheck,
};

/** 工作区面板 → 右栏 tab 的内容（没有对应物的：approvals / bash / automations / plugins 自己渲染） */
export const PANEL_TO_TAB: Partial<Record<WorkspacePanelId, PanelTabId>> = {
  files: "files",
  review: "changeReview",
  git: "git",
  status: "status",
  agent: "agent",
  resources: "resources",
  goal: "goal",
  rpc: "rpc",
  learning: "learning",
  rules: "rules",
  hooks: "hooks",
  snapshot: "snapshot",
  permissions: "permissions",
};

export const WORKSPACE_PANEL_ICONS: Record<WorkspacePanelId, React.ComponentType<{ className?: string }>> = {
  ...PANEL_TAB_ICONS,
  files: FolderTree,
  review: ClipboardCheck,
  approvals: MessageCircleQuestion,
  bash: Terminal,
  git: GitBranch,
  automations: Repeat,
  plugins: Plug,
  status: Activity,
};

/**
 * 右栏某个 tab 的内容（从 RightSidebar 的 renderContent 抽出来，工作区页签也用它——两边渲染同一套面板组件）。
 * 激活时的副作用（拉审核列表 / 列目录 / 刷 git）由各自的宿主负责。
 */
function StatusTabTokenBar() {
  const sessionId = useEffectiveSessionId();
  if (!sessionId) return null;
  return <TokenStatusBar sessionId={sessionId} />;
}

export function PanelContent({ tab }: { tab: PanelTabId }) {
  const treeNodes = useExplorerStore((s) => s.treeNodes);
  const currentPath = useExplorerStore((s) => s.currentPath);
  const selectedPath = useExplorerStore((s) => s.selectedPath);
  const editingNode = useExplorerStore((s) => s.editingNode);
  const toggleNode = useExplorerStore((s) => s.toggleNode);
  const listRootDir = useExplorerStore((s) => s.listRootDir);
  const openFile = useExplorerStore((s) => s.openFile);
  const createFile = useExplorerStore((s) => s.createFile);
  const createDir = useExplorerStore((s) => s.createDir);
  const renameNode = useExplorerStore((s) => s.renameNode);
  const deleteNode = useExplorerStore((s) => s.deleteNode);
  const startEditing = useExplorerStore((s) => s.startEditing);
  const cancelEditing = useExplorerStore((s) => s.cancelEditing);
  const importFiles = useExplorerStore((s) => s.importFiles);

  switch (tab) {
    case "git":
      return <GitPanel hideOuterShell />;
    case "files":
      return (
        <ExplorerSidebar
          treeNodes={treeNodes}
          currentPath={currentPath}
          selectedPath={selectedPath}
          editingNode={editingNode}
          onRefresh={listRootDir}
          onToggle={toggleNode}
          onOpenFile={openFile}
          onCreateFile={createFile}
          onCreateDir={createDir}
          onRenameNode={renameNode}
          onDeleteNode={deleteNode}
          onStartEditing={startEditing}
          onCancelEditing={cancelEditing}
          onImportFiles={importFiles}
          hideOuterShell
        />
      );
    case "status":
      return (
        <>
          {/* 聊天区顶上的 token 用量条挪到这里（第 4 期 K3：原型聊天区没有工具条） */}
          <StatusTabTokenBar />
          <StatusPanel />
        </>
      );
    case "goal":
      return <GoalPanel />;
    case "agent":
      return <AgentPanel />;
    case "resources":
      return <ResourcePanel />;
    case "rpc":
      return <RpcPanel />;
    case "learning":
      return <LearningPanel />;
    case "rules":
      return <RulesPanel />;
    case "permissions":
      return <PermissionsPanel />;
    case "hooks":
      return <HooksPanel />;
    case "snapshot":
      return <SnapshotPanel />;
    case "changeReview":
      return <ChangeReviewPanel />;
    default:
      return null;
  }
}
