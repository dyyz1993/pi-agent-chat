/**
 * 侧栏里挂在父会话下面的子任务行（subagent-v2 的子会话）。
 * 从老 SessionSidebar 的 SubagentItem 搬来（那个文件随第 1 期 PR-B 删除），行为不变：
 * 点一行 = 跳进那个子会话（jumpToSessionById）；悬停有 复制 id / 改名 / 删除；
 * `data-testid="subagent-item-<id>"` 是 DelegationBadge「定位高亮」找的目标。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Check, Copy, Pencil, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SubagentSessionInfo } from "../../types";
import { useLayoutStore } from "../../layouts/use-layout-store";
import {
  formatDuration,
  getSubagentSidebarStatus,
  isSubagentSidebarItemActive,
} from "../../lib/subagent-status";
import { jumpToSessionById } from "../chat/primitives/useJumpToSession";
import { useClipboard } from "../chat/preview/use-clipboard";
import { useSessionStore } from "../../stores/use-session-store";
import { useSubagentStore } from "../../stores/use-subagent-store";
import { ConfirmDialog } from "../explorer/ConfirmDialog";

function SubagentStatusBadge({ sub }: { sub: SubagentSessionInfo }) {
  const { t } = useTranslation("common");
  const runtimeStatus = useSubagentStore((s) => s.subagentStatusMap[sub.sessionId]);
  const sessionRuntimeStatus = useSessionStore((s) => s.sessionStatusMap[sub.sessionId]);
  const status = getSubagentSidebarStatus(sub, runtimeStatus, sessionRuntimeStatus);
  if (status === "idle") return null;
  const tone =
    status === "running"
      ? "bg-status-warning/15 text-status-warning border-status-warning/20"
      : "bg-status-error/15 text-status-error border-status-error/20";
  const pulse = status === "running" || status === "retrying";
  return (
    <span
      className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap ${tone}`}
    >
      <span className={`h-1 w-1 rounded-full bg-current ${pulse ? "animate-pulse" : ""}`} />
      {status === "running"
        ? t("running")
        : status === "permission"
          ? t("needHelp")
          : status === "retrying"
            ? t("retrying")
            : t("error")}
    </span>
  );
}

function SubagentDuration({ sub }: { sub: SubagentSessionInfo }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (sub.completedAt) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [sub.completedAt]);
  return (
    <span className="text-[10px] tabular-nums text-text-tertiary">
      {formatDuration(sub.startedAt, sub.completedAt ?? now)}
    </span>
  );
}

interface SubagentRowProps {
  sub: SubagentSessionInfo;
  parentSessionId: string;
  flashed: boolean;
}

export function SubagentRow({ sub, parentSessionId, flashed }: SubagentRowProps) {
  const { t } = useTranslation(["sidebar", "common"]);
  const activeSubId = useSubagentStore((s) => s.activeSubsessionId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const isActive = isSubagentSidebarItemActive({
    activeSessionId,
    activeSubsessionId: activeSubId,
    subSessionId: sub.sessionId,
  });
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const { copied, copy } = useClipboard(1500, { showToast: true });

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  const parentPathOf = useCallback(() => {
    for (const [path, subs] of Object.entries(useSubagentStore.getState().subsessionsByParent)) {
      if (subs.some((s) => s.sessionId === sub.sessionId)) return path;
    }
    return null;
  }, [sub.sessionId]);

  const handleOpen = () => {
    if (isEditing) return;
    void jumpToSessionById(sub.sessionId, { subagentParentSessionId: parentSessionId });
    const layout = useLayoutStore.getState();
    if (layout.breakpoint === "mobile" && layout.sessionPanel === "visible") layout.hideSession();
  };

  const confirmRename = () => {
    const trimmed = editName.trim();
    const path = parentPathOf();
    if (trimmed && trimmed !== sub.description && path) {
      useSubagentStore.getState().renameSubagent(path, sub.sessionId, trimmed);
    }
    setIsEditing(false);
  };

  const confirmDelete = () => {
    const path = parentPathOf();
    if (path) useSubagentStore.getState().deleteSubagent(path, sub.sessionId);
    setDeleteConfirm(false);
  };

  const displayName = sub.description || sub.instruction.slice(0, 80);

  return (
    <div className="relative pl-7 pr-1">
      <span className="absolute bottom-0 left-[22px] top-0 w-px bg-border-primary/70" aria-hidden />
      <div
        data-testid={`subagent-item-${sub.sessionId}`}
        className={`group relative ml-2 flex min-h-[36px] cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left transition-colors ${
          flashed ? "bg-status-info/10 ring-1 ring-status-info" : ""
        } ${isActive ? "bg-accent/10" : "hover:bg-surface-hover"}`}
        onClick={handleOpen}
        onKeyDown={(e) => {
          if (e.key === "Enter") handleOpen();
        }}
        role="button"
        tabIndex={0}
      >
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md ${
            isActive ? "bg-accent/20 text-accent-text" : "bg-surface-hover/70 text-text-tertiary"
          }`}
        >
          <Bot className="h-3 w-3" />
        </span>
        {isEditing ? (
          <span
            className="flex min-w-0 flex-1 items-center gap-1"
            onClick={(e) => e.stopPropagation()}
          >
            <input
              ref={inputRef}
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") confirmRename();
                if (e.key === "Escape") setIsEditing(false);
              }}
              className="min-w-0 flex-1 rounded border border-border-focus bg-bg-elevated px-1.5 py-0.5 text-[11px] text-text-primary outline-none"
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
              onClick={() => setIsEditing(false)}
              className="rounded p-0.5 text-text-tertiary hover:bg-surface-hover"
              aria-label={t("common:cancel")}
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ) : (
          <span
            className={`min-w-0 flex-1 truncate text-[11px] leading-tight ${isActive ? "text-accent-text" : "text-text-secondary"}`}
          >
            {displayName}
          </span>
        )}
        <span className="flex shrink-0 items-center gap-1.5">
          <SubagentStatusBadge sub={sub} />
          <SubagentDuration sub={sub} />
          {sub.agent && (
            <span
              className="hidden rounded bg-accent/10 px-1 py-0.5 font-mono text-[9px] text-accent-text sm:inline"
              title={sub.agent}
            >
              {sub.agent}
            </span>
          )}
          <span className="flex items-center gap-0.5 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                copy(sub.sessionId);
              }}
              className="rounded-md p-1 text-text-secondary transition-colors hover:bg-surface-hover/60 hover:text-text-primary"
              title={t("sidebar:copyId")}
              aria-label={t("sidebar:copyId")}
            >
              {copied ? (
                <Check className="h-3 w-3 text-status-success" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditName(sub.description || "");
                setIsEditing(true);
              }}
              className="rounded-md p-1 text-text-secondary transition-colors hover:bg-surface-hover/60 hover:text-text-primary"
              title={t("common:rename")}
              aria-label={t("common:rename")}
            >
              <Pencil className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setDeleteConfirm(true);
              }}
              className="rounded-md p-1 text-text-secondary transition-colors hover:bg-status-error/40 hover:text-status-error"
              title={t("common:delete")}
              aria-label={t("common:delete")}
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </span>
        </span>
      </div>

      {deleteConfirm && (
        <ConfirmDialog
          title={t("common:delete")}
          message={t("sidebar:deleteSubagentConfirm", {
            name: sub.description || sub.instruction.slice(0, 30),
          })}
          onConfirm={confirmDelete}
          onCancel={() => setDeleteConfirm(false)}
        />
      )}
    </div>
  );
}
