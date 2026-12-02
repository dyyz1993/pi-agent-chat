import { useState, useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Check, X } from "lucide-react";
import { useGitStore } from "../../stores/use-git-store";
import { useExplorerStore } from "../../stores/use-explorer-store";

/**
 * Git commit message input — VS Code style.
 * 有暂存改动、或点了头部的「提交」键才画（原型 v7 默认不画输入框）；自包含：只依赖 useGitStore + useExplorerStore。
 */
export function GitCommitInput({
  autoFocus = false,
  onCloseIfEmpty,
}: {
  autoFocus?: boolean;
  /** 没有暂存改动时允许收起（Esc / 点 ×），有暂存改动时始终画 */
  onCloseIfEmpty?: () => void;
}) {
  const { t } = useTranslation("git");
  const staged = useGitStore((s) => s.staged);
  const loadingAction = useGitStore((s) => s.loadingAction);
  const commit = useGitStore((s) => s.commit);
  const currentPath = useExplorerStore((s) => s.currentPath);

  const [message, setMessage] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 点「提交」打开时自动聚焦（有暂存改动时它本来就在，不抢焦点）
  useEffect(() => {
    if (autoFocus && staged.length > 0) inputRef.current?.focus();
  }, [autoFocus, staged.length]);

  const handleSubmit = useCallback(() => {
    const trimmed = message.trim();
    if (!trimmed || staged.length === 0) return;
    commit(currentPath, trimmed);
    setMessage("");
  }, [message, staged.length, commit, currentPath]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleSubmit();
        return;
      }
      if (e.key === "Escape" && !message.trim() && staged.length === 0) {
        onCloseIfEmpty?.();
      }
    },
    [handleSubmit, message, staged.length, onCloseIfEmpty],
  );

  if (staged.length === 0 && !autoFocus) return null;
  // 点了「提交」但没有暂存改动：提示先暂存，而不是给一个提交不了的输入框
  if (staged.length === 0) {
    return (
      <div className="flex items-center gap-2 border-b border-border-secondary px-3 py-2 text-xs text-text-tertiary" data-testid="git-commit-input-empty">
        <span className="min-w-0 flex-1">{t("nothingStaged")}</span>
        {onCloseIfEmpty ? (
          <button
            type="button"
            onClick={onCloseIfEmpty}
            className="rounded p-0.5 hover:bg-bg-tertiary hover:text-text-primary"
            aria-label={t("closeCommitInput")}
            title={t("closeCommitInput")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    );
  }

  const isCommitting = loadingAction === "commit";

  return (
    <div className="border-b border-border-secondary p-2" data-testid="git-commit-input">
      <textarea
        ref={inputRef}
        className="w-full rounded border border-border-secondary bg-bg-primary px-2 py-1.5 text-xs text-text-primary placeholder:text-text-tertiary resize-none outline-none focus:border-accent transition-colors"
        rows={3}
        placeholder={t("commitPlaceholder")}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={isCommitting}
        data-testid="git-commit-message"
      />
      <button
        className="mt-1.5 w-full flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-[var(--color-accent-strong)] hover:bg-[var(--color-accent-hover)] text-text-inverse"
        onClick={handleSubmit}
        disabled={!message.trim() || isCommitting}
        data-testid="git-commit-submit"
      >
        <Check className="h-3.5 w-3.5" />
        {isCommitting ? t("committing") : t("commit")}
      </button>
    </div>
  );
}
