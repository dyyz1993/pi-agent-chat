/**
 * 一问一答（会话优先第 2 期）：把一个会话的消息按"轮"归组，并算出每条消息在它的轮里怎么显示。
 *
 * 一轮 = 一条用户消息 + 后面到下一条用户消息之前的全部助手消息（开头没有用户消息的助手消息算孤立的一轮）。
 * 别的角色（custom 胶囊 / 压缩摘要 / 错误卡 / toolResult）不进轮，照旧单独成行。
 *
 * 显示规则（纯函数，给 MessageListView 用；渲染器本身一行不改，只是有的行不渲染、有的块跳过）：
 *   - 轮里最后一条助手消息 = 「最终一步」，永远可见；它前面那些"中间"助手消息折进「过程」，默认不渲染；
 *   - 最终一条里：末尾那段文本（以及图片 / 交互卡）露出来，前面的思考 / 工具调用 / 其它块默认跳过
 *     （没有末尾文本就整条都露出来——比如还在跑工具）；
 *   - 带交互卡（待审批 / 待选择）的中间消息不能被折掉；
 *   - 只有最近 KEEP_RECENT_TURNS 轮默认展开，更早的轮整轮折起来（按钮"前 N 轮对话 · 点开"）。
 */
import type { ChatMessage, ContentBlock } from "../types";
import { addToolBlockToCounts, emptyToolKindCounts, type ToolKindCounts } from "./tool-row";

/** 默认展开的最近轮数（更早的整轮折叠） */
export const KEEP_RECENT_TURNS = 2;

export type TurnRowRole = "user" | "assistant" | "standalone";

export type TurnStatus =
  | { kind: "done" }
  | { kind: "running" }
  | { kind: "waiting"; choice: boolean }
  | { kind: "interrupted" }
  | { kind: "error" };

export interface MessageTurnInfo {
  /** 所在轮的 id；standalone 为 null */
  turnId: string | null;
  role: TurnRowRole;
  /** 这条轮在会话里的序号（0 起） */
  turnIndex: number;
  /** 助手消息：不是轮里最后一条 */
  isIntermediate: boolean;
  /** 助手消息：轮里最后一条 */
  isFinal: boolean;
  /** 轮里第一条助手消息（「过程」展开时表头放它上面） */
  isFirstAssistant: boolean;
  /** 最终一条在「过程」收起时默认不渲染的块下标（中间消息整条不渲染，不用这个） */
  hiddenBlockIndexes: ReadonlySet<number>;
  /** 中间消息里带交互卡：收起时也不能整条藏掉 */
  forceVisible: boolean;
}

export interface TurnSummary {
  id: string;
  index: number;
  userMessageId: string | null;
  assistantMessageIds: string[];
  /** 「过程」里的步数 = 中间消息数 + 最终一条里被折掉的块数 */
  stepCount: number;
  toolCount: number;
  /** 过程开关上按类别的计数（已读 N · 已执行 N · 已改 N；第 4 期 K6） */
  toolKinds: ToolKindCounts;
}

export interface TurnGrouping {
  byMessage: Map<string, MessageTurnInfo>;
  turns: TurnSummary[];
}

const EMPTY_SET: ReadonlySet<number> = new Set();

function isToolLike(block: ContentBlock): boolean {
  return (
    block.type === "toolCall" ||
    block.type === "toolResult" ||
    block.type === "toolExecution"
  );
}

function isInteraction(block: ContentBlock): boolean {
  return block.type === "uiInteraction";
}

function hasText(block: ContentBlock): block is Extract<ContentBlock, { type: "text" }> {
  return block.type === "text" && block.text.trim().length > 0;
}

/**
 * 最终一条助手消息里，收起「过程」时藏掉哪些块：从末尾往前找到最后一段"文本 / 图片 / 交互卡"连续段，
 * 它们留下，前面的全藏；末尾没有文本就一个都不藏（还在跑工具 / 刚被中断的那一轮要看得见工具卡）。
 */
export function hiddenBlockIndexesForFinal(content: ContentBlock[]): ReadonlySet<number> {
  if (!content.some(hasText)) return EMPTY_SET;
  let start = content.length;
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (hasText(block) || block.type === "imageBlock" || isInteraction(block)) {
      start = i;
      continue;
    }
    break;
  }
  if (start === content.length) return EMPTY_SET;
  const hidden = new Set<number>();
  for (let i = 0; i < start; i++) hidden.add(i);
  return hidden.size === 0 ? EMPTY_SET : hidden;
}

