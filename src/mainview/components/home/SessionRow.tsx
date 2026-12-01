/**
 * 会话优先侧栏的一行（会话优先首页第 1 期）。
 *
 * 一行要能"反视"出这些（用户定）：状态（运行 / 待你处理 / 空闲）、标题、距今多久、
 * 哪个项目、哪个目录、是否隔离环境、在哪台机器。悬停再给完整详情（窄屏没有悬停，第二行常显）。
 * 图标只用 Lucide，不用 emoji（项目规矩）。
 */
import { memo } from "react";
import { AlertTriangle, Boxes, Loader2, Pin, RefreshCw, Server } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta, SessionStatus } from "../../../shared/modules/project";
import {
  formatAbsoluteTime,
  formatRelativeTime,
  relativeTimeStringsFromT,
  shortenPath,
} from "../../lib/relative-time";
import { cx } from "../../lib/classes";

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

export function sessionRowTitle(session: SessionMeta, emptyLabel: string): string {
  const name = session.name?.trim();
  if (name) return name;
  const first = session.firstMessage?.replace(/\s+/g, " ").trim();
  return first ? (first.length > 80 ? `${first.slice(0, 80)}…` : first) : emptyLabel;
}

interface SessionRowProps {
  session: SessionMeta;
  status: SessionStatus;
  active: boolean;
  onClick: (session: SessionMeta) => void;
}

export const SessionRow = memo(function SessionRow({
  session,
  status,
  active,
  onClick,
}: SessionRowProps) {
  const { t } = useTranslation("home");
  const strings = relativeTimeStringsFromT(t);
  const title = sessionRowTitle(session, t("sidebar.emptySession"));
  const label = projectLabel(session.projectPath, (date) => t("tab.defaultSpace", { date }));
  const isolated = isIsolatedWorktreePath(session.projectPath);
  const running = status === "streaming" || status === "compacting";
  const pending = status === "permission";

  const statusIcon = running ? (
    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-label={t("status.running")} />
  ) : pending ? (
    <AlertTriangle className="h-3.5 w-3.5 text-status-warning" aria-label={t("status.pending")} />
  ) : status === "retrying" ? (
    <RefreshCw className="h-3.5 w-3.5 text-status-warning" aria-label={t("status.retrying")} />
  ) : (
    <span
      className="inline-block h-1.5 w-1.5 rounded-full bg-text-tertiary"
      aria-label={t("status.idle")}
    />
  );

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={`recent-session-${session.sessionId}`}
      aria-current={active ? "true" : undefined}
      onClick={() => onClick(session)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick(session);
        }
      }}
      className={cx(
        "group relative flex w-full cursor-pointer items-start gap-2 rounded-md px-2 text-left outline-none",
        "min-h-[44px] py-2 sm:min-h-0 sm:py-1.5",
        "hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent/60",
        active && "bg-accent/10 hover:bg-accent/15",
      )}
    >
      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">{statusIcon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium text-text-primary"
            title={title}
          >
            {title}
          </span>
          <span className="shrink-0 text-[11px] tabular-nums text-text-tertiary">
            {formatRelativeTime(session.updatedAt, strings)}
          </span>
        </span>
        <span className="mt-0.5 flex items-center gap-1 text-[11px] text-text-tertiary">
          <span className={cx("truncate", !isolated && "text-text-secondary")}>{label}</span>
          {isolated && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[10px] text-accent bg-accent/10">
              <Boxes className="h-2.5 w-2.5" />
              {t("sidebar.isolated")}
            </span>
          )}
          <span className="truncate" title={session.projectPath}>
            {shortenPath(session.projectPath)}
          </span>
          <span className="ml-auto inline-flex shrink-0 items-center gap-0.5">
            <Server className="h-2.5 w-2.5" />
            {t("sidebar.local")}
          </span>
          {session.pinned && <Pin className="h-2.5 w-2.5 shrink-0 text-accent" />}
        </span>
      </span>

      {/* 悬停详情：窄屏不显示（第二行已经常显） */}
      <div
        role="tooltip"
        className="pointer-events-none absolute left-full top-0 z-30 hidden w-72 rounded-lg border border-border-primary bg-bg-elevated p-2.5 text-xs text-text-secondary shadow-lg shadow-black/10 group-hover:block group-focus-within:block"
      >
        <div className="mb-1 break-words font-medium text-text-primary">{title}</div>
        <div className="break-all text-[11px]">{session.projectPath}</div>
        <div className="mt-1 text-[11px]">
          {t("sidebar.messages", { count: session.messageCount })}
          {" · "}
          {t("sidebar.updated", { time: formatAbsoluteTime(session.updatedAt) })}
        </div>
        <div className="text-[11px]">
          {t("sidebar.created", { time: formatAbsoluteTime(session.createdAt) })}
        </div>
      </div>
    </div>
  );
});
