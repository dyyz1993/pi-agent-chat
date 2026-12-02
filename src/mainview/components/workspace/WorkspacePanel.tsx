/**
 * 工作区面板宿主（会话优先第 2 期 PR-E）：页签条上激活的那个面板，占满聊天内容区。
 * 大部分面板就是右栏那套组件（PanelContent）；「审批」「Bash」「自动化」「文件」是这里拼的。
 * 激活时的副作用和右栏一样：审查 → 拉待审列表，文件 → 列根目录，Git → 刷新。
 */
import { memo, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { CircleCheck, File, Terminal } from "lucide-react";
import { BashPanel } from "../bash-panel/BashPanel";
import { FileOverlay } from "../file-preview/FileOverlay";
import { AutomationsPanel } from "../automations/AutomationsPanel";
import {
  ProjectRuntimePendingRequests,
  collectDescendantSessionIds,
  requestBelongsToActiveSessionTree,
} from "../chat/UIPendingCenter";
import { PANEL_TO_TAB, PanelContent, WORKSPACE_PANEL_ICONS } from "../right-sidebar/PanelContent";
import { PluginPanelFrame } from "./PluginPanelFrame";
import { panelPresentation } from "./panel-presentation";
import { useEffectiveSessionId } from "../../hooks/use-effective-session-id";
import { useBashStore } from "../../stores/use-bash-store";
import { useChangeReviewStore } from "../../stores/use-change-review-store";
import { useExplorerStore } from "../../stores/use-explorer-store";
import { useGitStore } from "../../stores/use-git-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useSubagentStore } from "../../stores/use-subagent-store";
import { useUiPanelsStore } from "../../stores/use-ui-panels-store";
import { useUIDialogStore } from "../../stores/use-ui-dialog-store";
import {
  isPluginPanelId,
  useWorkspaceTabsStore,
  type AnyPanelId,
} from "../../stores/use-workspace-tabs-store";

const EMPTY: unknown[] = [];
const EMPTY_PLUGIN_PANELS: Parameters<typeof panelPresentation>[1] = undefined;

export const WorkspacePanel = memo(function WorkspacePanel({ panel }: { panel: AnyPanelId }) {
  const { t } = useTranslation("sidebar");
  const activeSessionId = useEffectiveSessionId();
  const fetchPending = useChangeReviewStore((s) => s.fetchPending);
  const listRootDir = useExplorerStore((s) => s.listRootDir);
  const currentPath = useExplorerStore((s) => s.currentPath);
  const refreshAll = useGitStore((s) => s.refreshAll);
  const pluginPanels = useUiPanelsStore((s) =>
    activeSessionId ? s.panelsBySession[activeSessionId] : undefined,
  );
  const { Icon, label } = panelPresentation(panel, pluginPanels ?? EMPTY_PLUGIN_PANELS, t, WORKSPACE_PANEL_ICONS);
  const isPlugin = isPluginPanelId(panel);

  useEffect(() => {
    if (panel === "review" && activeSessionId) void fetchPending(activeSessionId);
    if (panel === "files") void listRootDir();
    if (panel === "git" && currentPath) void refreshAll(currentPath);
  }, [panel, activeSessionId, fetchPending, listRootDir, refreshAll, currentPath]);

  // 「文件」页签显示期间，资源管理器点文件不往聊天区盖 overlay（预览画在右边）
  useEffect(() => {
    if (panel !== "files") return;
    useWorkspaceTabsStore.getState().setFilesPanelActive(true);
    return () => useWorkspaceTabsStore.getState().setFilesPanelActive(false);
  }, [panel]);

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-bg-primary"
      data-testid={`workspace-panel-${panel}`}
    >
      {/* 原型 v7 的面板没有自己的标题行——页签就是标题（第 4 期 K5）；只有插件面板留一行说明是哪个扩展的 */}
      {isPlugin && (
        <div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border-primary bg-bg-secondary px-3 text-xs text-text-tertiary">
          <Icon className="h-3.5 w-3.5" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <span className="shrink-0 rounded-full border border-border-secondary px-2 py-0.5 text-xs">
            {t("workspace.pluginPanelBadge")}
          </span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        {isPlugin ? (
          <PluginPanelFrame sessionId={activeSessionId} panelId={panel} />
        ) : panel === "approvals" ? (
          <ApprovalsPanel activeSessionId={activeSessionId} />
        ) : panel === "bash" ? (
          <BashPanelHost activeSessionId={activeSessionId} />
        ) : panel === "automations" ? (
          <div className="h-full overflow-y-auto">
            <AutomationsPanel carrierSessionId={activeSessionId} />
          </div>
        ) : panel === "files" ? (
          <FilesPanel />
        ) : (
          <div className="h-full overflow-y-auto">
            {/* 「插件」暂时复用「资源」面板（扩展 / Agents / Skills / MCP 一览）；独立面板第 3 期做 */}
            <PanelContent tab={panel === "plugins" ? "resources" : (PANEL_TO_TAB[panel] ?? "status")} />
          </div>
        )}
      </div>
    </div>
  );
});

/** 当前会话（含子任务）还没处理的交互请求数 */
function useSessionPendingCount(activeSessionId: string | null): number {
  const pending = useUIDialogStore((s) => s.pending);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject ?? {});
  const subsessionsByParent = useSubagentStore((s) => s.subsessionsByParent ?? {});
  return useMemo(() => {
    if (!activeSessionId) return 0;
    const tree = collectDescendantSessionIds(activeSessionId, sessionsByProject, subsessionsByParent);
    return pending.filter((req) =>
      requestBelongsToActiveSessionTree(req, activeSessionId, tree),
    ).length;
  }, [pending, activeSessionId, sessionsByProject, subsessionsByParent]);
}

/** 审批：当前会话（含子任务）等你处理的东西；没有就是一句空状态 */
function ApprovalsPanel({ activeSessionId }: { activeSessionId: string | null }) {
  const { t } = useTranslation("sidebar");
  const count = useSessionPendingCount(activeSessionId);
  return (
    <div className="h-full overflow-y-auto" data-testid="workspace-panel-approvals-body">
      <ProjectRuntimePendingRequests activeSessionId={activeSessionId} placement="inline" />
      {count === 0 && (
        // 原型 .empty-pane：对勾图标 + 一句话
        <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-[13px] text-text-tertiary">
          <CircleCheck className="h-6 w-6" />
          <span>{t("workspace.emptyApprovals")}</span>
        </div>
      )}
    </div>
  );
}

function BashPanelHost({ activeSessionId }: { activeSessionId: string | null }) {
  const { t } = useTranslation("sidebar");
  const processesBySession = useBashStore((s) => s.processesBySession);
  const processes = activeSessionId ? (processesBySession[activeSessionId] ?? EMPTY) : EMPTY;
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      {processes.length > 0 ? (
        <BashPanel />
      ) : (
        <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-[13px] text-text-tertiary">
          <Terminal className="h-5 w-5" />
          <span>{t("workspace.emptyBash")}</span>
        </div>
      )}
    </div>
  );
}

