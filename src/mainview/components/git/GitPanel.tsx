import { memo, useEffect, useCallback, useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  GitBranch,
  RefreshCw,
  FileQuestion,
  Plus,
  ChevronRight,
  ChevronDown,
  Eye,
  FileText,
  Copy,
  Upload,
  Download,
  ChevronUp,
  ChevronDown as BranchChevron,
  Check,
  FolderTree,
} from "lucide-react";
import { useGitStore, type GitFileChange, type GitCommit } from "../../stores/use-git-store";
import { useExplorerStore } from "../../stores/use-explorer-store";
import { useSessionStore } from "../../stores/use-session-store";
import { ContextMenu, type MenuItem } from "../explorer/ContextMenu";
import { GitCommitInput } from "./GitCommitInput";
import { GitBranchSelector } from "./GitBranchSelector";
import { AnchoredPopover, useCopyFeedback } from "../primitives";

/* ── Helpers ────────────────────────────────────────────── */

/**
 * 行首的状态字母（原型 v7 `.st`）：M 改 / A 增 / D 删 / R 改名 / C 复制 / ? 未跟踪。
 * 固定宽、加粗等宽，颜色就是状态——一眼扫过去知道哪行是改了、哪行是新增。
 */
function statusLetter(status: GitFileChange["status"] | "untracked"): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "modified":
      return "M";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    default:
      return "?";
  }
}

function statusColor(status: GitFileChange["status"] | "untracked"): string {
  switch (status) {
    case "added":
      return "text-status-success";
    case "deleted":
      return "text-status-error";
    case "modified":
      return "text-status-warning";
    case "renamed":
      return "text-status-info";
    case "copied":
      return "text-semantic-tool";
    default:
      return "text-text-tertiary";
  }
}

/** 行首的状态字母块 */
function StatusFlag({ status }: { status: GitFileChange["status"] | "untracked" }) {
  return (
    <span className={`w-3.5 shrink-0 text-center font-mono text-xs font-semibold ${statusColor(status)}`}>
      {statusLetter(status)}
    </span>
  );
}

function countByStatus(files: GitFileChange[]) {
  const counts = { added: 0, modified: 0, deleted: 0, renamed: 0, copied: 0 };
  for (const f of files) {
    counts[f.status]++;
  }
  return counts;
}

type TFunction = ReturnType<typeof useTranslation>["t"];

function formatChangeSummary(files: GitFileChange[], t: TFunction): string {
  const counts = countByStatus(files);
  const parts: string[] = [];
  if (counts.added > 0) parts.push(t("added", { count: counts.added }));
  if (counts.modified > 0) parts.push(t("modified", { count: counts.modified }));
  if (counts.deleted > 0) parts.push(t("deleted", { count: counts.deleted }));
  if (counts.renamed > 0) parts.push(t("renamed", { count: counts.renamed }));
  if (counts.copied > 0) parts.push(t("copied", { count: counts.copied }));
  return parts.join(", ");
}

