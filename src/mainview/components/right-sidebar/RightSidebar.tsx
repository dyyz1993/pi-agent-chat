import {
  PanelRight,
  PanelRightClose,
  GitBranch,
  FolderTree,
  Terminal,
  Brain,
  Shield,
  Camera,
  Bot,
  ListChecks,
  ClipboardCheck,
  KeyRound,
  Target,
  BookOpen,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { PANEL_TABS, type PanelTabId } from "../../layouts/types";
import { StatusPanel } from "../status-panel/StatusPanel";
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
import { useProjectPendingCount } from "../chat/UIPendingCenter";
import { PanelPinButton } from "../primitives/PanelPinButton";
import { useChangeReviewStore } from "../../stores/use-change-review-store";
import { useExplorerStore } from "../../stores/use-explorer-store";
import { useGitStore } from "../../stores/use-git-store";
import { useEffectiveSessionId } from "../../hooks/use-effective-session-id";
import { useEffectiveSessionResourceSync } from "../../hooks/use-effective-session-resource-sync";
import { useCapabilityStore } from "../../stores/use-capability-store";
import { PANEL_TAB_CHANNEL } from "../../../shared/agent/ion-backend/capability";
import { useEffect, useRef } from "react";

const TAB_ICONS: Record<PanelTabId, React.ComponentType<{ className?: string }>> = {
  git: GitBranch,
  files: FolderTree,
  status: Target,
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

interface RightSidebarProps {
  width: number;
  overlay: boolean;
  className?: string;
}

export function RightSidebar({ width, overlay, className }: RightSidebarProps) {
  const { t } = useTranslation("sidebar");
  useEffectiveSessionResourceSync();
  const statusPanel = useLayoutStore((s) => s.statusPanel);
  const toggleStatus = useLayoutStore((s) => s.toggleStatus);
  const activePanelTab = useLayoutStore((s) => s.activePanelTab);
  const setActivePanelTab = useLayoutStore((s) => s.setActivePanelTab);
  const listRootDir = useExplorerStore((s) => s.listRootDir);

  const currentPath = useExplorerStore((s) => s.currentPath);

  const treeNodes = useExplorerStore((s) => s.treeNodes);
  const selectedPath = useExplorerStore((s) => s.selectedPath);
  const editingNode = useExplorerStore((s) => s.editingNode);
  const toggleNode = useExplorerStore((s) => s.toggleNode);
  const openFile = useExplorerStore((s) => s.openFile);
  const createFile = useExplorerStore((s) => s.createFile);
  const createDir = useExplorerStore((s) => s.createDir);
  const renameNode = useExplorerStore((s) => s.renameNode);
  const deleteNode = useExplorerStore((s) => s.deleteNode);
  const startEditing = useExplorerStore((s) => s.startEditing);
  const cancelEditing = useExplorerStore((s) => s.cancelEditing);
  const importFiles = useExplorerStore((s) => s.importFiles);

  const isPinned = statusPanel === "pinned";
  const pendingChanges = useChangeReviewStore((s) => s.changes);
  const pendingCount = pendingChanges.filter((c) => c.status === "pending").length;
  const runtimePendingCount = useProjectPendingCount();
  const hideStatus = useLayoutStore((s) => s.hideStatus);
  const refreshAll = useGitStore((s) => s.refreshAll);
  const prevPanelVisible = useRef(statusPanel !== "hidden");
  const activeSessionId = useEffectiveSessionId();

  // 壳模式：插件面板"有则显示、无则消失"（pi 后端恒全有，行为不变）
  const fetchCapabilities = useCapabilityStore((s) => s.fetchCapabilities);
  const isChannelAvailable = useCapabilityStore((s) => s.isChannelAvailable);
  useEffect(() => {
    void fetchCapabilities(activeSessionId);
  }, [activeSessionId, fetchCapabilities]);
  const visiblePanelTabs = PANEL_TABS.filter(
    (tab) => !PANEL_TAB_CHANNEL[tab.id] || isChannelAvailable(PANEL_TAB_CHANNEL[tab.id]),
  );
  const fetchPending = useChangeReviewStore((s) => s.fetchPending);

  useEffect(() => {
    if (activeSessionId && activePanelTab === "changeReview") {
      fetchPending(activeSessionId);
    }
  }, [activeSessionId, activePanelTab, fetchPending]);

  useEffect(() => {
    if (activePanelTab === "files") {
      listRootDir();
    }
  }, [activePanelTab, listRootDir]);

  useEffect(() => {
    if (activePanelTab === "git" && currentPath) {
      refreshAll(currentPath);
    }
  }, [activePanelTab, refreshAll, currentPath]);

  useEffect(() => {
    const isVisible = statusPanel !== "hidden";
    if (isVisible && !prevPanelVisible.current) {
      if (activePanelTab === "git" && currentPath) {
        refreshAll(currentPath);
      } else if (activePanelTab === "files") {
        listRootDir();
      }
    }
    prevPanelVisible.current = isVisible;
  }, [statusPanel, activePanelTab, currentPath, listRootDir]);

  function renderContent() {
    switch (activePanelTab) {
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
        return <StatusPanel />;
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

  const isIconBar = width <= 48;

  if (isIconBar) {
    return (
      <div
        data-testid="right-sidebar"
        className="flex flex-col items-center bg-bg-secondary border-l border-border-primary overflow-hidden z-20 pt-1"
        style={{ width }}
        onClick={(e) => e.stopPropagation()}
      >
        {visiblePanelTabs.map((tab: { id: PanelTabId; label: string }) => {
          const Icon = TAB_ICONS[tab.id];
          return (
            <button
              key={tab.id}
              onClick={(e) => {
                e.stopPropagation();
                setActivePanelTab(tab.id);
              }}
              className={`relative w-10 h-10 flex items-center justify-center rounded transition-colors ${
                activePanelTab === tab.id
                  ? "text-accent bg-accent/10"
                  : "text-text-tertiary hover:text-text-primary hover:bg-surface-hover"
              }`}
              title={tab.label}
            >
              <Icon className="w-4 h-4" />
              {tab.id === "changeReview" && pendingCount > 0 && (
                <span className="absolute -top-1 -right-1 bg-status-warning text-status-warning-foreground text-[9px] min-w-[16px] h-[16px] flex items-center justify-center rounded-full font-bold">
                  {pendingCount > 9 ? "9+" : pendingCount}
                </span>
              )}
              {tab.id === "permissions" && runtimePendingCount > 0 && (
                <span className="absolute -top-1 -right-1 bg-status-error text-white text-[9px] min-w-[16px] h-[16px] flex items-center justify-center rounded-full font-bold">
                  {runtimePendingCount > 9 ? "9+" : runtimePendingCount}
                </span>
              )}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div
      data-testid="right-sidebar"
      className={`flex flex-col bg-bg-secondary border-l border-border-primary overflow-hidden z-20 ${
        overlay ? "animate-slide-in-right shadow-xl shadow-black/10 dark:shadow-black/30" : ""
      }${className ? ` ${className}` : ""}`}
      style={overlay ? { position: "absolute", right: 0, top: 0, bottom: 0, width } : { width }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center border-b border-border-primary shrink-0 bg-bg-secondary">
        <div className="flex items-center gap-0.5 shrink-0 pl-1">
          {overlay ? (
            <button
              onClick={(e) => {
                e.stopPropagation();
                hideStatus();
              }}
              className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors"
              title={t("closePanel")}
            >
              <PanelRight className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              onClick={(e) => {
                e.stopPropagation();
                hideStatus();
              }}
              className="p-1.5 rounded-md hover:bg-surface-hover text-text-tertiary hover:text-text-primary transition-colors max-sm:hidden"
              title={t("closePanel")}
            >
              <PanelRightClose className="w-3.5 h-3.5" />
            </button>
          )}
          <PanelPinButton isPinned={isPinned} onToggle={toggleStatus} />
        </div>
        <div className="flex items-center overflow-x-auto scrollbar-none flex-1">
          {visiblePanelTabs.map((tab: { id: PanelTabId; label: string }) => (
            <button
              key={tab.id}
              onClick={(e) => {
                e.stopPropagation();
                setActivePanelTab(tab.id);
              }}
              className={`px-2.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                activePanelTab === tab.id
                  ? "text-accent border-accent"
                  : "text-text-tertiary border-transparent hover:text-text-primary hover:bg-surface-hover/60"
              }`}
            >
              {tab.label}
              {tab.id === "changeReview" && pendingCount > 0 && (
                <span className="bg-status-warning/20 text-status-warning text-[10px] px-1.5 py-0.5 rounded-full font-medium ml-1">
                  {pendingCount}
                </span>
              )}
              {tab.id === "permissions" && runtimePendingCount > 0 && (
                <span className="bg-status-error/15 text-status-error text-[10px] px-1.5 py-0.5 rounded-full font-medium ml-1">
                  {runtimePendingCount}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto overflow-x-hidden">{renderContent()}</div>
    </div>
  );
}
