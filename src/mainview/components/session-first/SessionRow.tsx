/**
 * 会话优先侧栏的一行（首页和聊天视图共用）。
 *
 * 一行要能"反视"出这些（用户定）：状态（运行 / 待你处理 / 空闲）、未读点、标题、距今多久、
 * 哪个项目、哪个分支、哪个目录、是否隔离环境、在哪台机器。悬停再给完整详情（窄屏没有悬停，
 * 第二行常显）。行尾「⋯」：置顶 / 改名 / 复制 id / 重新加载 / 删除。
 * 父会话下面挂的子任务（subagent 会话）在这一行下面展开（`SubagentRow`）。
 * 图标只用 Lucide，不用 emoji（项目规矩）。
 */
import { memo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Bot,
  Boxes,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  GitBranch,
  GitFork,
  Laptop,
  Loader2,
  Network,
  MoreHorizontal,
  Pencil,
  Pin,
  RefreshCw,
  RotateCw,
  Server,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta, SessionStatus } from "../../../shared/modules/project";
import type { SubagentSessionInfo } from "../../types";
import {
  formatAbsoluteTime,
  formatRelativeTime,
  relativeTimeStringsFromT,
} from "../../lib/relative-time";
import { rowStatusOf } from "../../lib/session-list";
import { cx } from "../../lib/classes";
import { registerSessionMeta } from "../../lib/session-first-actions";
import { markSessionDeleted } from "../../hooks/useRecentSessions";
import { useClipboard } from "../chat/preview/use-clipboard";
import { useNotificationStore } from "../../stores/use-notification-store";
import { useRemoteHostOf } from "../../stores/use-remote-projects-store";
import { useSessionStore } from "../../stores/use-session-store";
import { apiClient } from "../../lib/api-client";
import { AnchoredPopover } from "../primitives/AnchoredPopover";
import { ConfirmDialog } from "../explorer/ConfirmDialog";
import { SubagentRow } from "./SubagentRow";

/** 隔离环境（worktree）的目录特征：项目自己的 worktree 目录或 app 的 worktree 根。 */
export function isIsolatedWorktreePath(projectPath: string): boolean {
  return (
    /(^|\/)\.(pi|claude)\/worktrees\//.test(projectPath) || /(^|\/)\.worktrees\//.test(projectPath)
  );
}

/** 项目一行的名字：默认空间显示成「默认 · 2026-12-01」（和项目 tab 同一个名字），其它用目录名。 */
export function projectLabel(
  projectPath: string,
  defaultSpaceLabel: (date: string) => string,
): string {
  const match = projectPath.match(/\/pi-space\/(\d{4}-\d{2}-\d{2})\/?$/);
  if (match) return defaultSpaceLabel(match[1]);
  const name = projectPath.split("/").filter(Boolean).pop() ?? projectPath;
  return name;
}

/**
 * 行里第二行元数据开头的那个目录（原型 shortDir）：默认空间 → `pi-space/12-02`；
 * 项目目录最后一节就是项目名 → 只给上一级 `…/父目录`，否则给最后两节 `…/a/b`。
 */
