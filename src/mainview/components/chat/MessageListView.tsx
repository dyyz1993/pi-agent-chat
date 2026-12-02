import { useMemo, memo, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Virtualizer, type VirtualizerHandle } from "virtua";
import { MessageCard } from "./MessageCard";
import { TurnHeader } from "./turns/TurnHeader";
import type { ChatMessage } from "../../types";
import { ALL_MEMORY_TYPE_KEYS } from "./memory-config";
import { MEMORY_HIDDEN_IN_CHAT, isLspCustomType, isLspVisibleInChat } from "./lsp-constants";
import { MEMORY_CUSTOM_TYPES } from "./MemoryCard";
import { isBashBackgroundProcessType } from "./bash-background-process";
import { isRunResumeType } from "./run-resume";
import { CHAT_LIST_ITEM_CLASS } from "./chat-layout-classes";
import { dedupeMemoryInjectMessages, useChatStore } from "../../stores/use-chat-store";
import { useSubagentStore } from "../../stores/use-subagent-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useSettingsStore } from "../../stores/use-settings-store";
import type { CompactionActivity } from "../../stores/use-compaction-store";
import { useCompactionStore } from "../../stores/use-compaction-store";
import { useUIDialogStore } from "../../stores/use-ui-dialog-store";
import { notifyRevealed, useTurnContainerStore } from "../../stores/use-turn-container-store";
import { reorderMemoryMessagesWithinTurns } from "../../lib/chat-memory-turn-order";
import {
  assignTurns,
  deriveTurnStatus,
  isOlderTurn,
  KEEP_RECENT_TURNS,
  type MessageTurnInfo,
  type TurnStatus,
  type TurnSummary,
} from "../../lib/turn-grouping";
import { emptyToolKindCounts, type ToolKindCounts } from "../../lib/tool-row";