function relativeTime(dateStr: string, t: TFunction): string {
  const d = new Date(dateStr);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t("justNow");
  if (mins < 60) return t("minutesAgo", { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return t("daysAgo", { count: days });
  return d.toLocaleDateString();
}

/* ── Sub-components ─────────────────────────────────────── */

/** 原型 .row：一行 = 状态字母 + 等宽完整路径 + 右侧（±行数 / 悬停出现的暂存键） */
const ROW_BASE =
  "group flex min-h-[26px] items-center gap-2 rounded-md px-2 text-[13px] cursor-pointer transition-colors";
const ROW_SELECTED = "bg-accent-muted text-text-primary";
const ROW_IDLE = "text-text-primary hover:bg-bg-tertiary";

/* Working file item (staged / changed) with stage/unstage button */
interface FileItemProps {
  path: string;
  status: GitFileChange["status"];
  additions?: number;
  deletions?: number;
  isSelected: boolean;
  isStaged?: boolean;
  onClick: (filePath: string, staged?: boolean) => void;
  onContextMenu: (e: React.MouseEvent, filePath: string, isStaged?: boolean) => void;
  onStageToggle: (filePath: string, isStaged?: boolean) => void;
  labels: { stage: string; unstage: string };
}

const FileItem = memo(function FileItem({
  path,
  status,
  additions,
  deletions,
  isSelected,
  isStaged,
  onClick,
  onContextMenu,
  onStageToggle,
  labels,
}: FileItemProps) {
  const showStats = additions !== undefined || deletions !== undefined;
  return (
    <div
      className={`${ROW_BASE} ${isSelected ? ROW_SELECTED : ROW_IDLE}`}
      data-testid="git-file-row"
      data-status={status}
      onClick={() => onClick(path, isStaged)}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e, path, isStaged);
      }}
    >
      <StatusFlag status={status} />
      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
        {path}
      </span>
      {showStats && (
        <span className="flex shrink-0 items-center gap-1 font-mono text-xs">
          {(additions ?? 0) > 0 && <span className="text-status-success">+{additions}</span>}
          {(deletions ?? 0) > 0 && <span className="text-status-error">-{deletions}</span>}
        </span>
      )}
      <button
        className="shrink-0 rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-hover"
        onClick={(e) => {
          e.stopPropagation();
          onStageToggle(path, isStaged);
        }}
        title={isStaged ? labels.unstage : labels.stage}
        aria-label={isStaged ? labels.unstage : labels.stage}
      >
        {isStaged ? (
          <ChevronUp className="h-3.5 w-3.5 text-semantic-notify" />
        ) : (
          <Plus className="h-3.5 w-3.5 text-status-success" />
        )}
      </button>
    </div>
  );
});

/* Untracked item with stage button */
interface UntrackedItemProps {
  path: string;
  isSelected: boolean;
  onClick: (filePath: string) => void;
  onContextMenu: (e: React.MouseEvent, filePath: string) => void;
  onStage: (filePath: string) => void;
  stageLabel: string;
}

const UntrackedItem = memo(function UntrackedItem({
  path,
  isSelected,
  onClick,
  onContextMenu,
  onStage,
  stageLabel,
}: UntrackedItemProps) {
  return (
    <div
      className={`${ROW_BASE} ${isSelected ? ROW_SELECTED : ROW_IDLE}`}
      data-testid="git-file-row"
      data-status="untracked"
      onClick={() => onClick(path)}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e, path);
      }}
    >
      <StatusFlag status="untracked" />
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-text-tertiary" title={path}>
        {path}
      </span>
      <button
        className="shrink-0 rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-hover"
        onClick={(e) => {
          e.stopPropagation();
          onStage(path);
        }}
        title={stageLabel}
        aria-label={stageLabel}
      >
        <Plus className="h-3.5 w-3.5 text-status-success" />
      </button>
    </div>
  );
});

/* Commit file item (inside expanded commit) */
interface CommitFileItemProps {
  path: string;
  status: GitFileChange["status"];
  isSelected: boolean;
  onClick: () => void;
}

const CommitFileItem = memo(function CommitFileItem({
  path,
  status,
  isSelected,
  onClick,
}: CommitFileItemProps) {
  return (
    <div
      className={`${ROW_BASE} pl-8 ${isSelected ? ROW_SELECTED : "text-text-tertiary hover:bg-bg-tertiary hover:text-text-primary"}`}
      onClick={onClick}
    >
      <StatusFlag status={status} />
      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
        {path}
      </span>
    </div>
  );
});

/* Expandable commit item — 原型 .row：7 位短 hash（灰等宽）+ 标题，一行 */
interface CommitItemProps {
  commit: GitCommit;
  expanded: boolean;
  files: GitFileChange[] | undefined;
  loading: boolean;
  selectedFilePath: string | null;
  onToggle: () => void;
  onFileClick: (filePath: string) => void;
  onContextMenu: (e: React.MouseEvent, commit: GitCommit) => void;
  labels: { loadingFiles: string; noFiles: string; authorAndTime: string };
}