export function shortDirOf(projectPath: string, projectName: string): string {
  const space = projectPath.match(/\/pi-space\/\d{4}-(\d{2})-(\d{2})\/?$/);
  if (space) return `pi-space/${space[1]}-${space[2]}`;
  const segs = projectPath.replace(/^~\//, "").replace(/\/+$/, "").split("/");
  if (segs.length === 1) return segs[0];
  const last = segs[segs.length - 1];
  if (last === projectName) return `…/${segs[segs.length - 2]}`;
  return `…/${segs.slice(-2).join("/")}`;
}

export function sessionRowTitle(session: SessionMeta, emptyLabel: string): string {
  const name = session.name?.trim();
  if (name) return name;
  const first = session.firstMessage?.replace(/\s+/g, " ").trim();
  return first ? (first.length > 80 ? `${first.slice(0, 80)}…` : first) : emptyLabel;
}

const MENU_ITEM_CLASS = cx(
  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-text-primary",
  "hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
  "min-h-[36px] cursor-pointer disabled:cursor-default disabled:opacity-50",
);

export interface SessionRowActions {
  onOpen: (session: SessionMeta) => void;
  onToggleSubagents?: (session: SessionMeta) => void;
}

interface SessionRowProps {
  session: SessionMeta;
  status: SessionStatus;
  active: boolean;
  unread: boolean;
  /** 这个会话所在目录的 git 分支（没拿到 / 不是仓库 → 不显示） */
  branch?: string | null;
  /** 展开后挂在下面的子任务 */
  subagents?: SubagentSessionInfo[];
  subagentsExpanded?: boolean;
  subagentsLoading?: boolean;
  flashSubsessionId?: string | null;
  actions: SessionRowActions;
}

export const SessionRow = memo(function SessionRow({
  session,
  status,
  active,
  unread,
  branch,
  subagents,
  subagentsExpanded = false,
  subagentsLoading = false,
  flashSubsessionId = null,
  actions,
}: SessionRowProps) {
  const { t } = useTranslation(["home", "common", "sidebar"]);
  const strings = relativeTimeStringsFromT(t);
  const title = sessionRowTitle(session, t("sidebar.emptySession"));
  const label = projectLabel(session.projectPath, (date) => t("tab.defaultSpace", { date }));
  const isolated = isIsolatedWorktreePath(session.projectPath);
  // 机器：远程项目（SSH）显示机器名，其余「本机」（原型 v7 的会话行就是这样标的）
  const remote = useRemoteHostOf(session.projectPath);
  const machineLabel = remote?.host ?? t("home:sidebar.local");
  const rowStatus = rowStatusOf(session, { [session.sessionId]: status });
  const hasSubagents = (subagents?.length ?? 0) > 0;

  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { copied, copy } = useClipboard(1500, { showToast: true });
  const push = useNotificationStore((s) => s.push);

  const statusIcon =
    rowStatus === "running" ? (
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-label={t("home:status.running")} />
    ) : rowStatus === "pending" ? (
      <AlertTriangle className="h-3.5 w-3.5" aria-label={t("home:status.pending")} />
    ) : rowStatus === "retrying" ? (
      <RefreshCw className="h-3.5 w-3.5" aria-label={t("home:status.retrying")} />
    ) : (
      <Check className="h-3.5 w-3.5" aria-label={t("home:status.idle")} />
    );

  const startRename = () => {
    setMenuOpen(false);
    setDraft(session.name ?? "");
    setEditing(true);
  };

  const confirmRename = () => {
    const trimmed = draft.trim();
    setEditing(false);
    if (!trimmed || trimmed === session.name) return;
    registerSessionMeta(session);
    useSessionStore.getState().renameSession(session.sessionId, trimmed);
  };

  const reload = async () => {
    setMenuOpen(false);
    try {
      await apiClient.call("agent.reload", { sessionId: session.sessionId });
      useSessionStore.getState().fetchInitialState(session.sessionId);
    } catch (err) {
      push({
        message: err instanceof Error ? err.message : String(err),
        level: "error",
        sessionId: session.sessionId,
      });
    }
  };

  const confirmDelete = () => {
    setDeleteConfirm(false);
    // 只在"最近"列表里、还没登记进 sessionsByProject 的会话：先登记，deleteSession 才找得到文件
    registerSessionMeta(session);
    // 挡掉"删文件之前跑的那次扫描"把它扫回来（见 useRecentSessions 的 deletedSessionIds）
    markSessionDeleted(session.sessionId);
    useSessionStore.getState().deleteSession(session.sessionId);
  };

  const sep = <span aria-hidden className="text-text-tertiary">·</span>;
  // 委派（Network）/ 分叉（GitFork）的会话：标题后面一个图标，不写字
  const isDelegate = Boolean(session.delegateParentSessionId) && !session.sessionId.startsWith("sess_sub_");
  const delegateMark = !isDelegate
    ? null
    : session.sessionId.startsWith("sess_coord_")
      ? t("home:sidebar.delegate")
      : t("home:sidebar.fork");
  const DelegateMarkIcon = isDelegate && session.sessionId.startsWith("sess_coord_") ? Network : GitFork;
  // 原型 v7 的 .sess：grid 18px | 标题 | 时间；两行元数据各占第 2~3 列（项目 · 分支 / 目录 · 隔离 · 机器）
  const defaultSpaceDate = session.projectPath.match(/\/pi-space\/(\d{4})-(\d{2})-(\d{2})\/?$/);
  const projectName = defaultSpaceDate ? t("home:space.default") : label;
  // 左侧图标颜色照原型：运行中青（info）、等你处理黄（warning）、其余灰
  const statusClass =
    rowStatus === "running"
      ? "text-status-info"
      : rowStatus === "pending" || rowStatus === "retrying"
        ? "text-status-warning"
        : "text-text-tertiary";
  const statusLabel =
    rowStatus === "running"
      ? t("home:status.running")
      : rowStatus === "pending"
        ? t("home:status.pending")
        : rowStatus === "retrying"
          ? t("home:status.retrying")
          : t("home:status.idle");

  return (
    <div className="relative">
      <div
        role="button"
        tabIndex={0}
        data-testid={`recent-session-${session.sessionId}`}
        data-session-id={session.sessionId}
        aria-current={active ? "true" : undefined}
        onClick={() => {
          if (!editing) actions.onOpen(session);
        }}
        onKeyDown={(e) => {
          if (editing) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            actions.onOpen(session);
          }
        }}
        className={cx(
          "group relative grid w-full cursor-pointer grid-cols-[18px_1fr_auto] items-start gap-x-2 gap-y-0.5 rounded-lg px-2 py-[7px] text-left outline-none",
          "min-h-[44px] sm:min-h-0",
          "hover:bg-bg-tertiary focus-visible:ring-2 focus-visible:ring-accent/60",
          active && "bg-accent-muted hover:bg-accent-muted",
        )}
      >
        <span className={cx("flex h-[18px] items-start justify-center pt-[3px]", statusClass)} title={statusLabel}>
          {statusIcon}
        </span>
        <span className="flex min-w-0 items-center gap-1.5">
          {editing ? (
            <span className="flex min-w-0 flex-1 items-center gap-1" onClick={(e) => e.stopPropagation()}>
              <input
                ref={inputRef}
                value={draft}
                autoFocus
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") confirmRename();
                  if (e.key === "Escape") setEditing(false);
                }}
                className="min-w-0 flex-1 rounded border border-border-focus bg-bg-elevated px-1.5 py-0.5 text-[13.5px] text-text-primary outline-none"
                aria-label={t("common:rename")}
              />
              <button
                type="button"
                onClick={confirmRename}
                className="rounded p-0.5 text-status-success hover:bg-surface-hover"
                aria-label={t("common:confirm")}
              >
                <Check className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="rounded p-0.5 text-text-tertiary hover:bg-surface-hover"
                aria-label={t("common:cancel")}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ) : (
            <span className="min-w-0 truncate text-[13.5px] font-medium text-text-primary" title={title}>
              {unread && !active && (
                <span
                  className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-accent align-middle"
                  title={t("home:sidebar.unread")}
                  data-testid="unread-dot"
                />
              )}
              <span data-testid="session-title">{title}</span>
              {session.pinned && <Pin className="ml-1 inline h-3 w-3 text-accent" aria-label={t("sidebar:pin")} />}
              {delegateMark && (
                <DelegateMarkIcon
                  className="ml-1 inline h-3 w-3 text-text-tertiary"
                  aria-label={delegateMark}
                  data-testid="session-delegate-mark"
                />
              )}
            </span>
          )}
          <button
            ref={menuAnchorRef}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((v) => !v);
            }}
            className="h-5 w-5 shrink-0 rounded text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
            aria-label={t("home:sidebar.rowMenu")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid={`session-row-menu-${session.sessionId}`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </span>
        <span className="whitespace-nowrap pt-[3px] text-xs text-text-tertiary tabular-nums" title={t("home:sidebar.updated", { time: formatAbsoluteTime(session.updatedAt) })}>
          {formatRelativeTime(session.updatedAt, strings)}
        </span>
        <span
          className="col-span-2 col-start-2 min-w-0 text-xs leading-[1.5] text-text-tertiary"
          title={`${t("home:sidebar.project")}: ${session.projectPath}`}
        >
          {defaultSpaceDate ? <Sparkles className="mr-0.5 inline h-3 w-3" /> : <Folder className="mr-0.5 inline h-3 w-3" />}
          <span className={cx(!isolated && "text-text-secondary", "align-middle")}>{projectName}</span>
          {branch ? (
            <>
              {sep}
              <GitBranch className="mr-0.5 inline h-3 w-3" />
              <span className="align-middle" data-testid="session-branch">
                {branch}
              </span>
            </>
          ) : defaultSpaceDate ? (
            <>
              {sep}
              <span className="align-middle">{defaultSpaceDate[2]}-{defaultSpaceDate[3]}</span>
            </>
          ) : null}
          {hasSubagents && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                actions.onToggleSubagents?.(session);
              }}
              className="ml-1.5 inline-flex items-center gap-0.5 align-middle text-xs text-text-tertiary hover:text-text-primary"
              aria-expanded={subagentsExpanded}
              aria-label={t("home:sidebar.subtasksCount", { count: subagents?.length ?? 0 })}
              title={t("home:sidebar.subtasksCount", { count: subagents?.length ?? 0 })}
              data-testid={`session-subagents-toggle-${session.sessionId}`}
            >
              {subagentsExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              <Bot className="h-3 w-3" />
              {subagents?.length}
            </button>
          )}
        </span>
        <span
          className="col-span-2 col-start-2 flex min-w-0 items-center gap-[3px] whitespace-nowrap text-xs leading-[1.5] text-text-tertiary"
          title={`${t("home:space.label")}: ${session.projectPath}`}
        >
          {/* 目录那段可以省略，机器名永远露着 */}
          <span className="min-w-0 truncate font-mono" data-testid="session-dir">
            {shortDirOf(session.projectPath, projectName)}
          </span>
          {sep}
          {isolated && (
            <>
              <span className="inline-flex shrink-0 items-center text-status-info">
                <Boxes className="mr-0.5 inline h-3 w-3" />
                {t("home:sidebar.isolated")}
              </span>
              {sep}
            </>
          )}
          <span className={cx("inline-flex shrink-0 items-center", remote && "text-runtime-ssh")} data-testid="session-machine" data-remote={remote ? "true" : "false"}>
            {remote ? <Server className="mr-0.5 inline h-3 w-3" /> : <Laptop className="mr-0.5 inline h-3 w-3" />}
            {machineLabel}
          </span>
        </span>
        {/* 悬停详情：窄屏不显示（第二行已经常显）。放在行里面，这样悬停下面的子任务行不会误弹父会话的卡 */}
        <div
          role="tooltip"
          className="pointer-events-none absolute left-full top-0 z-30 hidden w-72 rounded-lg border border-border-primary bg-bg-elevated p-2.5 text-xs text-text-secondary shadow-lg shadow-black/10 group-hover:block group-focus-within:block"
        >
          <div className="mb-1 break-words font-medium text-text-primary">{title}</div>
          <div className="break-all text-xs">{session.projectPath}</div>
          <div className="mt-1 text-xs">
            {t("home:sidebar.messages", { count: session.messageCount })}
            {" · "}
            {t("home:sidebar.updated", { time: formatAbsoluteTime(session.updatedAt) })}
          </div>
          <div className="text-xs">
            {t("home:sidebar.created", { time: formatAbsoluteTime(session.createdAt) })}
          </div>
        </div>
      </div>

      {hasSubagents && subagentsExpanded && (
        <div className="mt-0.5" data-testid={`session-subagents-${session.sessionId}`}>
          {subagentsLoading && subagents?.length === 0 && null}
          {subagents?.map((sub) => (
            <SubagentRow
              key={sub.sessionId}
              sub={sub}
              parentSessionId={session.sessionId}
              flashed={flashSubsessionId === sub.sessionId}
            />
          ))}
        </div>
      )}

      <AnchoredPopover
        anchorRef={menuAnchorRef}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        minWidth={168}
        maxWidth={220}
        maxHeight={280}
        placement="bottom"
        align="end"
        data-testid={`session-row-menu-popover-${session.sessionId}`}
      >
        <div role="menu" className="p-1" onClick={(e) => e.stopPropagation()}>
          <MenuButton
            icon={<Pin className="h-3.5 w-3.5" />}
            onClick={() => {
              setMenuOpen(false);
              registerSessionMeta(session);
              useSessionStore.getState().togglePinSession(session.sessionId);
            }}
          >
            {session.pinned ? t("sidebar:unpin") : t("sidebar:pin")}
          </MenuButton>
          <MenuButton icon={<Pencil className="h-3.5 w-3.5" />} onClick={startRename}>
            {t("common:rename")}
          </MenuButton>
          <MenuButton
            icon={
              copied ? (
                <Check className="h-3.5 w-3.5 text-status-success" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )
            }
            onClick={() => copy(session.sessionId)}
          >
            {t("sidebar:copyId")}
          </MenuButton>
          <MenuButton icon={<RotateCw className="h-3.5 w-3.5" />} onClick={() => void reload()}>
            {t("home:sidebar.reload")}
          </MenuButton>
          <MenuButton
            icon={<Trash2 className="h-3.5 w-3.5 text-status-error" />}
            danger
            onClick={() => {
              setMenuOpen(false);
              setDeleteConfirm(true);
            }}
          >
            {t("common:delete")}
          </MenuButton>
        </div>
      </AnchoredPopover>

      {deleteConfirm && (
        <ConfirmDialog
          title={t("common:delete")}
          message={t("sidebar:deleteSessionConfirm", { name: title })}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteConfirm(false)}
        />
      )}
    </div>
  );
});

function MenuButton({
  icon,
  danger,
  onClick,
  children,
}: {
  icon: ReactNode;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={cx(MENU_ITEM_CLASS, danger && "hover:bg-status-error/10 hover:text-status-error")}
      onClick={onClick}
    >
      <span className="shrink-0 text-text-tertiary">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}
