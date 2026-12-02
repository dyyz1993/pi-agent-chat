/**
 * 会话头（第 4 期 PR-I，按原型 v7 的 renderSession）：聊天视图最顶上一行，**单位是会话不是项目**。
 *
 *   [☰ 手机] [＋ 新会话] [会话标题（点一下改名）] [参数胶囊 SessionChips …]   [委派 · 待处理 · 通知 · 审查] [复制链接] [置顶]
 *
 * 之前这一行是项目页签栏（TabBar）——原型里没有项目页签，项目只是会话的一个属性（空间胶囊）。
 * 胶囊本体在 SessionChips.tsx（第 4 期 K3b 抽出，聊天输入框卡片里也画一份小的）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link2, Menu, Pin, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDelegationBadge } from "../../hooks/use-delegation-badge";
import { ChangeReviewBell, DelegationBadge } from "../chat/ChatPanel";
import { UIPendingCenter } from "../chat/UIPendingCenter";
import { NotificationCenter } from "../chat/NotificationCenter";
import { useHomeStore } from "../../stores/use-home-store";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useEffectiveSessionId } from "../../hooks/use-effective-session-id";
import { useClipboard } from "../chat/preview/use-clipboard";
import { SessionChips, useActiveSessionMeta } from "./SessionChips";

export function SessionHeader() {
  const { t } = useTranslation("sidebar");
  const sessionId = useEffectiveSessionId();
  const meta = useActiveSessionMeta(sessionId);
  const renameSession = useSessionStore((s) => s.renameSession);
  const togglePinSession = useSessionStore((s) => s.togglePinSession);
  const { copy } = useClipboard(1500, { successMessage: t("sessionHeader.linkCopied") });
  // 聊天区顶上的工具条没了（第 4 期 K3）：委派徽标 / 待处理 / 通知 / 审查铃铛 挪到这一行的右侧
  const delegation = useDelegationBadge(sessionId);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);
  useEffect(() => {
    setEditing(false);
  }, [sessionId]);

  const commitRename = useCallback(() => {
    const next = draft.trim();
    setEditing(false);
    if (!sessionId || !next || next === meta?.name) return;
    renameSession(sessionId, next);
  }, [draft, sessionId, meta?.name, renameSession]);

  const newSession = useCallback(() => {
    useHomeStore.getState().openHome({ contextSessionId: useSessionStore.getState().activeSessionId });
  }, []);

  const copyLink = useCallback(() => {
    if (!sessionId) return;
    const { origin, pathname, search } = window.location;
    void copy(`${origin}${pathname}${search}#/s/${sessionId}`);
  }, [sessionId, copy]);

  const pinned = Boolean(meta?.pinned);

  return (
    <div
      data-testid="session-header"
      className="flex h-12 shrink-0 items-center gap-1.5 overflow-y-hidden border-b border-border-primary bg-bg-secondary px-2 sm:px-3"
    >
      {/* 窄屏：最左边是打开侧栏抽屉的 ☰（原型 .narrow 的 home-menu） */}
      <button
        type="button"
        data-testid="session-header-menu"
        title={t("sidebar.openSessionList", "打开会话列表")}
        aria-label={t("sidebar.openSessionList", "打开会话列表")}
        onClick={() => useLayoutStore.getState().showSession()}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary sm:hidden"
      >
        <Menu className="h-4 w-4" />
      </button>
      <button
        type="button"
        data-testid="session-header-new"
        title={t("sessionHeader.new")}
        aria-label={t("sessionHeader.new")}
        onClick={newSession}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
      >
        <Plus className="h-4 w-4" />
      </button>

      {editing ? (
        <input
          ref={inputRef}
          data-testid="session-header-title-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") setEditing(false);
          }}
          className="h-7 w-64 min-w-0 rounded-md border border-border-focus bg-bg-primary px-2 text-[13px] text-text-primary focus:outline-none"
        />
      ) : (
        <button
          type="button"
          data-testid="session-header-title"
          title={t("sessionHeader.renameHint")}
          onClick={() => {
            setDraft(meta?.name ?? "");
            setEditing(true);
          }}
          className="min-w-0 flex-1 truncate rounded-md py-0.5 text-left text-[13.5px] font-semibold text-text-primary hover:bg-bg-tertiary max-sm:hidden"
        >
          {meta?.name?.trim() ? meta.name : t("sessionHeader.untitled")}
        </button>
      )}

      {/* 桌面：标题 flex-1 把胶囊推到右边；手机：标题不画、胶囊可缩可横滚，右边的铃铛 / 链接 / 置顶永远露着（原型 .narrow） */}
      <div className="flex min-w-0 shrink items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <SessionChips sessionId={sessionId} switchable testIdPrefix="session-chip" />
      </div>

      {sessionId && (
        <span className="flex shrink-0 items-center gap-0.5" data-testid="session-header-tools">
          {delegation.stats && <DelegationBadge stats={delegation.stats} onClick={delegation.onClick} />}
          <UIPendingCenter />
          <NotificationCenter />
          <ChangeReviewBell />
        </span>
      )}

      <button
        type="button"
        data-testid="session-header-copy-link"
        title={t("sessionHeader.copyLink")}
        aria-label={t("sessionHeader.copyLink")}
        onClick={copyLink}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
      >
        <Link2 className="h-4 w-4" />
      </button>
      <button
        type="button"
        data-testid="session-header-pin"
        data-pinned={pinned ? "true" : "false"}
        title={pinned ? t("sessionHeader.unpin") : t("sessionHeader.pin")}
        aria-label={pinned ? t("sessionHeader.unpin") : t("sessionHeader.pin")}
        aria-pressed={pinned}
        onClick={() => sessionId && togglePinSession(sessionId)}
        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-bg-tertiary ${
          pinned ? "text-accent" : "text-text-tertiary hover:text-text-primary"
        }`}
      >
        <Pin className="h-4 w-4" />
      </button>
    </div>
  );
}