const CommitItem = memo(function CommitItem({
  commit,
  expanded,
  files,
  loading,
  selectedFilePath,
  onToggle,
  onFileClick,
  onContextMenu,
  labels,
}: CommitItemProps) {
  return (
    <div>
      <div
        className={`${ROW_BASE} ${ROW_IDLE}`}
        data-testid="git-commit-row"
        onClick={onToggle}
        onContextMenu={(e) => {
          e.preventDefault();
          onContextMenu(e, commit);
        }}
        title={labels.authorAndTime}
      >
        <span className="w-[3.25rem] shrink-0 font-mono text-xs text-text-tertiary" data-testid="git-commit-hash">
          {commit.shortHash}
        </span>
        <span className="min-w-0 flex-1 truncate">{commit.message}</span>
        <ChevronRight
          className={`h-3.5 w-3.5 shrink-0 text-text-tertiary transition-transform ${expanded ? "rotate-90" : ""}`}
        />
      </div>
      {expanded && (
        <div className="ml-1">
          {loading ? (
            <div className="py-1 pl-[4.25rem] text-xs text-text-tertiary">{labels.loadingFiles}</div>
          ) : files && files.length > 0 ? (
            files.map((f) => (
              <CommitFileItem
                key={f.path}
                path={f.path}
                status={f.status}
                isSelected={selectedFilePath === f.path}
                onClick={() => onFileClick(f.path)}
              />
            ))
          ) : (
            <div className="py-1 pl-[4.25rem] text-xs text-text-tertiary">{labels.noFiles}</div>
          )}
        </div>
      )}
    </div>
  );
});

/* ── Main Panel ─────────────────────────────────────────── */

interface GitPanelProps {
  hideOuterShell?: boolean;
}

