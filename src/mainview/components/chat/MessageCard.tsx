import { memo, useCallback } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useTurnStore, EMPTY_SET } from "../../stores/use-turn-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useChatNavStore } from "../../stores/use-chat-nav-store";
import {
  MessageBubble,
  MEMORY_HIDDEN_IN_CHAT,
  MEMORY_CUSTOM_TYPES,
  isLspCustomType,
  isLspVisibleInChat,
} from "./MessageBubble";
import type { ChatMessage } from "../../types";
import { getCustomTypeIcon } from "./tool-icon-map";
import { GoalCompleteCard } from "./GoalCompleteCard";
import { extractModelSwitchData, ModelSwitchCard } from "./ModelSwitchCard";
import {
  type MessageCardProps,
  ROLE_CONFIG,
  ENTRY_DEFAULT,
  formatTime,
  isRecoverableBoundaryStopReason,
} from "./message-card-helpers";
import { HeaderActions } from "./MessageCardHeader";
import { ErrorMessageCard } from "./ErrorMessageCard";
import {
  formatBashBackgroundReason,
  formatBashBackgroundTrigger,
  isBashBackgroundProcessType,
  normalizeBashBackgroundProcess,
} from "./bash-background-process";
import { RunResumeCard } from "./RunResumeCard";
import { isRunResumeType } from "./run-resume";
import {
  CHAT_CARD_HEADER_BASE_CLASS,
  CHAT_CARD_INTERACTIVE_SHELL_CLASS,
  CHAT_CARD_SHELL_CLASS,
} from "./chat-layout-classes";

const COLLAPSED_PREVIEW_LIMIT = 120;

function CollapseIcon({ collapsed }: { collapsed: boolean }) {
  return collapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />;
}

function cleanPreviewText(value: string | null | undefined): string | null {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.slice(0, COLLAPSED_PREVIEW_LIMIT);
}

function getCustomBlockPreview(block: Extract<ChatMessage["content"][number], { type: "custom" }>) {
  if (MEMORY_HIDDEN_IN_CHAT.has(block.customType)) return null;
  if (isLspCustomType(block.customType) && !isLspVisibleInChat(block.customType)) return null;

  if (isBashBackgroundProcessType(block.customType)) {
    const data = normalizeBashBackgroundProcess(block.data);
    if (!data) return null;
    return cleanPreviewText(
      [
        formatBashBackgroundReason(data),
        formatBashBackgroundTrigger(data.backgroundTrigger),
        data.duration,
        data.command,
      ]
        .filter(Boolean)
        .join(" · "),
    );
  }

  if (
    MEMORY_CUSTOM_TYPES.has(block.customType) ||
    block.customType === "step_snapshot" ||
    block.customType === "pi-goal-complete"
  ) {
    return cleanPreviewText(block.customType);
  }

  return null;
}

function getCollapsedPreview(message: ChatMessage, emptyText: string): string {
  for (const block of message.content) {
    switch (block.type) {
      case "text": {
        const preview = cleanPreviewText(block.text);
        if (preview) return preview;
        break;
      }
      case "thinking": {
        const preview = cleanPreviewText(`思考: ${block.thinking}`);
        if (preview) return preview;
        break;
      }
      case "toolCall": {
        const preview = cleanPreviewText(`${block.name}: ${block.input}`);
        if (preview) return preview;
        break;
      }
      case "toolResult": {
        const preview = cleanPreviewText(`${block.toolName}: ${block.content}`);
        if (preview) return preview;
        break;
      }
      case "toolExecution": {
        const preview = cleanPreviewText(
          block.description ?? block.output ?? `${block.toolName} · ${block.status}`,
        );
        if (preview) return preview;
        break;
      }
      case "custom": {
        const preview = getCustomBlockPreview(block);
        if (preview) return preview;
        break;
      }
      case "compactionSummary": {
        const preview = cleanPreviewText(block.summary);
        if (preview) return preview;
        break;
      }
      case "imageBlock": {
        const preview = cleanPreviewText(block.alt ? `图片: ${block.alt}` : "图片");
        if (preview) return preview;
        break;
      }
      case "uiInteraction": {
        const preview = cleanPreviewText(
          block.title ?? block.message ?? block.toolName ?? block.method,
        );
        if (preview) return preview;
        break;
      }
    }
  }

  return emptyText;
}

