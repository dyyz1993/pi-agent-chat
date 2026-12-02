import {
  useState,
  useRef,
  useEffect,
  useCallback,
  forwardRef,
  useImperativeHandle,
  memo,
} from "react";
import { X, Maximize2, Minimize2, ChevronUp, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useInputHistory } from "../../hooks/use-input-history";
import { useChatStore } from "../../stores/use-chat-store";
import { useAttachmentStore } from "../../stores/use-attachment-store";
import { shouldPasteTextAsPlaceholder } from "../../lib/composer-paste";

export interface InputBarHandle {
  send: () => void;
  blur: () => void;
  focus: () => void;
}

interface InputBarProps {
  onSend?: () => void;
  disabled?: boolean;
  /**
   * Gate applied to the send action (Enter key). Mirrors the send button's
   * sendDisabled in ChatPanel (agentReady, aborting, permission pending...).
   * `disabled` only blocks typing/composer interaction — before this prop,
   * Enter bypassed the agentReady gate and sent while agent.start was still
   * in flight (duplicate-spawn race on new sessions).
   */
  sendDisabled?: boolean;
  sessionId?: string;
  placeholder?: string;
  historyEnabled?: boolean;
  hasExternalContent?: boolean;
  embedded?: boolean;
  onPasteTextAsPlaceholder?: (text: string) => boolean;
  onTriggerPopup?: (mode: "at" | "slash") => void;
  popupOpen?: boolean;
  onPopupConfirm?: () => void;
  onPopupCancel?: () => void;
  onPopupArrowUp?: () => void;
  onPopupArrowDown?: () => void;
  goalMode?: boolean;
  goalDraft?: string;
  onGoalDraftChange?: (text: string) => void;
}

const COLLAPSED_INPUT_HEIGHT = 72;
const EXPANDED_INPUT_HEIGHT = 200;

