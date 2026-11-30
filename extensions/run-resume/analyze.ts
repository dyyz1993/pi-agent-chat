/**
 * 会话分支分析（纯函数）：当前分支走到头时，上一轮运行是「正常收尾」还是「被中断」？
 *
 * 判定只看会话文件本身，不需要旁路状态：
 *
 *  1. 以最后一个 `run_resume_settled` 条目为界（每轮收尾时由 index.ts 写入），它之后
 *     是「之后新开的那一轮」。
 *  2. 之后没有任何消息 → 按那个收尾条目的 outcome：completed = 没中断；aborted / error
 *     = 被中断，但上下文完整，可以续跑。
 *  3. 之后有消息却没收尾 → 那一轮没跑完进程就没了（crash）：
 *       - 末尾是带 toolCall 的助手消息、后面没有对应 toolResult → 工具执行中被杀；
 *       - 末尾是 toolResult → 工具跑完了、模型还没回话就被杀；
 *       - 末尾是用户消息 → 模型还没吐出任何可落盘的内容就被杀；
 *       - 末尾是我们自己的续跑标记 → 续跑刚发起就又被杀；
 *       - 末尾是 stopReason:"aborted" 的助手消息，且这段里有 `run_resume_started`
 *         （每轮 agent_start 时由 index.ts 写入）→ app 暴死：上游的 shutdown 把这一轮
 *         正常中止后才退出，收尾条目写不上（2026-11-30 实测）。
 *  4. 没有任何开始 / 收尾条目（扩展启用之前的老会话，或开始条目都来不及写）→ 退回按消息
 *     内容判定：助手消息的 stopReason 是 aborted / error 就是对应的中断，否则同第 3 条。
 *
 * 用户主动停止永远落在第 2 条（写收尾条目 aborted）或第 4 条（stopReason === "aborted"、
 * 没有开始条目），不会被当成 crash；app 主动停 agent（SIGTERM）同样会写收尾条目。
 */
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

import {
  RESUME_CUSTOM_MESSAGE_TYPE,
  SETTLED_ENTRY_TYPE,
  STARTED_ENTRY_TYPE,
  type ResumeInterrupted,
  type ResumeInterruptedKind,
  type ResumeInterruptedToolCall,
  type SettledOutcome,
} from "./contract.ts";

const ARGS_PREVIEW_MAX = 200;

type LeafKind = "assistant" | "toolResult" | "user" | "marker";

interface ScanState {
  leaf: LeafKind | null;
  /** leaf === "assistant" 时它的 stopReason。 */
  stopReason: string | undefined;
  errorDetail: string | undefined;
  /** 发出了但没有结果的工具调用（按 id）。 */
  pending: Map<string, ResumeInterruptedToolCall>;
  /** 最后一条相关条目的时间。 */
  at: number | undefined;
  /** 最后一条用户消息之后，自动续跑标记的个数。 */
  autoResumes: number;
}

function entryTime(entry: SessionEntry): number | undefined {
  const raw = (entry as { timestamp?: unknown }).timestamp;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return undefined;
}

function previewArgs(args: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(args) ?? "";
  } catch {
    text = String(args);
  }
  return text.length > ARGS_PREVIEW_MAX ? `${text.slice(0, ARGS_PREVIEW_MAX)}…` : text;
}

/** 扫一段条目，返回走到这段末尾时的状态。custom 条目与系统消息不改变状态。 */
function scan(entries: readonly SessionEntry[]): ScanState {
  const state: ScanState = {
    leaf: null,
    stopReason: undefined,
    errorDetail: undefined,
    pending: new Map(),
    at: undefined,
    autoResumes: 0,
  };
  for (const entry of entries) {
    if (entry.type === "message") {
      const message = (entry as SessionMessageEntry).message;
      const at = entryTime(entry);
      if (at !== undefined) state.at = at;
      if (message.role === "assistant") {
        state.leaf = "assistant";
        state.stopReason = message.stopReason;
        state.errorDetail = message.errorMessage;
        const content = Array.isArray(message.content) ? message.content : [];
        for (const block of content) {
          if (block.type !== "toolCall") continue;
          state.pending.set(block.id, {
            id: block.id,
            name: block.name,
            argsPreview: previewArgs(block.arguments),
          });
        }
      } else if (message.role === "toolResult") {
        state.leaf = "toolResult";
        state.pending.delete(message.toolCallId);
      } else if (message.role === "user") {
        // 新的用户消息开新一轮：之前的悬空调用与自动续跑计数都不再相关
        state.leaf = "user";
        state.stopReason = undefined;
        state.errorDetail = undefined;
        state.pending.clear();
        state.autoResumes = 0;
      }
    } else if (isResumeMarker(entry)) {
      // 续跑标记：记一次叶子，自动触发的还要计数（悬空调用保留——它们仍然没有结果）
      state.leaf = "marker";
      const at = entryTime(entry);
      if (at !== undefined) state.at = at;
      const details = (entry as { details?: { trigger?: unknown } }).details;
      if (details?.trigger === "auto") state.autoResumes += 1;
    }
  }
  return state;
}