export function assignTurns(messages: ChatMessage[]): TurnGrouping {
  const byMessage = new Map<string, MessageTurnInfo>();
  const turns: TurnSummary[] = [];
  const messageById = new Map(messages.map((m) => [m.id, m] as const));

  let current: {
    id: string;
    userMessageId: string | null;
    assistantMessageIds: string[];
  } | null = null;

  const closeTurn = () => {
    if (!current) return;
    const { id: turnId, userMessageId, assistantMessageIds } = current;
    current = null;
    const index = turns.length;
    const turn: TurnSummary = {
      id: turnId,
      index,
      userMessageId,
      assistantMessageIds,
      stepCount: 0,
      toolCount: 0,
      toolKinds: emptyToolKindCounts(),
    };
    turns.push(turn);
    if (userMessageId) {
      byMessage.set(userMessageId, {
        turnId,
        role: "user",
        turnIndex: index,
        isIntermediate: false,
        isFinal: false,
        isFirstAssistant: false,
        hiddenBlockIndexes: EMPTY_SET,
        forceVisible: true,
      });
    }
    assistantMessageIds.forEach((messageId, position) => {
      const content = messageById.get(messageId)?.content ?? [];
      const isFinal = position === assistantMessageIds.length - 1;
      const hidden = isFinal ? hiddenBlockIndexesForFinal(content) : EMPTY_SET;
      if (!isFinal) {
        turn.stepCount += 1;
        turn.toolCount += content.filter(isToolLike).length;
        for (const block of content) if (isToolLike(block)) turn.toolKinds = addToolBlockToCounts(turn.toolKinds, block);
      } else {
        turn.stepCount += hidden.size;
        for (const i of hidden) {
          if (!isToolLike(content[i])) continue;
          turn.toolCount += 1;
          turn.toolKinds = addToolBlockToCounts(turn.toolKinds, content[i]);
        }
      }
      byMessage.set(messageId, {
        turnId,
        role: "assistant",
        turnIndex: index,
        isIntermediate: !isFinal,
        isFinal,
        isFirstAssistant: position === 0,
        hiddenBlockIndexes: hidden,
        forceVisible: content.some(isInteraction),
      });
    });
  };

  for (const message of messages) {
    switch (message.role) {
      case "user": {
        closeTurn();
        current = { id: `turn_${message.id}`, userMessageId: message.id, assistantMessageIds: [] };
        break;
      }
      case "assistant": {
        current ??= { id: `turn_orphan_${message.id}`, userMessageId: null, assistantMessageIds: [] };
        current.assistantMessageIds.push(message.id);
        break;
      }
      default: {
        byMessage.set(message.id, {
          turnId: null,
          role: "standalone",
          turnIndex: turns.length,
          isIntermediate: false,
          isFinal: false,
          isFirstAssistant: false,
          hiddenBlockIndexes: EMPTY_SET,
          forceVisible: true,
        });
      }
    }
  }
  closeTurn();

  return { byMessage, turns };
}

/** 这条消息所在的轮是不是"更早的轮"（默认整轮折叠）。 */
export function isOlderTurn(
  info: MessageTurnInfo | undefined,
  turnCount: number,
  keepRecent = KEEP_RECENT_TURNS,
): boolean {
  if (!info || info.role === "standalone") return false;
  return info.turnIndex < Math.max(0, turnCount - keepRecent);
}

/**
 * 轮的状态标签。只有最后一轮会"在跑 / 等你处理"（别的轮都结束了）；
 * 结束了但最后一句话是 aborted / error 的，标"可继续"（继续按钮在输入框上，和「中断后续跑」一致）。
 * pendingRequestMethods 里 "permission" = 权限审批（权限请求也走 askUserQuestion，靠 permissionMeta 区分），
 * 有它就一定是"待审批"而不是"待选择"。
 */
export function deriveTurnStatus(input: {
  isLastTurn: boolean;
  sessionStatus?: string;
  pendingRequestMethods?: readonly string[];
  finalMessage?: ChatMessage;
}): TurnStatus {
  const { isLastTurn, sessionStatus, pendingRequestMethods, finalMessage } = input;
  if (isLastTurn) {
    if (pendingRequestMethods && pendingRequestMethods.length > 0) {
      const permission = pendingRequestMethods.includes("permission");
      return {
        kind: "waiting",
        choice:
          !permission && pendingRequestMethods.some((m) => m === "askUserQuestion" || m === "select"),
      };
    }
    if (sessionStatus === "permission") return { kind: "waiting", choice: false };
    if (sessionStatus === "streaming" || sessionStatus === "retrying" || sessionStatus === "compacting") {
      return { kind: "running" };
    }
  }
  const stopReason = finalMessage?.stopReason;
  if (stopReason === "error") return { kind: "error" };
  if (stopReason === "aborted") return { kind: "interrupted" };
  return { kind: "done" };
}