export const MessageCard = memo(function MessageCard({
  message,
  cardLabel,
  prevBarColor,
  mergedResultData,
  hiddenBlockIndexes,
  chrome = "full",
  turnPart,
}: MessageCardProps) {
  const { t } = useTranslation("chat");
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const toggleCollapse = useTurnStore((s) => s.toggleCollapse);
  const toggleMessageSelection = useTurnStore((s) => s.toggleMessageSelection);
  const batchMode = useChatNavStore(
    useCallback((s) => (sessionId ? s.batchModeBySession[sessionId] === true : false), [sessionId]),
  );

  const isCollapsed = useTurnStore(
    useCallback(
      (s) =>
        sessionId
          ? (s.collapsedMessageIdsBySession[sessionId] ?? EMPTY_SET).has(message.id)
          : false,
      [sessionId, message.id],
    ),
  );
  const isSelected = useTurnStore(
    useCallback(
      (s) =>
        sessionId ? (s.selectedMessageIdsBySession[sessionId] ?? EMPTY_SET).has(message.id) : false,
      [sessionId, message.id],
    ),
  );

  const handleToggleCollapse = useCallback(() => {
    toggleCollapse(message.id);
  }, [message.id, toggleCollapse]);

  const renderRole =
    message.role === "error" && isRecoverableBoundaryStopReason(message.stopReason)
      ? "assistant"
      : message.role;
  const displayMessage =
    renderRole === "assistant" && message.role === "error"
      ? ({ ...message, role: "assistant" as const } satisfies ChatMessage)
      : message;
  const isUser = renderRole === "user";
  const isAssistant = renderRole === "assistant";
  const isCompaction = renderRole === "compactionSummary";
  const timeStr = formatTime(message.timestamp);
  const collapseButtonLabel = isCollapsed ? t("expand") : t("collapse");

  const hasCustomContent = message.content.some((b) => b.type === "custom");
  const customBlock = message.content.find(
    (b): b is Extract<typeof b, { type: "custom" }> => b.type === "custom",
  );

  // Skip rendering entirely for custom entries where all blocks are hidden
  if (hasCustomContent) {
    const allHidden = message.content.every((b) => {
      if (b.type !== "custom") return false;
      if (MEMORY_HIDDEN_IN_CHAT.has(b.customType)) return true;
      if (isLspCustomType(b.customType) && !isLspVisibleInChat(b.customType)) return true;
      if (
        !MEMORY_CUSTOM_TYPES.has(b.customType) &&
        !isLspCustomType(b.customType) &&
        !isBashBackgroundProcessType(b.customType) &&
        !isRunResumeType(b.customType) &&
        b.customType !== "step_snapshot" &&
        b.customType !== "pi-goal-complete" &&
        b.customType !== "model_changed"
      )
        return true;
      return false;
    });
    if (allHidden) return null;
  }

  if (hasCustomContent && customBlock && customBlock.customType === "model_changed") {
    const switchData = extractModelSwitchData((customBlock as { data?: unknown }).data);
    if (!switchData) return null;
    return (
      <ModelSwitchCard
        data={switchData}
        messageId={message.id}
        timestamp={message.timestamp}
        sessionId={sessionId}
      />
    );
  }

  if (hasCustomContent && customBlock && customBlock.customType === "pi-goal-complete") {
    return (
      <div data-msg-card-id={message.id} className={CHAT_CARD_SHELL_CLASS}>
        <GoalCompleteCard data={(customBlock as { data?: unknown }).data} blockId={message.id} />
      </div>
    );
  }

  // 「已继续」胶囊：和模型切换胶囊一样是无头部的居中小卡，不套通用的 entry 卡
  if (hasCustomContent && customBlock && isRunResumeType(customBlock.customType)) {
    return (
      <div data-msg-card-id={message.id} className={CHAT_CARD_SHELL_CLASS}>
        <RunResumeCard data={(customBlock as { data?: unknown }).data} />
      </div>
    );
  }

  if (
    hasCustomContent &&
    customBlock &&
    (MEMORY_CUSTOM_TYPES.has(customBlock.customType) || customBlock.customType === "step_snapshot")
  ) {
    return (
      <div data-msg-card-id={message.id} className={CHAT_CARD_SHELL_CLASS}>
        <MessageBubble
          message={message}
          mergedResultData={mergedResultData}
          hiddenBlockIndexes={hiddenBlockIndexes}
        />
      </div>
    );
  }

  if (renderRole === "error") {
    const textBlock = message.content.find(
      (b): b is Extract<typeof b, { type: "text" }> => b.type === "text",
    );
    const fullText = textBlock?.text ?? "Unknown error";
    const lines = fullText.split("\n");
    const title = lines[0];
    const detail = lines.slice(1).join("\n").trim();
    return (
      <ErrorMessageCard
        message={message}
        title={title}
        detail={detail}
        stopReason={message.stopReason}
      />
    );
  }

  if (isCompaction) {
    return (
      <div data-msg-card-id={message.id} className={CHAT_CARD_SHELL_CLASS}>
        <MessageBubble
          message={message}
          mergedResultData={mergedResultData}
          hiddenBlockIndexes={hiddenBlockIndexes}
        />
      </div>
    );
  }

  const isEntry = hasCustomContent && customBlock;
  const collapseButton = (
    <button
      onClick={(e) => {
        e.stopPropagation();
        handleToggleCollapse();
      }}
      className="p-0.5 text-text-tertiary hover:text-text-primary transition-colors shrink-0"
      title={collapseButtonLabel}
      aria-label={collapseButtonLabel}
    >
      <CollapseIcon collapsed={isCollapsed} />
    </button>
  );

  // ===== 用户消息（原型 v7 的 .msg.user：「你」头像 + 紫色气泡，没有行头 / 色条 / 时间）=====
  if (isUser && !isEntry) {
    return (
      <div
        data-msg-card-id={message.id}
        data-chrome={chrome}
        className={`group/msgcard relative flex w-full items-start gap-2.5 py-1 pr-2 transition-colors ${
          isSelected ? "bg-status-error/[0.06]" : ""
        }`}
      >
        {batchMode ? (
          <div className="flex h-7 w-7 shrink-0 items-center">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => toggleMessageSelection(message.id)}
              onClick={(e) => e.stopPropagation()}
              className="w-3 h-3 rounded border border-border-secondary accent-status-success shrink-0 cursor-pointer"
            />
          </div>
        ) : (
          <span
            aria-hidden="true"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-bg-tertiary text-xs text-text-secondary"
          >
            {t("messageCard.you")}
          </span>
        )}
        <div className="relative min-w-0 flex-1 rounded-xl bg-accent-muted px-3 py-[9px]">
          {/* 悬停才有（手机常显）：折叠 · 回滚 / 分叉 · 时间；复制键在 MessageBubble 里（最右） */}
          <div className="absolute -top-0.5 right-8 z-10 flex items-center gap-0.5 opacity-100 transition-opacity md:opacity-0 md:group-hover/msgcard:opacity-100">
            {collapseButton}
            <HeaderActions message={message} isUserCard={isUser} />
            <span className="text-xs text-text-tertiary">{timeStr}</span>
          </div>
          {isCollapsed ? (
            <div className="text-xs italic leading-relaxed text-text-tertiary">
              {getCollapsedPreview(message, t("emptyTurn"))}
            </div>
          ) : (
            <MessageBubble
              message={displayMessage}
              mergedResultData={mergedResultData}
              hiddenBlockIndexes={hiddenBlockIndexes}
            />
          )}
        </div>
      </div>
    );
  }

  // ===== 轮里的助手卡（原型 .abody）：最终回答 = 描边气泡卡；「过程」里的步骤 = 不套气泡（工具卡自己带描边）=====
  if (chrome === "body" && !isEntry) {
    const isBubble = turnPart !== "step";
    return (
      <div
        data-msg-card-id={message.id}
        data-chrome="body"
        data-turn-part={turnPart ?? undefined}
        className={`group/msgcard relative w-full min-w-0 transition-colors ${
          isBubble ? "rounded-xl border border-border-primary bg-bg-elevated py-1.5" : "py-0.5"
        } ${
          isSelected ? "bg-status-error/[0.06]" : ""
        }`}
      >
        {isSelected && (
          <div className="pointer-events-none absolute inset-0 rounded-xl bg-status-error/15 z-10" />
        )}
        {/* 批量模式开着时选择框还得在，不然这条消息选不中 */}
        {batchMode && (
          <div className="flex items-center px-2 pt-1">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => toggleMessageSelection(message.id)}
              onClick={(e) => e.stopPropagation()}
              className="w-3 h-3 rounded border border-border-secondary accent-status-success shrink-0 cursor-pointer"
            />
          </div>
        )}
        {isCollapsed ? (
          <div className="px-3 py-1 text-xs italic leading-relaxed text-text-tertiary">
            {getCollapsedPreview(message, t("emptyTurn"))}
          </div>
        ) : (
          <MessageBubble
            message={displayMessage}
            mergedResultData={mergedResultData}
            hiddenBlockIndexes={hiddenBlockIndexes}
            showMeta={false}
            compact={turnPart === "step"}
          />
        )}
      </div>
    );
  }

  // ===== 其余（没有轮容器的独立卡：压缩摘要等）：保留卡头，照旧 =====
  let label = isUser
    ? t("messageCard.you")
    : (message.model ?? message.provider ?? t("messageCard.assistant"));
  let IconComp;
  let labelColor: string;
  let barColor: string;
  let bgColor: string;

  if (isEntry) {
    barColor = ENTRY_DEFAULT.barColor;
    bgColor = ENTRY_DEFAULT.bgColor;
    if (prevBarColor === ENTRY_DEFAULT.barColor) {
      barColor = ENTRY_DEFAULT.altBarColor;
      bgColor = ENTRY_DEFAULT.altBgColor;
    }
    const iconEntry = getCustomTypeIcon(customBlock.customType);
    IconComp = iconEntry.icon;
    labelColor = iconEntry.color;
    label = cardLabel ?? iconEntry.label;
  } else {
    const roleCfg =
      (renderRole in ROLE_CONFIG
        ? ROLE_CONFIG[renderRole as keyof typeof ROLE_CONFIG]
        : ROLE_CONFIG.assistant) ?? ROLE_CONFIG.assistant;
    IconComp = roleCfg.icon;
    labelColor = roleCfg.color;
    barColor = roleCfg.barColor;
    bgColor = roleCfg.bgColor;
  }

  const collapseAtStart = isEntry;
  const collapseAtEnd = isAssistant;

  return (
    <div
      data-msg-card-id={message.id}
      data-chrome={chrome}
      className={`${CHAT_CARD_INTERACTIVE_SHELL_CLASS} ${isSelected ? "bg-status-error/[0.06]" : bgColor}`}
    >
      {isSelected && (
        <div className="absolute inset-0 bg-status-error/15 pointer-events-none z-10 rounded-sm" />
      )}
      {/* Header: checkbox + label + timestamp */}
      <div className={`${CHAT_CARD_HEADER_BASE_CLASS} ${isSelected ? "border-l-status-error" : barColor}`}>
        {!isEntry && (
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => toggleMessageSelection(message.id)}
            onClick={(e) => e.stopPropagation()}
            className="w-3 h-3 rounded border border-border-secondary accent-status-success shrink-0 cursor-pointer"
          />
        )}
        {collapseAtStart && collapseButton}
        {isEntry && MEMORY_CUSTOM_TYPES.has(customBlock?.customType ?? "") ? null : (
          <span className={`flex items-center gap-1 text-xs font-medium ${labelColor}`}>
            <IconComp className="w-3 h-3" />
            <span>{label}</span>
          </span>
        )}
        <div className="flex items-center gap-0.5 ml-auto shrink-0">
          {collapseAtEnd && collapseButton}
          <span className="text-xs text-text-tertiary">{timeStr}</span>
        </div>
      </div>
      {isCollapsed ? (
        <div
          className={`relative z-20 border-l-[3px] ${isSelected ? "border-l-status-error" : barColor} px-3 py-1 text-xs text-text-tertiary italic leading-relaxed`}
        >
          {getCollapsedPreview(message, t("emptyTurn"))}
        </div>
      ) : (
        <div className="relative z-20">
          <MessageBubble
            message={displayMessage}
            mergedResultData={mergedResultData}
            hiddenBlockIndexes={hiddenBlockIndexes}
          />
        </div>
      )}
    </div>
  );
});