function isResumeMarker(entry: SessionEntry): boolean {
  return (
    entry.type === "custom_message" &&
    (entry as { customType?: unknown }).customType === RESUME_CUSTOM_MESSAGE_TYPE
  );
}

function settledMarker(
  entry: SessionEntry,
): { outcome: SettledOutcome; errorDetail?: string } | null {
  if (entry.type !== "custom") return null;
  if ((entry as { customType?: unknown }).customType !== SETTLED_ENTRY_TYPE) return null;
  const data = (entry as { data?: { outcome?: unknown; errorDetail?: unknown } }).data;
  const outcome =
    data?.outcome === "aborted" || data?.outcome === "error" ? data.outcome : "completed";
  if (typeof data?.errorDetail === "string" && data.errorDetail)
    return { outcome, errorDetail: data.errorDetail };
  return { outcome };
}

function interrupted(
  kind: ResumeInterruptedKind,
  at: number | undefined,
  state: Pick<ScanState, "pending" | "errorDetail" | "autoResumes">,
  fallbackAt: number | undefined,
): ResumeInterrupted {
  const out: ResumeInterrupted = {
    kind,
    toolCalls: [...state.pending.values()],
    autoResumes: state.autoResumes,
  };
  const time = at ?? fallbackAt;
  if (time !== undefined) out.at = time;
  if (state.errorDetail) out.errorDetail = state.errorDetail;
  return out;
}

/**
 * 一段「开了头但没收尾」的消息，按叶子形状判定为哪一种中断。
 * `runStarted`：这段里有本扩展写的开始条目（run_resume_started）。
 */
function classifyUnsettled(
  state: ScanState,
  fallbackAt: number | undefined,
  runStarted: boolean,
): ResumeInterrupted | null {
  switch (state.leaf) {
    case "assistant":
      if (state.stopReason === "aborted") {
        // 有开始条目却没有收尾条目，末尾又是 aborted：这一轮是被 shutdown 顺带中止的
        // （app 暴死 → CLI 的 stdin 断开 → 上游 dispose 后直接退出），不是用户点的停止——
        // 用户点停止 / app 主动停 agent 都会走 agent_settled 写收尾条目。判 crash 才会自动续跑。
        if (runStarted)
          return interrupted("crash", state.at, { ...state, errorDetail: undefined }, fallbackAt);
        return interrupted("aborted", state.at, state, fallbackAt);
      }
      if (state.stopReason === "error") return interrupted("error", state.at, state, fallbackAt);
      if (state.pending.size > 0) return interrupted("crash", state.at, state, fallbackAt);
      // 带完整工具结果或正常 stopReason 的收尾消息：老会话里的一轮正常结束
      return null;
    case "toolResult":
    case "user":
    case "marker":
      return interrupted("crash", state.at, state, fallbackAt);
    default:
      return null;
  }
}

function startedMarker(entry: SessionEntry): boolean {
  return (
    entry.type === "custom" && (entry as { customType?: unknown }).customType === STARTED_ENTRY_TYPE
  );
}

/**
 * 分析会话当前分支（根 → 叶）。返回 null 表示上一轮正常收尾（或这个会话还没跑过）。
 * `fallbackAt`：条目没有时间戳时用的近似时间（例如会话文件的 mtime）。
 */
export function analyzeBranch(
  entries: readonly SessionEntry[],
  options: { fallbackAt?: number } = {},
): ResumeInterrupted | null {
  const fallbackAt = options.fallbackAt;
  let settledIndex = -1;
  let settled: { outcome: SettledOutcome; errorDetail?: string } | null = null;
  let settledAt: number | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const found = settledMarker(entries[index]);
    if (!found) continue;
    settledIndex = index;
    settledAt = entryTime(entries[index]);
    settled = found;
    break;
  }

  const tail = entries.slice(settledIndex + 1);
  const state = scan(tail);
  // 最后一次 agent_start 在最后一次收尾之后：这一轮确实开了头（本扩展在场的正证）
  const runStarted = tail.some(startedMarker);

  if (state.leaf === null) {
    if (!settled || settled.outcome === "completed") return null;
    const base: Pick<ScanState, "pending" | "errorDetail" | "autoResumes"> = {
      pending: new Map(),
      errorDetail: settled.errorDetail,
      autoResumes: 0,
    };
    return interrupted(settled.outcome, settledAt, base, fallbackAt);
  }

  return classifyUnsettled(state, fallbackAt, runStarted);
}