const EMPTY_MSGS: ChatMessage[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const MAX_CACHE_SIZE = 10;

interface CacheEntry<T> {
  revision: string;
  result: T;
}

/**
 * Lightweight structural revision key for message arrays.
 * Captures message count + last message id/rendered-content size/state to
 * detect changes that would affect cardMeta/processedMessages caches.
 *
 * IMPORTANT: sums ALL blocks' rendered content sizes, not just the last block.
 * During parallel tool execution, multiple blocks grow simultaneously
 * (e.g. two bash commands streaming output). If we only checked the
 * last block, updates to earlier blocks would be invisible (cache hit
 * with stale data → "waiting" shown forever).
 *
 * Tool args are included because write/edit paths arrive through streamed
 * args before the tool produces output. Omitting args leaves the first empty
 * running card cached until tool_execution_end, so its title/path appears late.
 */
export function computeMessagesRevision(messages: ChatMessage[]): string {
  const n = messages.length;
  if (n === 0) return "0";
  let streamingCount = 0;
  const last = messages[n - 1];
  const blocks = last.content;
  let totalSize = 0;
  let toolState = "";
  for (let i = 0; i < n; i++) {
    if (messages[i].isStreaming) streamingCount++;
  }
  if (blocks.length === 0) return `${n}:${last.id}:0:${streamingCount}`;
  for (const block of blocks) {
    if (block.type === "text") totalSize += block.text.length;
    else if (block.type === "thinking") totalSize += block.thinking.length;
    else if (block.type === "toolExecution") {
      totalSize += (block.args ?? "").length + (block.output ?? "").length;
      toolState += `${block.toolCallId}:${block.status};`;
    }
  }
  return `${n}:${last.id}:${blocks.length}:${totalSize}:${streamingCount}:${toolState}`;
}

const _processedMessagesCache = new Map<string, CacheEntry<ProcessedMessage[]>>();

interface CardMetaEntry {
  cardLabel: string | undefined;
  prevBarColor: string | undefined;
}

const _cardMetaCache = new Map<string, CacheEntry<Map<string, CardMetaEntry>>>();
const MESSAGE_LIST_PROCESSING_VERSION = 3;

function buildCompactionActivityMessage(
  sessionId: string,
  activity: CompactionActivity,
): ChatMessage {
  return {
    id: `__compaction_running__:${sessionId}`,
    role: "compactionSummary",
    content: [
      {
        type: "compactionSummary",
        summary: "",
        status: activity.status,
        reason: activity.reason,
        startedAt: activity.startedAt,
      },
    ],
    timestamp: 0,
    isStreaming: activity.status === "running",
    _local: true,
  };
}

function evictIfNeeded<K, V>(cache: Map<K, V>): void {
  if (cache.size > MAX_CACHE_SIZE) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
}

/**
 * Stable selector: only returns a new reference when message count or
 * last message id actually changes. This prevents unnecessary re-renders
 * when the array is replaced with identical content.
 */
function useStableMessages(source: "main" | "sub"): ChatMessage[] {
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const activeSubId = useSubagentStore((s) => s.activeSubsessionId);

  const selector = useCallback(
    (s: {
      messagesBySession: Record<string, ChatMessage[]>;
      focusMessagesBySession: Record<string, ChatMessage[]>;
      messageViewBySession: Record<string, "tail" | "focus">;
    }) => {
      const targetSessionId = source === "sub" ? activeSubId : sessionId;
      if (!targetSessionId) return EMPTY_MSGS;
      if ((s.messageViewBySession[targetSessionId] ?? "tail") === "focus") {
        return s.focusMessagesBySession[targetSessionId] || EMPTY_MSGS;
      }
      return s.messagesBySession[targetSessionId] || EMPTY_MSGS;
    },
    [activeSubId, sessionId, source],
  );

  return useChatStore(selector);
}

export interface ProcessedMessage {
  msg: ChatMessage;
  mergedResultData?: unknown;
  hide?: boolean;
}

type CustomContentBlock = Extract<ChatMessage["content"][number], { type: "custom" }>;

function getCustomBlock(message: ChatMessage): CustomContentBlock | undefined {
  return message.content.find((block): block is CustomContentBlock => block.type === "custom");
}

function mergeMemoryEntriesIntoMessage(
  target: ChatMessage,
  entries: Array<{ customType: string; data: unknown }>,
): ChatMessage {
  let changed = false;
  const content = target.content.map((block) => {
    if (block.type !== "custom") return block;
    if (block.customType !== "memory_prefetch" && block.customType !== "memory_prefetch_result") {
      return block;
    }

    const data =
      block.data && typeof block.data === "object"
        ? { ...(block.data as Record<string, unknown>) }
        : {};
    const existing = Array.isArray(data._mergedMemoryEntries)
      ? (data._mergedMemoryEntries as Array<{ customType?: unknown; data?: unknown }>)
      : [{ customType: block.customType, data: block.data }];
    changed = true;
    return {
      ...block,
      data: {
        ...data,
        _mergedMemoryEntries: [...existing, ...entries],
      },
    };
  });

  return changed ? { ...target, content } : target;
}

function mergeInstantMemoryInjectsIntoSearch(messages: ChatMessage[]): ChatMessage[] {
  if (messages.length <= 1) return messages;

  const result: ChatMessage[] = [];

  for (let start = 0; start < messages.length; ) {
    const first = messages[start];
    if (first.role !== "user") {
      result.push(first);
      start += 1;
      continue;
    }

    let end = start + 1;
    while (end < messages.length && messages[end].role !== "user") end += 1;

    const turn = messages.slice(start, end);
    let searchIndex = -1;
    for (let i = 1; i < turn.length; i++) {
      const customBlock = getCustomBlock(turn[i]);
      if (!customBlock) continue;
      if (customBlock.customType === "memory_prefetch_result") {
        searchIndex = i;
        break;
      }
      if (searchIndex === -1 && customBlock.customType === "memory_prefetch") {
        searchIndex = i;
      }
    }

    if (searchIndex === -1) {
      result.push(...turn);
      start = end;
      continue;
    }

    const mergedEntries: Array<{ customType: string; data: unknown }> = [];
    const nextTurn: ChatMessage[] = [];

    for (let i = 0; i < turn.length; i++) {
      const msg = turn[i];
      const customBlock = getCustomBlock(msg);
      if (customBlock?.customType === "memory_inject") {
        mergedEntries.push({ customType: customBlock.customType, data: customBlock.data });
        continue;
      }
      nextTurn.push(msg);
    }

    if (mergedEntries.length > 0) {
      const targetId = turn[searchIndex].id;
      const targetIndex = nextTurn.findIndex((msg) => msg.id === targetId);
      if (targetIndex >= 0) {
        nextTurn[targetIndex] = mergeMemoryEntriesIntoMessage(nextTurn[targetIndex], mergedEntries);
      }
    }

    result.push(...nextTurn);
    start = end;
  }

  return result;
}

function isMemoryOnlyCustomMessage(msg: ChatMessage): boolean {
  if (msg.role !== "custom") return false;
  return (
    msg.content.length > 0 &&
    msg.content.every((block) => {
      return block.type === "custom" && ALL_MEMORY_TYPE_KEYS.has(block.customType);
    })
  );
}

export function buildProcessedMessages(
  messages: ChatMessage[],
  showMemoryEntries: boolean,
  options: { hideLeadingOrphanMemoryEntries?: boolean } = {},
): ProcessedMessage[] {
  const visibleMessages: ChatMessage[] = [];
  let hasConversationAnchor = false;

  for (const msg of dedupeMemoryInjectMessages(messages)) {
    const isConversationAnchor = msg.role === "user" || msg.role === "assistant";
    if (
      options.hideLeadingOrphanMemoryEntries === true &&
      !hasConversationAnchor &&
      isMemoryOnlyCustomMessage(msg)
    ) {
      continue;
    }

    const customBlock = msg.content.find(
      (b): b is Extract<(typeof msg)["content"][number], { type: "custom" }> => b.type === "custom",
    );
    if (customBlock && ALL_MEMORY_TYPE_KEYS.has(customBlock.customType) && !showMemoryEntries) {
      continue;
    }

    // Skip custom messages where ALL blocks would be hidden by MessageCard,
    // so we don't render an empty wrapper div in the DOM.
    if (msg.content.some((b) => b.type === "custom")) {
      const allHidden = msg.content.every((b) => {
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
      if (allHidden) continue;
    }

    visibleMessages.push(msg);
    if (isConversationAnchor) {
      hasConversationAnchor = true;
    }
  }

  return reorderMemoryMessagesWithinTurns(mergeInstantMemoryInjectsIntoSearch(visibleMessages)).map(
    (msg) => ({ msg }),
  );
}

export function getProcessedMessagesForSession({
  activeSessionId,
  visibleMessages,
  showMemoryEntries,
  hideLeadingOrphanMemoryEntries = false,
  sessionStatus,
  messagesRevision,
}: {
  activeSessionId?: string;
  visibleMessages: ChatMessage[];
  showMemoryEntries: boolean;
  hideLeadingOrphanMemoryEntries?: boolean;
  sessionStatus?: string;
  messagesRevision?: string;
}): ProcessedMessage[] {
  if (!activeSessionId) {
    return buildProcessedMessages(visibleMessages, showMemoryEntries, {
      hideLeadingOrphanMemoryEntries,
    });
  }

  const revisionBase = messagesRevision ?? computeMessagesRevision(visibleMessages);
  const revision = `${revisionBase}:v:${MESSAGE_LIST_PROCESSING_VERSION}:memory:${showMemoryEntries ? "1" : "0"}:hide-orphan-memory:${hideLeadingOrphanMemoryEntries ? "1" : "0"}:status:${sessionStatus ?? ""}`;
  const cached = _processedMessagesCache.get(activeSessionId);
  if (cached && cached.revision === revision) {
    return cached.result;
  }

  const result = buildProcessedMessages(visibleMessages, showMemoryEntries, {
    hideLeadingOrphanMemoryEntries,
  });
  _processedMessagesCache.set(activeSessionId, { revision, result });
  evictIfNeeded(_processedMessagesCache);
  return result;
}

function getCardLabel(msg: ChatMessage, t: (key: string) => string): string | undefined {
  const hasCustom = msg.content.some((b) => b.type === "custom");
  if (hasCustom) {
    const custom = msg.content.find(
      (b): b is Extract<typeof b, { type: "custom" }> => b.type === "custom",
    );
    if (!custom) return undefined;
    switch (custom.customType) {
      case "bash_background_process":
      case "bash_background_exit":
        return t("sideNav.backgroundProcess");
      case "lsp_diagnostics":
        return "LSP";
      default:
        if (ALL_MEMORY_TYPE_KEYS.has(custom.customType)) return undefined;
        return custom.customType;
    }
  }
  if (msg.role === "user") return t("messageCard.you");
  return t("messageCard.assistant");
}

function getPrevBarColor(messages: ChatMessage[], index: number): string | undefined {
  if (index <= 0) return undefined;
  const prev = messages[index - 1];
  const prevHasCustom = prev.content.some((b) => b.type === "custom");
  if (prevHasCustom) return "border-l-yellow-500/50";
  if (prev.role === "user") return "border-l-blue-500/60";
  return "border-l-emerald-500/50";
}

function buildCardMeta(
  messages: ChatMessage[],
  t: (key: string) => string,
): Map<string, { cardLabel: string | undefined; prevBarColor: string | undefined }> {
  const map = new Map<
    string,
    { cardLabel: string | undefined; prevBarColor: string | undefined }
  >();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    map.set(msg.id, {
      cardLabel: getCardLabel(msg, t),
      prevBarColor: getPrevBarColor(messages, i),
    });
  }
  return map;
}

interface MessageListViewProps {
  /** Which message source to read from store */
  source: "main" | "sub";
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  vlistRef?: React.RefObject<VirtualizerHandle> | React.Ref<VirtualizerHandle>;
  onScroll?: () => void;
  onScrollEnd?: () => void;
  isLoadingMore?: boolean;
  hasMoreMessages?: boolean;
  activeSessionId?: string;
  bufferSize?: number;
}

/**
 * Whether the virtualizer should anchor from the end (`shift`) for this
 * render. True only on the exact commit where older items are prepended
 * (upward page-up): virtua then adjusts scrollOffset synchronously in the
 * same commit, so the viewport stays visually pinned instead of jumping.
 * Appends and replacements keep start anchoring; the previous-first-id
 * baseline is captured in a layout effect after each commit.
 */
export function shouldShiftAnchor(input: {
  prevFirstId: string | null;
  nextFirstId: string | null;
  prevCount: number;
  nextCount: number;
}): boolean {
  if (input.prevFirstId == null || input.nextFirstId == null) return false;
  if (input.prevFirstId === input.nextFirstId) return false;
  return input.nextCount > input.prevCount;
}

/** 一行在轮容器模式下的显示决定（纯函数，单测在 test/unit/components/MessageListView-turns.test.ts）。 */
export interface TurnRowDecision {
  turnId: string;
  /** user / assistant（轮里的助手卡不画自己的头，头在 TurnHeader 上） */
  role: "user" | "assistant";
  /** 整行不渲染（更早的轮折叠着 / 中间消息折在「过程」里） */
  hideRow: boolean;
  /** 这一行的上面画轮头部；null = 不画 */
  header: {
    status: TurnStatus;
    stepCount: number;
    toolCount: number;
    /** 按类别的工具计数（过程开关上的「已读 N · 已执行 N · 已改 N」） */
    kinds: ToolKindCounts;
    processExpanded: boolean;
  } | null;
  /** 这一行里整块不渲染的下标（最终一条在「过程」收起时） */
  hiddenBlockIndexes: ReadonlySet<number>;
  /** 助手卡是哪一段（第 4 期 K3d）：final = 最终回答，step = 「过程」里的中间步骤；user 行为 null */
  part: "final" | "step" | null;
  /** 最终一条上面还要显示「还有 N 个步骤」：过程展开着、但这一轮还有 N 条中间步骤没到展开上限 */
  hiddenSteps: number;
}

const EMPTY_INDEX_SET: ReadonlySet<number> = new Set();

const EMPTY_INDEXES: number[] = [];
const EMPTY_IDS: string[] = [];

export function decideTurnRow(input: {
  info: MessageTurnInfo;
  turn: TurnSummary | null;
  turnCount: number;
  processExpanded: boolean;
  olderTurnsOpen: boolean;
  status: TurnStatus;
  /** 这条如果是中间步骤，它是这一轮中间步骤里的第几条（0 起） */
  stepIndex?: number;
  /** 过程一次只展开这么多条中间步骤（没给 = 不限） */
  stepLimit?: number;
}): TurnRowDecision | null {
  const { info, turn, turnCount, processExpanded, olderTurnsOpen, status, stepIndex, stepLimit } = input;
  if (info.role === "standalone") return null;
  const older = isOlderTurn(info, turnCount);
  if (older && !olderTurnsOpen) {
    return {
      turnId: info.turnId ?? "",
      role: info.role,
      hideRow: true,
      header: null,
      hiddenBlockIndexes: EMPTY_INDEX_SET,
      part: info.role === "assistant" ? (info.isFinal ? "final" : "step") : null,
      hiddenSteps: 0,
    };
  }
  if (info.role === "user") {
    return {
      turnId: info.turnId ?? "",
      role: "user",
      hideRow: false,
      header: null,
      hiddenBlockIndexes: EMPTY_INDEX_SET,
      part: null,
      hiddenSteps: 0,
    };
  }
  const stepCount = turn?.stepCount ?? 0;
  const toolCount = turn?.toolCount ?? 0;
  // 过程一次只展开一页（第 4 期 K6b）：带交互卡的步骤（待审批 / 待选择）不受上限约束，永远露着
  const overLimit = stepIndex !== undefined && stepLimit !== undefined && stepIndex >= stepLimit;
  const intermediateCount = Math.max(0, (turn?.assistantMessageIds.length ?? 1) - 1);
  if (info.isIntermediate) {
    return {
      turnId: info.turnId ?? "",
      role: "assistant",
      hideRow: (!processExpanded && !info.forceVisible) || (overLimit && !info.forceVisible),
      // 「过程」展开时头部跟到第一条中间消息上面；收起时头部在最终一条上
      header:
        info.isFirstAssistant && processExpanded
          ? { status, stepCount, toolCount, kinds: turn?.toolKinds ?? emptyToolKindCounts(), processExpanded }
          : null,
      hiddenBlockIndexes: EMPTY_INDEX_SET,
      part: "step",
      hiddenSteps: 0,
    };
  }
  const singleAssistant = (turn?.assistantMessageIds.length ?? 1) <= 1;
  return {
    turnId: info.turnId ?? "",
    role: "assistant",
    hideRow: false,
    header:
      !processExpanded || singleAssistant
        ? { status, stepCount, toolCount, kinds: turn?.toolKinds ?? emptyToolKindCounts(), processExpanded }
        : null,
    hiddenBlockIndexes: processExpanded ? EMPTY_INDEX_SET : info.hiddenBlockIndexes,
    part: "final",
    hiddenSteps: processExpanded && stepLimit !== undefined ? Math.max(0, intermediateCount - stepLimit) : 0,
  };
}

export const MessageListView = memo(function MessageListView({
  source,
  scrollRef,
  vlistRef,
  onScroll,
  onScrollEnd,
  isLoadingMore,
  hasMoreMessages,
  activeSessionId,
  bufferSize = 800,
}: MessageListViewProps) {
  const messages = useStableMessages(source);
  const { t } = useTranslation("chat");
  const showMemoryEntries = useSettingsStore((s) => s.showMemoryEntries);
  const turnContainers = useSettingsStore((s) => s.turnContainers);
  const sessionStatus = useSessionStore(
    useCallback(
      (s) => (activeSessionId ? s.sessionStatusMap[activeSessionId] : undefined),
      [activeSessionId],
    ),
  );
  // 一问一答：轮的「过程」展开状态 / 更早的轮是否展开（按会话）
  const expandedProcess = useTurnContainerStore((s) =>
    activeSessionId ? (s.expandedProcessBySession[activeSessionId] ?? EMPTY_STRING_SET) : EMPTY_STRING_SET,
  );
  const olderTurnsOpen = useTurnContainerStore((s) =>
    activeSessionId ? s.olderTurnsOpenBySession[activeSessionId] === true : false,
  );
  // 每轮展开到几条（对象每次 moreSteps 都换新，memo 靠它重算）
  const stepLimits = useTurnContainerStore((s) => s.stepLimitByKey);
  const revealRequest = useTurnContainerStore((s) => s.revealRequest);
  // 这个会话还没处理的交互请求（待审批 / 待选择）：用签名字符串选，避免每次渲染新数组。
  // 权限审批在 method 上也是 askUserQuestion，这里记成 "permission" 让状态标签能区分"待审批 / 待选择"
  const pendingMethodsSignature = useUIDialogStore((s) =>
    activeSessionId
      ? s.pending
          .filter((r) => r.sessionId === activeSessionId)
          .map((r) => (r.permissionMeta ? "permission" : r.method))
          .sort()
          .join(",")
      : "",
  );
  const compactionActivity = useCompactionStore(
    useCallback(
      (s) => (activeSessionId ? s.activitiesBySession[activeSessionId] : undefined),
      [activeSessionId],
    ),
  );
  useEffect(() => {
    if (
      source === "main" &&
      activeSessionId &&
      sessionStatus === "compacting" &&
      !compactionActivity
    ) {
      useCompactionStore.getState().markRunning(activeSessionId, "active");
    }
  }, [activeSessionId, compactionActivity, sessionStatus, source]);
  const visibleMessages = useMemo(() => {
    if (source !== "main" || !activeSessionId) {
      return messages;
    }
    const activity = compactionActivity;
    if (!activity || activity.status === "completed") return messages;
    if (
      activity.status !== "running" &&
      messages.some((msg) =>
        msg.content.some(
          (block) =>
            block.type === "compactionSummary" &&
            block.status === activity.status &&
            block.reason === activity.reason,
        ),
      )
    ) {
      return messages;
    }
    if (messages.some((msg) => msg.id === `__compaction_running__:${activeSessionId}`)) {
      return messages;
    }
    return [...messages, buildCompactionActivityMessage(activeSessionId, activity)];
  }, [activeSessionId, compactionActivity, messages, sessionStatus, source]);

  useEffect(() => {
    if (source !== "main" || compactionActivity?.status !== "running") return;
    const scrollEl = scrollRef?.current;
    if (!scrollEl) return;
    const frame = requestAnimationFrame(() => {
      scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [compactionActivity?.startedAt, compactionActivity?.status, scrollRef, source]);

  const messagesRevision = useMemo(
    () => computeMessagesRevision(visibleMessages),
    [visibleMessages],
  );

  const cardMeta = useMemo(() => {
    if (!activeSessionId) return buildCardMeta(visibleMessages, t);
    const revision = `${messagesRevision}:v:${MESSAGE_LIST_PROCESSING_VERSION}:status:${sessionStatus ?? ""}`;
    const cached = _cardMetaCache.get(activeSessionId);
    if (cached && cached.revision === revision) {
      return cached.result;
    }
    const result = buildCardMeta(visibleMessages, t);
    _cardMetaCache.set(activeSessionId, { revision, result });
    evictIfNeeded(_cardMetaCache);
    return result;
  }, [visibleMessages, t, activeSessionId, sessionStatus, messagesRevision]);
  const processedMessages = useMemo(() => {
    const hideLeadingOrphanMemoryEntries =
      source === "main" && [isLoadingMore, hasMoreMessages].some((value) => value === true);

    return getProcessedMessagesForSession({
      activeSessionId,
      visibleMessages,
      showMemoryEntries,
      hideLeadingOrphanMemoryEntries,
      sessionStatus,
      messagesRevision,
    });
  }, [
    activeSessionId,
    hasMoreMessages,
    isLoadingMore,
    messagesRevision,
    sessionStatus,
    showMemoryEntries,
    source,
    visibleMessages,
  ]);

  // 一问一答：消息按轮归组（纯函数，按 processedMessages 的引用缓存）
  const turnGrouping = useMemo(
    () => (turnContainers ? assignTurns(processedMessages.map((item) => item.msg)) : null),
    [turnContainers, processedMessages],
  );
  const turnCount = turnGrouping?.turns.length ?? 0;
  const turnById = useMemo(
    () => new Map((turnGrouping?.turns ?? []).map((turn) => [turn.id, turn] as const)),
    [turnGrouping],
  );
  const olderTurns = useMemo(() => {
    if (!turnGrouping) return { count: 0, messageCount: 0 };
    const keepFrom = Math.max(0, turnGrouping.turns.length - KEEP_RECENT_TURNS);
    let messageCount = 0;
    for (let i = 0; i < keepFrom; i++) {
      const turn = turnGrouping.turns[i];
      messageCount += turn.assistantMessageIds.length + (turn.userMessageId ? 1 : 0);
    }
    return { count: keepFrom, messageCount };
  }, [turnGrouping]);
  const pendingMethods = useMemo(
    () => (pendingMethodsSignature ? pendingMethodsSignature.split(",") : []),
    [pendingMethodsSignature],
  );
  const messageById = useMemo(
    () => new Map(processedMessages.map((item) => [item.msg.id, item.msg] as const)),
    [processedMessages],
  );
  // 每一轮的状态标签（只有最后一轮会"在跑 / 等你处理"）
  const turnStatusById = useMemo(() => {
    const map = new Map<string, TurnStatus>();
    if (!turnGrouping) return map;
    turnGrouping.turns.forEach((turn, index) => {
      const finalId = turn.assistantMessageIds[turn.assistantMessageIds.length - 1];
      map.set(
        turn.id,
        deriveTurnStatus({
          isLastTurn: index === turnGrouping.turns.length - 1,
          sessionStatus,
          pendingRequestMethods: pendingMethods,
          finalMessage: finalId ? messageById.get(finalId) : undefined,
        }),
      );
    });
    return map;
  }, [turnGrouping, messageById, sessionStatus, pendingMethods]);

  // 侧栏 / 别的入口要定位到被折掉的消息：先把那一轮展开（更早的轮打开、过程展开），渲染后再通知对方去滚动
  useEffect(() => {
    if (!turnGrouping || !revealRequest || !activeSessionId) return;
    if (revealRequest.sessionId !== activeSessionId) return;
    const info = turnGrouping.byMessage.get(revealRequest.messageId);
    const store = useTurnContainerStore.getState();
    if (info && info.turnId) {
      if (isOlderTurn(info, turnGrouping.turns.length)) {
        store.setOlderTurnsOpen(activeSessionId, true);
      }
      const needsProcess =
        info.isIntermediate || (revealRequest.blockId && info.hiddenBlockIndexes.size > 0);
      if (needsProcess) store.setProcessExpanded(activeSessionId, info.turnId, true);
    }
    const frame = requestAnimationFrame(() => notifyRevealed(revealRequest));
    return () => cancelAnimationFrame(frame);
  }, [turnGrouping, revealRequest, activeSessionId]);

  // 每一行的显示决定，算一次给渲染和 keepMounted 共用
  const decisions = useMemo(() => {
    const map = new Map<string, TurnRowDecision | null>();
    if (!turnGrouping) return map;
    // 中间步骤的序号（每轮从 0 起）和这一轮的展开上限：过程一次只展开一页
    const stepIndexById = new Map<string, number>();
    const stepLimitByTurn = new Map<string, number>();
    for (const turn of turnGrouping.turns) {
      const intermediates = turn.assistantMessageIds.slice(0, -1);
      intermediates.forEach((id, index) => stepIndexById.set(id, index));
      if (activeSessionId) stepLimitByTurn.set(turn.id, useTurnContainerStore.getState().stepLimit(activeSessionId, turn.id));
    }
    for (const item of processedMessages) {
      const info = turnGrouping.byMessage.get(item.msg.id);
      const turnId = info?.turnId ?? "";
      map.set(
        item.msg.id,
        info
          ? decideTurnRow({
              info,
              turn: turnById.get(turnId) ?? null,
              turnCount,
              processExpanded: expandedProcess.has(turnId),
              olderTurnsOpen,
              status: turnStatusById.get(turnId) ?? { kind: "done" },
              stepIndex: stepIndexById.get(item.msg.id),
              stepLimit: stepLimitByTurn.get(turnId),
            })
          : null,
      );
    }
    return map;
  }, [turnGrouping, processedMessages, turnById, turnCount, expandedProcess, olderTurnsOpen, turnStatusById, stepLimits, activeSessionId]);

  // virtua 不渲染视口外的行：被折掉的行量出来是 0 高，"打开"之后如果它在视口外就永远不会被挂载、
  // 也就量不到真实高度。所以上一次折着、这一次放开的行用 keepMounted 强制挂一轮，量完就正常了。
  const prevHiddenRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  const keepMounted = useMemo(() => {
    if (!turnGrouping) return EMPTY_INDEXES;
    const prev = prevHiddenRef.current;
    if (prev.size === 0) return EMPTY_INDEXES;
    const indexes: number[] = [];
    processedMessages.forEach((item, index) => {
      if (prev.has(item.msg.id) && !decisions.get(item.msg.id)?.hideRow) indexes.push(index);
    });
    return indexes;
  }, [turnGrouping, processedMessages, decisions]);
  useLayoutEffect(() => {
    const hidden = new Set<string>();
    for (const [id, decision] of decisions) if (decision?.hideRow) hidden.add(id);
    prevHiddenRef.current = hidden;
  }, [decisions]);

  // Prepend detection for virtua's `shift` anchoring: on the exact commit
  // where older items are prepended, virtua adjusts scrollOffset itself so
  // the viewport stays visually pinned (no post-hoc scroll restore needed).
  // The baseline is updated after commit so only that one commit shifts.
  const anchorBaselineRef = useRef<{ firstId: string | null; count: number } | null>(null);
  const firstItemId = processedMessages[0]?.msg.id ?? null;
  const shift = shouldShiftAnchor({
    prevFirstId: anchorBaselineRef.current?.firstId ?? null,
    nextFirstId: firstItemId,
    prevCount: anchorBaselineRef.current?.count ?? 0,
    nextCount: processedMessages.length,
  });
  const baselineForEffect = { firstId: firstItemId, count: processedMessages.length };
  useLayoutEffect(() => {
    anchorBaselineRef.current = baselineForEffect;
  });

  // The load-more header sits above the virtualizer inside the scroll
  // container; any height change there shifts the whole list. Reserve its
  // height permanently once shown (h-7) so prepends never collide with a
  // header resize — including the last page where hasMore flips to false.
  const headerReservedRef = useRef(false);
  const shouldReserveHeader = isLoadingMore || hasMoreMessages;
  useLayoutEffect(() => {
    if (shouldReserveHeader) headerReservedRef.current = true;
  }, [shouldReserveHeader]);

  if (visibleMessages.length === 0 && scrollRef) {
    return (
      <div
        ref={scrollRef as React.Ref<HTMLDivElement>}
        className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain"
        style={{ overflowAnchor: "none" }}
      >
        <div className="flex flex-col items-center justify-center h-full text-text-secondary text-sm gap-2">
          <p>{t("startConversation")}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef as React.Ref<HTMLDivElement>}
      className="h-full overflow-y-auto overflow-x-hidden overscroll-y-contain"
      style={{
        scrollbarWidth: "thin",
        scrollbarColor: "transparent transparent",
        overflowAnchor: "none",
        willChange: undefined,
      }}
      onMouseEnter={(e) => {
        (e.currentTarget as HTMLElement).style.scrollbarColor =
          "color-mix(in srgb, var(--color-text-tertiary) 28%, transparent) transparent";
      }}
      onMouseLeave={(e) => {
        (e.currentTarget as HTMLElement).style.scrollbarColor = "transparent transparent";
      }}
    >
      {headerReservedRef.current && (
        <div className="flex items-center justify-center h-7 shrink-0">
          {isLoadingMore ? (
            <Loader2 className="w-4 h-4 text-text-tertiary animate-spin" />
          ) : hasMoreMessages ? (
            <span className="text-[10px] text-text-secondary">{t("scrollUpToLoadMore")}</span>
          ) : null}
        </div>
      )}
      {/* 一问一答：更早的轮默认整轮折起，只留一个按钮 */}
      {turnGrouping && olderTurns.count > 0 && source === "main" && (
        <div className="flex justify-center py-1">
          <button
            type="button"
            data-testid="turn-older-fold"
            aria-expanded={olderTurnsOpen}
            onClick={() =>
              useTurnContainerStore.getState().setOlderTurnsOpen(activeSessionId ?? "", !olderTurnsOpen)
            }
            // 原型 .turnfold：34px 高的 pill，13px
            className="inline-flex min-h-[34px] items-center gap-2 rounded-full px-3 py-1 text-[13px] text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
          >
            {olderTurnsOpen ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            {olderTurnsOpen
              ? t("turn.olderFoldClose", { turns: olderTurns.count })
              : t("turn.olderFold", {
                  turns: olderTurns.count,
                  messages: olderTurns.messageCount,
                })}
          </button>
        </div>
      )}
      <Virtualizer
        ref={vlistRef}
        shift={shift}
        scrollRef={scrollRef as React.RefObject<HTMLDivElement | null>}
        bufferSize={bufferSize}
        data={processedMessages}
        keepMounted={keepMounted}
        onScroll={() => onScroll?.()}
        onScrollEnd={() => onScrollEnd?.()}
      >
        {(item) => {
          if (item.hide) return <div key={item.msg.id} style={{ height: 0 }} />;
          const meta = cardMeta.get(item.msg.id);
          const decision = decisions.size > 0 ? decisions.get(item.msg.id) : null;
          const turnIdOfRow = decision?.turnId;
          if (decision?.hideRow) return <div key={item.msg.id} style={{ height: 0 }} />;
          // 轮头部上的时间 / 模型 = 这一轮最终一条助手消息的（助手卡在轮容器模式下不画自己的头）
          const turnIds = turnIdOfRow
            ? (turnById.get(turnIdOfRow)?.assistantMessageIds ?? EMPTY_IDS)
            : EMPTY_IDS;
          const finalMsg = turnIds.length > 0 ? messageById.get(turnIds[turnIds.length - 1]) : undefined;
          const assistantInTurn = decision?.role === "assistant";
          return (
            <div
              key={item.msg.id}
              data-msg-id={item.msg.id}
              data-turn-id={decision?.turnId ?? undefined}
              className={CHAT_LIST_ITEM_CLASS}
            >
              {decision?.header && (
                <TurnHeader
                  status={decision.header.status}
                  stepCount={decision.header.stepCount}
                  toolCount={decision.header.toolCount}
                  kinds={decision.header.kinds}
                  processExpanded={decision.header.processExpanded}
                  onToggleProcess={() =>
                    useTurnContainerStore
                      .getState()
                      .toggleProcess(activeSessionId ?? "", turnIdOfRow ?? "")
                  }
                  timestamp={finalMsg?.timestamp}
                  model={finalMsg?.model}
                />
              )}
              {decision?.part === "final" && decision.hiddenSteps > 0 && activeSessionId && (
                <div className="pl-[38px]">
                  <button
                    type="button"
                    data-testid="turn-more-steps"
                    onClick={() => useTurnContainerStore.getState().moreSteps(activeSessionId, decision.turnId)}
                    className="inline-flex min-h-7 items-center gap-1.5 rounded-md px-2 text-xs text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
                  >
                    <ChevronDown className="h-3 w-3" />
                    {t("turn.moreSteps", { count: decision.hiddenSteps })}
                  </button>
                </div>
              )}
              {/* 原型 .amsg：正文在头像右边（28px 头像 + 10px 间距 = 缩进 38px），手机上也缩 */}
              <div className={assistantInTurn ? "pl-[38px]" : undefined}>
                <MessageCard
                  message={item.msg}
                  cardLabel={meta?.cardLabel}
                  prevBarColor={meta?.prevBarColor}
                  mergedResultData={item.mergedResultData}
                  hiddenBlockIndexes={decision?.hiddenBlockIndexes}
                  chrome={assistantInTurn ? "body" : "full"}
                  turnPart={decision?.part ?? undefined}
                />
              </div>
            </div>
          );
        }}
      </Virtualizer>
    </div>
  );
});