export const InputBar = memo(
  forwardRef<InputBarHandle, InputBarProps>(function InputBar(
    {
      onSend,
      disabled = false,
      sendDisabled = false,
      sessionId = "",
      placeholder,
      historyEnabled = true,
      hasExternalContent = false,
      embedded = false,
      onPasteTextAsPlaceholder,
      onTriggerPopup,
      popupOpen = false,
      onPopupConfirm,
      onPopupCancel,
      onPopupArrowUp,
      onPopupArrowDown,
      goalMode = false,
      goalDraft = "",
      onGoalDraftChange,
    },
    ref,
  ) {
    const { t } = useTranslation("chat");
    const [expanded, setExpanded] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const inputText = useChatStore((s) => s.inputText);
    const setInputText = useChatStore((s) => s.setInputText);
    const attachmentCount = useAttachmentStore((s) => s.attachments.length);

    const effectiveValue = goalMode ? goalDraft : inputText;
    const setEffectiveValue = useCallback(
      (next: string) => {
        if (goalMode) {
          onGoalDraftChange?.(next);
          return;
        }
        setInputText(next);
      },
      [goalMode, onGoalDraftChange, setInputText],
    );

    const valueRef = useRef(effectiveValue);
    valueRef.current = effectiveValue;

    const {
      saveToHistory,
      navigatePrev,
      navigateNext,
      clearHistory,
      resetIndex,
      hasPrev,
      hasNext,
    } = useInputHistory(sessionId);

    const disabledRef = useRef(disabled);
  /** 发送被门控时的时间戳提示（输入框上方短暂显示，静默吞 Enter 的可见反馈） */
  const [sendBlockedHint, setSendBlockedHint] = useState(0);
    disabledRef.current = disabled;
    const sendDisabledRef = useRef(sendDisabled);
    sendDisabledRef.current = sendDisabled;
    const onSendRef = useRef(onSend);
    onSendRef.current = onSend;
    const onPasteTextAsPlaceholderRef = useRef(onPasteTextAsPlaceholder);
    onPasteTextAsPlaceholderRef.current = onPasteTextAsPlaceholder;

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent) => {
        if (popupOpen) {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onPopupConfirm?.();
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            onPopupCancel?.();
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            onPopupArrowUp?.();
            return;
          }
          if (e.key === "ArrowDown") {
            e.preventDefault();
            onPopupArrowDown?.();
            return;
          }
        }
        if (e.key === "ArrowUp" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
          if (!historyEnabled) return;
          const el = e.currentTarget as HTMLTextAreaElement;
          if (el.selectionStart === 0 && el.selectionEnd === 0) {
            e.preventDefault();
            const prevText = navigatePrev();
            if (prevText !== null) setInputText(prevText);
          }
          return;
        }
        if (e.key === "ArrowDown" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
          if (!historyEnabled) return;
          const el = e.currentTarget as HTMLTextAreaElement;
          const len = el.value.length;
          if (el.selectionStart === len && el.selectionEnd === len) {
            e.preventDefault();
            const nextText = navigateNext();
            if (nextText !== null) setInputText(nextText);
          }
          return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          const val = valueRef.current;
          if (
            !disabledRef.current &&
            !sendDisabledRef.current &&
            (val.trim() || hasExternalContent)
          ) {
            if (historyEnabled && val.trim()) saveToHistory(val.trim());
            onSendRef.current?.();
          } else if (val.trim() && !disabledRef.current && sendDisabledRef.current) {
            // 发送被门控（新会话早期窗口模型未就绪等）：此前静默吞 Enter —— 轻提示
            setSendBlockedHint(Date.now());
          }
        }
      },
      [
        saveToHistory,
        popupOpen,
        onPopupConfirm,
        onPopupCancel,
        onPopupArrowUp,
        onPopupArrowDown,
        navigatePrev,
        navigateNext,
        setInputText,
        historyEnabled,
        hasExternalContent,
      ],
    );

    const onTriggerPopupRef = useRef(onTriggerPopup);
    onTriggerPopupRef.current = onTriggerPopup;
    const onPopupCancelRef = useRef(onPopupCancel);
    onPopupCancelRef.current = onPopupCancel;

    const syncTextareaValue = useCallback(
      (next: string) => {
        const prev = valueRef.current;
        if (next === prev) return;
        setEffectiveValue(next);
        resetIndex();

        const isSingleCharAdded = prev.length === next.length - 1;
        if (isSingleCharAdded) {
          const added = next[next.length - 1];

          if (popupOpen && added === " ") {
            onPopupCancelRef.current?.();
            return;
          }

          if (added === "@" || added === "/") {
            const insertPos = next.length - 1;
            const canTrigger = insertPos === 0 || next[insertPos - 1] === " ";
            if (canTrigger) {
              onTriggerPopupRef.current?.(added === "@" ? "at" : "slash");
            }
          }
        }
      },
      [setEffectiveValue, resetIndex, popupOpen],
    );

    const handleChange = useCallback(
      (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        syncTextareaValue(e.target.value);
      },
      [syncTextareaValue],
    );

    useEffect(() => {
      const el = textareaRef.current;
      if (!el) return;

      const syncFromDom = () => {
        syncTextareaValue(el.value);
      };
      const syncAfterNativeEdit = () => {
        requestAnimationFrame(syncFromDom);
      };

      el.addEventListener("input", syncFromDom);
      el.addEventListener("compositionend", syncAfterNativeEdit);
      el.addEventListener("beforeinput", syncAfterNativeEdit);
      return () => {
        el.removeEventListener("input", syncFromDom);
        el.removeEventListener("compositionend", syncAfterNativeEdit);
        el.removeEventListener("beforeinput", syncAfterNativeEdit);
      };
    }, [syncTextareaValue]);

    const handlePaste = useCallback(
      (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const handler = onPasteTextAsPlaceholderRef.current;
        if (!handler) return;
        const items = Array.from(e.clipboardData?.items ?? []);
        if (items.some((item) => item.kind === "file")) return;

        const text = e.clipboardData?.getData("text/plain") ?? "";
        if (!shouldPasteTextAsPlaceholder(text)) return;

        if (handler(text)) {
          e.preventDefault();
          resetIndex();
          requestAnimationFrame(() => textareaRef.current?.focus());
        }
      },
      [resetIndex],
    );

    const handleClear = useCallback(() => {
      setEffectiveValue("");
      if (!goalMode) {
        clearHistory();
        resetIndex();
      }
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
        textareaRef.current.style.height = `${expanded ? EXPANDED_INPUT_HEIGHT : COLLAPSED_INPUT_HEIGHT}px`;
      }
    }, [setEffectiveValue, goalMode, expanded, clearHistory, resetIndex]);

    const toggleExpand = useCallback(() => {
      setExpanded((prev) => !prev);
    }, []);

    const handleNavPrev = useCallback(() => {
      const prevText = navigatePrev();
      if (prevText !== null) setInputText(prevText);
    }, [navigatePrev, setInputText]);

    const handleNavNext = useCallback(() => {
      const nextText = navigateNext();
      if (nextText !== null) setInputText(nextText);
    }, [navigateNext, setInputText]);

    const send = useCallback(() => {
      const val = valueRef.current;
      if (!val.trim() && !hasExternalContent) return;
      if (historyEnabled && val.trim()) saveToHistory(val.trim());
      onSendRef.current?.();
    }, [saveToHistory, historyEnabled, hasExternalContent]);

    const blur = useCallback(() => {
      textareaRef.current?.blur();
    }, []);

    const focus = useCallback(() => {
      textareaRef.current?.focus();
    }, []);

    useImperativeHandle(ref, () => ({ send, blur, focus }), [send, blur, focus]);

    const maxHeight = expanded ? undefined : 120;

    useEffect(() => {
      const el = textareaRef.current;
      if (!el) return;
      const rafId = requestAnimationFrame(() => {
        el.style.height = "auto";
        el.style.height = expanded
          ? `${Math.max(el.scrollHeight, EXPANDED_INPUT_HEIGHT)}px`
          : `${Math.min(el.scrollHeight, maxHeight ?? 160)}px`;
      });
      return () => cancelAnimationFrame(rafId);
    }, [effectiveValue, expanded, maxHeight]);

    const hasContent = effectiveValue.trim().length > 0;

    return (
      <div
        className={`flex-1 overflow-hidden transition-colors ${
          embedded
            ? goalMode
              ? "bg-accent/5"
              : "bg-transparent"
            : goalMode
              ? "rounded-lg border border-accent/40 bg-accent/5 focus-within:border-accent focus-within:shadow-sm"
              : "rounded-lg border border-border-primary bg-bg-elevated/95 focus-within:border-border-focus focus-within:shadow-sm"
        }`}
        style={{
          minHeight: expanded ? `${EXPANDED_INPUT_HEIGHT}px` : `${COLLAPSED_INPUT_HEIGHT}px`,
        }}
      >
        <div className="relative h-full flex">
          {sendBlockedHint > 0 && Date.now() - sendBlockedHint < 4000 && (
            <div
              data-testid="send-blocked-hint"
              className="absolute -top-7 left-2 z-10 text-[11px] text-text-tertiary bg-bg-secondary border border-border-primary rounded px-2 py-0.5 pointer-events-none"
            >
              {t("chat:sendBlockedHint")}
            </div>
          )}
          <textarea
            data-testid="chat-input"
            ref={textareaRef}
            value={effectiveValue}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            disabled={disabled}
            rows={1}
            placeholder={
              placeholder ??
              (attachmentCount > 0
                ? t("inputPlaceholderWithAttachment", { count: attachmentCount })
                : t("inputPlaceholder"))
            }
            className="flex-1 px-3 py-2 text-sm bg-transparent text-text-primary resize-none outline-none placeholder:text-text-tertiary"
            style={{
              maxHeight: expanded ? "none" : `${maxHeight}px`,
              minHeight: expanded ? `${EXPANDED_INPUT_HEIGHT}px` : `${COLLAPSED_INPUT_HEIGHT}px`,
            }}
          />
          {/* 清空 / 展开 / 历史上下翻 这列小控件只在非 embedded 时画：embedded = 放进原型的 .composer 卡片里
              （首页 + 聊天视图），卡片自己有胶囊行和发送键，这列在原型里没有（第 4 期 K2/K3 像素对照抓到） */}
          {!embedded && (
          <div className="flex shrink-0 py-1.5 pr-1.5 gap-1.5">
            <div className="flex flex-col">
              <button
                onClick={handleClear}
                className={`w-8 h-8 md:w-5 md:h-5 rounded border flex items-center justify-center transition-colors ${hasContent ? "border-border-primary/80 text-text-secondary hover:text-text-primary hover:border-border-secondary hover:bg-surface-hover" : "border-border-primary/50 text-text-tertiary pointer-events-none"}`}
                title={t("clearInput")}
                aria-label={t("clearInput")}
              >
                <X className="w-4 h-4 md:w-3 md:h-3" />
              </button>
            </div>
            <div
              className={`flex flex-col shrink ${expanded ? "gap-1 justify-start" : "gap-1 justify-start"}`}
            >
              <button
                onClick={toggleExpand}
                className="w-8 h-8 md:w-5 md:h-5 rounded border border-border-primary/80 text-text-secondary hover:text-text-primary hover:border-border-secondary hover:bg-surface-hover transition-colors flex items-center justify-center"
                title={expanded ? t("collapse") : t("expand")}
                aria-expanded={expanded}
                aria-label={expanded ? t("collapseInput") : t("expandInput")}
              >
                {expanded ? (
                  <Minimize2 className="w-4 h-4 md:w-3 md:h-3" />
                ) : (
                  <Maximize2 className="w-4 h-4 md:w-3 md:h-3" />
                )}
              </button>
              <button
                onClick={handleNavPrev}
                disabled={!historyEnabled || !hasPrev}
                className={`w-8 h-8 md:w-5 md:h-5 rounded border flex items-center justify-center transition-colors ${historyEnabled && hasPrev ? "border-border-primary/80 text-text-secondary hover:text-text-primary hover:border-border-secondary hover:bg-surface-hover" : "border-border-primary/50 text-text-tertiary pointer-events-none"}`}
                title={t("collapse")}
                aria-label={t("prevHistory")}
              >
                <ChevronUp className="w-4 h-4 md:w-3 md:h-3" />
              </button>
              <button
                onClick={handleNavNext}
                disabled={!historyEnabled || !hasNext}
                className={`w-8 h-8 md:w-5 md:h-5 rounded border flex items-center justify-center transition-colors ${historyEnabled && hasNext ? "border-border-primary/80 text-text-secondary hover:text-text-primary hover:border-border-secondary hover:bg-surface-hover" : "border-border-primary/50 text-text-tertiary pointer-events-none"}`}
                title={t("expand")}
                aria-label={t("nextHistory")}
              >
                <ChevronDown className="w-4 h-4 md:w-3 md:h-3" />
              </button>
            </div>
          </div>
          )}
        </div>
      </div>
    );
  }),
);