export function GitPanel({ hideOuterShell }: GitPanelProps) {
  const { t } = useTranslation("git");
  const isGitRepo = useGitStore((s) => s.isGitRepo);
  const branch = useGitStore((s) => s.branch);
  const ahead = useGitStore((s) => s.ahead);
  const behind = useGitStore((s) => s.behind);
  const staged = useGitStore((s) => s.staged);
  const changed = useGitStore((s) => s.changed);
  const untracked = useGitStore((s) => s.untracked);
  const commits = useGitStore((s) => s.commits);
  const loadingCommits = useGitStore((s) => s.loadingCommits);
  const currentDiff = useGitStore((s) => s.currentDiff);
  const expandedCommits = useGitStore((s) => s.expandedCommits);
  const commitFiles = useGitStore((s) => s.commitFiles);
  const loadingCommitFiles = useGitStore((s) => s.loadingCommitFiles);
  const loadingAction = useGitStore((s) => s.loadingAction);
  const worktrees = useGitStore((s) => s.worktrees);
  const fetchDiff = useGitStore((s) => s.fetchDiff);
  const fetchLog = useGitStore((s) => s.fetchLog);
  const toggleCommitExpand = useGitStore((s) => s.toggleCommitExpand);
  const fetchCommitFileDiff = useGitStore((s) => s.fetchCommitFileDiff);
  const stageFiles = useGitStore((s) => s.stageFiles);
  const unstageFiles = useGitStore((s) => s.unstageFiles);
  const push = useGitStore((s) => s.push);
  const pull = useGitStore((s) => s.pull);
  const refreshAll = useGitStore((s) => s.refreshAll);

  const currentPath = useExplorerStore((s) => s.currentPath);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const openFile = useExplorerStore((s) => s.openFile);

  // 原型 v7：「最近提交」默认展开（以前要点一下才加载）
  const [commitsExpanded, setCommitsExpanded] = useState(true);
  const [showBranches, setShowBranches] = useState(false);
  const [showWorktrees, setShowWorktrees] = useState(false);
  const [commitInputOpen, setCommitInputOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    filePath: string;
    isStaged?: boolean;
  } | null>(null);
  const [commitCtxMenu, setCommitCtxMenu] = useState<{
    x: number;
    y: number;
    commit: GitCommit;
  } | null>(null);
  const copyWithFeedback = useCopyFeedback();

  const branchBtnRef = useRef<HTMLButtonElement>(null);

  const refresh = useCallback(() => {
    if (!currentPath) return;
    refreshAll(currentPath).then(() => {
      if (commitsExpanded && useGitStore.getState().isGitRepo) {
        fetchLog(currentPath);
      }
    });
  }, [refreshAll, fetchLog, currentPath, commitsExpanded]);

  useEffect(() => {
    refresh();
  }, [refresh, activeProjectId]);

  /* File click handlers */
  const handleFileClick = useCallback(
    (filePath: string, staged?: boolean) => {
      fetchDiff(currentPath, filePath, staged ?? false);
    },
    [fetchDiff, currentPath],
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, filePath: string, isStaged?: boolean) => {
      setCtxMenu({ x: e.clientX, y: e.clientY, filePath, isStaged });
    },
    [],
  );

  const handleOpenFile = useCallback(
    (filePath: string) => {
      const fullPath = `${currentPath}/${filePath}`;
      openFile({
        name: filePath.split("/").pop() ?? filePath,
        path: fullPath,
        type: "file" as const,
      });
    },
    [openFile, currentPath],
  );

  const handleCopyPath = useCallback(
    async (filePath: string) => {
      await copyWithFeedback(`${currentPath}/${filePath}`);
    },
    [copyWithFeedback, currentPath],
  );

  const getContextMenuItems = useCallback(
    (filePath: string, isStaged?: boolean): MenuItem[] => [
      {
        label: t("openDiff"),
        icon: <Eye className="w-3 h-3" />,
        onClick: () => fetchDiff(currentPath, filePath, isStaged ?? false),
      },
      {
        label: t("openFile"),
        icon: <FileText className="w-3 h-3" />,
        onClick: () => handleOpenFile(filePath),
      },
      { label: "", onClick: () => {}, divider: true },
      {
        label: t("copyPath"),
        icon: <Copy className="w-3 h-3" />,
        onClick: () => handleCopyPath(filePath),
      },
    ],
    [t, fetchDiff, currentPath, handleOpenFile, handleCopyPath],
  );

  /* Commit context menu */
  const handleCommitContextMenu = useCallback((e: React.MouseEvent, commit: GitCommit) => {
    setCommitCtxMenu({ x: e.clientX, y: e.clientY, commit });
  }, []);

  const getCommitContextMenuItems = useCallback(
    (commit: GitCommit): MenuItem[] => [
      {
        label: t("copyHash"),
        icon: <Copy className="w-3 h-3" />,
        onClick: () => copyWithFeedback(commit.hash),
      },
      {
        label: t("copyMessage"),
        icon: <Copy className="w-3 h-3" />,
        onClick: () => copyWithFeedback(commit.message),
      },
    ],
    [t, copyWithFeedback],
  );

  /* Commit file diff */
  const handleCommitFileClick = useCallback(
    (hash: string, filePath: string) => {
      fetchCommitFileDiff(currentPath, hash, filePath);
    },
    [fetchCommitFileDiff, currentPath],
  );

  /* Stage / Unstage */
  const handleStageToggle = useCallback(
    (filePath: string, isStaged?: boolean) => {
      if (isStaged) {
        unstageFiles(currentPath, [filePath]);
      } else {
        stageFiles(currentPath, [filePath]);
      }
    },
    [stageFiles, unstageFiles, currentPath],
  );

  const handleStageAll = useCallback(() => {
    const paths = [...changed.map((f) => f.path), ...untracked];
    if (paths.length > 0) stageFiles(currentPath, paths);
  }, [changed, untracked, stageFiles, currentPath]);

  const handleUnstageAll = useCallback(() => {
    const paths = staged.map((f) => f.path);
    if (paths.length > 0) unstageFiles(currentPath, paths);
  }, [staged, unstageFiles, currentPath]);

  const handleUntrackedStage = useCallback(
    (filePath: string) => {
      stageFiles(currentPath, [filePath]);
    },
    [stageFiles, currentPath],
  );

  /* Commits toggle（默认展开：挂载时就拉 log，见下面的 effect） */
  const toggleCommits = useCallback(() => {
    const next = !commitsExpanded;
    setCommitsExpanded(next);
    if (next && commits.length === 0) fetchLog(currentPath);
  }, [commitsExpanded, commits.length, fetchLog, currentPath]);

  useEffect(() => {
    if (commitsExpanded && isGitRepo && commits.length === 0 && !loadingCommits) {
      fetchLog(currentPath);
    }
  }, [commitsExpanded, isGitRepo, commits.length, loadingCommits, fetchLog, currentPath]);

  /* Push / Pull */
  const handlePush = useCallback(() => push(currentPath), [push, currentPath]);
  const handlePull = useCallback(() => pull(currentPath), [pull, currentPath]);

  const totalChanges = staged.length + changed.length + untracked.length;
  const selectedFilePath = currentDiff?.filePath ?? null;
  const stageLabels = { stage: t("stage"), unstage: t("unstage") };
  // 原型 .btn.sm：30px 高、描边、12px；主操作（提交）用 accent 实底
  const btn = "inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-border-secondary bg-bg-elevated px-2.5 text-xs text-text-primary transition-colors hover:bg-bg-tertiary disabled:cursor-not-allowed disabled:opacity-50";
  const btnPrimary = "inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-[var(--color-accent-strong)] bg-[var(--color-accent-strong)] px-2.5 text-xs text-text-inverse transition-colors hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-50";
  const iconBtn = "inline-flex h-7 w-7 items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-primary disabled:opacity-50";
  const note = "px-2 py-1.5 text-xs text-text-tertiary";

  if (!isGitRepo) {
    // 原型 v7 的 .empty-pane：图标 + 一句话（第 4 期 K5）；页签已经是标题，不再画里面那行 "Git" 和右栏的图钉
    const notGitContent = (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center text-[13px] text-text-tertiary" data-testid="git-not-repo">
        <FileQuestion className="h-6 w-6" />
        <p className="text-text-primary">{t("notGitRepo")}</p>
        <p className="text-xs leading-relaxed">{t("notGitRepoHint")}</p>
      </div>
    );
    if (hideOuterShell) {
      return <div className="flex flex-col flex-1 overflow-hidden">{notGitContent}</div>;
    }
    return (
      <div
        data-testid="git-panel"
        className="w-60 bg-surface-dim flex flex-col flex-shrink-0 overflow-hidden"
      >
        {notGitContent}
      </div>
    );
  }

  const panelContent = (
    <>
      {/* 原型 .row：分支图标 + 分支名（点开切换）+ 等宽「领先 origin N · 落后 M」+ 右侧 提交 / 推送 */}
      <div
        className="flex min-h-10 items-center gap-2 border-b border-border-primary bg-bg-secondary px-3 text-[13px] text-text-secondary"
        data-testid="git-header"
      >
        <GitBranch className="h-3.5 w-3.5 shrink-0 text-text-tertiary" />
        <button
          ref={branchBtnRef}
          className="flex min-w-0 items-center gap-1.5 rounded-md transition-colors hover:text-text-primary"
          onClick={() => setShowBranches(!showBranches)}
          data-testid="git-branch-button"
        >
          <span className="truncate font-semibold text-text-primary">{branch}</span>
          <BranchChevron className="h-3 w-3 shrink-0 text-text-tertiary" />
        </button>
        <span className="shrink-0 font-mono text-xs text-text-tertiary" data-testid="git-ahead-behind">
          {t("aheadBehind", { ahead, behind })}
        </span>

        <span className="ml-auto flex items-center gap-1">
          <button
            onClick={() => setCommitInputOpen((v) => !v)}
            className={totalChanges > 0 || commitInputOpen ? btnPrimary : btn}
            data-testid="git-commit-button"
            title={t("commit")}
          >
            <Check className="h-3.5 w-3.5" />
            {t("commit")}
          </button>
          <button onClick={handlePush} className={btn} disabled={loadingAction === "push"} data-testid="git-push-button" title={t("push")}>
            <Upload className="h-3.5 w-3.5" />
            {t("push")}
          </button>
          <button onClick={handlePull} className={iconBtn} disabled={loadingAction === "pull"} title={t("pull")} aria-label={t("pull")}>
            <Download className="h-3.5 w-3.5" />
          </button>
          <button onClick={refresh} className={iconBtn} title={t("refresh")} aria-label={t("refresh")}>
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </span>
      </div>

      {/* 提交消息输入框：有暂存改动、或点了「提交」才画（原型默认不画） */}
      {(staged.length > 0 || commitInputOpen) && (
        <GitCommitInput
          autoFocus={commitInputOpen}
          onCloseIfEmpty={() => setCommitInputOpen(false)}
        />
      )}

      <div className="flex-1 overflow-y-auto p-1">
        {/* 暂存 / 改动 / 未跟踪：原型的「改动」一个列表，暂存的行前用对勾区分 */}
        {totalChanges > 0 && (
          <>
            <div className={note}>{t("changesTitle", { count: totalChanges })}</div>
            {staged.length > 0 && (
              <div className="mb-1 flex items-center gap-2 px-2 py-0.5 text-xs text-text-tertiary">
                <span>{t("stagedChanges")} ({staged.length})</span>
                {formatChangeSummary(staged, t) && <span>{formatChangeSummary(staged, t)}</span>}
                <button
                  className="ml-auto shrink-0 text-semantic-notify hover:text-semantic-notify"
                  onClick={handleUnstageAll}
                  title={t("unstageAll")}
                  aria-label={t("unstageAll")}
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {staged.map((f) => (
              <FileItem
                key={`staged:${f.path}`}
                path={f.path}
                status={f.status}
                additions={f.additions}
                deletions={f.deletions}
                isSelected={selectedFilePath === f.path}
                isStaged
                onClick={handleFileClick}
                onContextMenu={handleContextMenu}
                onStageToggle={handleStageToggle}
                labels={stageLabels}
              />
            ))}
            {changed.length > 0 && (
              <div className="mb-1 mt-1 flex items-center gap-2 px-2 py-0.5 text-xs text-text-tertiary">
                <span>{t("changes")} ({changed.length})</span>
                {formatChangeSummary(changed, t) && <span>{formatChangeSummary(changed, t)}</span>}
                <button
                  className="ml-auto shrink-0 text-status-success hover:text-status-success"
                  onClick={handleStageAll}
                  title={t("stageAll")}
                  aria-label={t("stageAll")}
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {changed.map((f) => (
              <FileItem
                key={f.path}
                path={f.path}
                status={f.status}
                additions={f.additions}
                deletions={f.deletions}
                isSelected={selectedFilePath === f.path}
                onClick={handleFileClick}
                onContextMenu={handleContextMenu}
                onStageToggle={handleStageToggle}
                labels={stageLabels}
              />
            ))}
            {untracked.length > 0 && (
              <div className={`${note} mt-1`}>{t("untracked", { count: untracked.length })}</div>
            )}
            {untracked.map((f) => (
              <UntrackedItem
                key={f}
                path={f}
                isSelected={selectedFilePath === f}
                onClick={handleFileClick}
                onContextMenu={handleContextMenu}
                onStage={handleUntrackedStage}
                stageLabel={t("stage")}
              />
            ))}
          </>
        )}

        {totalChanges === 0 && (
          <div className="py-6 text-center text-xs text-text-tertiary">{t("noChangesDetected")}</div>
        )}

        {/* 最近提交：默认展开 */}
        <div className="mt-2 border-t border-border-primary pt-1">
          <button
            className="flex w-full items-center gap-1 px-2 py-1.5 text-xs text-text-tertiary transition-colors hover:text-text-secondary"
            onClick={toggleCommits}
            data-testid="git-commits-toggle"
            aria-expanded={commitsExpanded}
          >
            {commitsExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            {t("recentCommits")}
            {commits.length > 0 && <span className="ml-auto">{commits.length}</span>}
          </button>
          {commitsExpanded && (
            <div className="mt-0.5" data-testid="git-commit-list">
              {loadingCommits ? (
                <div className="py-4 text-center text-xs text-text-tertiary">{t("loadingCommits")}</div>
              ) : commits.length === 0 ? (
                <div className="py-4 text-center text-xs text-text-tertiary">{t("noCommits")}</div>
              ) : (
                commits.map((c) => (
                  <CommitItem
                    key={c.hash}
                    commit={c}
                    expanded={expandedCommits.has(c.hash)}
                    files={(commitFiles[c.hash] ?? []) as GitFileChange[]}
                    loading={loadingCommitFiles.has(c.hash)}
                    selectedFilePath={selectedFilePath}
                    onToggle={() => toggleCommitExpand(currentPath, c.hash)}
                    onFileClick={(fp) => handleCommitFileClick(c.hash, fp)}
                    onContextMenu={handleCommitContextMenu}
                    labels={{
                      loadingFiles: t("loadingFiles"),
                      noFiles: t("noFiles"),
                      authorAndTime: `${c.author} · ${relativeTime(c.date, t)}`,
                    }}
                  />
                ))
              )}
            </div>
          )}
        </div>
      </div>

      {/* Branch selector popup */}
      <AnchoredPopover
        anchorRef={branchBtnRef}
        open={showBranches}
        onClose={() => setShowBranches(false)}
        placement="bottom"
        align="start"
        minWidth={224}
        maxHeight={256}
      >
        <GitBranchSelector onClose={() => setShowBranches(false)} />
      </AnchoredPopover>

      {/* Worktree popup */}
      {showWorktrees && worktrees.length > 1 && (
        <div
          className="fixed z-popover min-w-[200px] bg-bg-elevated dark:bg-surface-dim border border-border-secondary rounded-md shadow-xl py-1"
          style={{ top: 80, left: 48 }}
        >
          <div className="px-3 py-1 text-xs uppercase tracking-wide text-text-tertiary font-semibold">
            Worktrees
          </div>
          {worktrees.map((wt) => (
            <div
              key={wt.path}
              className={`px-3 py-1.5 text-xs flex items-center gap-2 ${
                wt.path === currentPath ? "text-accent" : "text-text-secondary"
              }`}
            >
              <FolderTree className="w-3 h-3 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="truncate">{wt.branch}</div>
                <div className="text-text-tertiary text-xs truncate">{wt.path}</div>
              </div>
              {wt.isMain && <span className="text-text-tertiary text-xs">main</span>}
            </div>
          ))}
          <button
            className="w-full text-left px-3 py-1 text-xs text-text-tertiary hover:text-text-secondary dark:hover:text-text-secondary border-t border-border-secondary mt-1 pt-1"
            onClick={() => setShowWorktrees(false)}
          >
            Close
          </button>
        </div>
      )}

      {/* Context menus */}
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={getContextMenuItems(ctxMenu.filePath, ctxMenu.isStaged)}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {commitCtxMenu && (
        <ContextMenu
          x={commitCtxMenu.x}
          y={commitCtxMenu.y}
          items={getCommitContextMenuItems(commitCtxMenu.commit)}
          onClose={() => setCommitCtxMenu(null)}
        />
      )}
    </>
  );

  if (hideOuterShell) {
    return <div className="flex flex-col flex-1 overflow-hidden">{panelContent}</div>;
  }

  return (
    <div
      data-testid="git-panel"
      className="w-60 bg-surface-dim flex flex-col flex-shrink-0 overflow-hidden"
    >
      {panelContent}
    </div>
  );
}