/** 文件：左边文件树、右边预览（点文件在右边看，不盖聊天区） */
function FilesPanel() {
  const { t } = useTranslation("sidebar");
  const filePreview = useExplorerStore((s) => s.filePreview);
  const loadingFile = useExplorerStore((s) => s.loadingFile);
  const saveFileContent = useExplorerStore((s) => s.saveFileContent);
  const setFileEditable = useExplorerStore((s) => s.setFileEditable);
  const currentPath = useExplorerStore((s) => s.currentPath);
  return (
    <div className="flex h-full min-h-0" data-testid="workspace-panel-files-body">
      {/* 原型 .panelview .tree-pane：270 宽、bg-secondary、内边距 8 */}
      <div className="w-[270px] shrink-0 overflow-y-auto border-r border-border-primary bg-bg-secondary p-2">
        <PanelContent tab="files" />
      </div>
      <div className="min-w-0 flex-1 overflow-hidden">
        {filePreview ? (
          <FileOverlay
            preview={filePreview}
            loading={loadingFile}
            onClose={() => useExplorerStore.getState().closePreview()}
            onSave={async (content) => {
              if (filePreview.path) await saveFileContent(filePreview.path, content);
            }}
            onToggleEdit={setFileEditable}
            embedded
          />
        ) : (
          // 原型 .empty-pane：图标 + 一句话 + 等宽路径
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-text-tertiary">
            <File className="h-5 w-5" />
            <span>{t("workspace.emptyFiles")}</span>
            {currentPath && <span className="max-w-full truncate font-mono text-xs">{currentPath}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
