import { createLogger } from "../../shared/lib/logger";

const log = createLogger("notify-gate");

/**
 * extension notify 限频门。
 *
 * 背景：扩展通过 `ctx.ui.notify(message, notifyType)` 发通知（fire-and-forget），
 * live 入口是服务端转发的 `agent.notify` 广播（session-subscriptions.ts 订阅处），
 * `agent-event-handler.ts` 里另有一个防御分支直投通知 store。两条路径共享这一个
 * 门实例：同会话同内容在去重窗口内只放行一次；每会话滑动 1s 窗口内最多放行
 * maxPerSessionPerSecond 条，超出丢弃并打一条 debug 日志（防扩展循环调用刷屏，
 * 不用 warn —— 正常运行会刷屏）。
 */

export interface NotifyGateOptions {
  /** 同一会话同一内容的去重窗口（毫秒），窗口内重复到达只显示一次。 */
  duplicateWindowMs?: number;
  /** 每会话每秒（滑动窗口）最多放行的通知条数，超出丢弃。 */
  maxPerSessionPerSecond?: number;
  /** lastByKey 的容量上限，超出后清理过期项（防长会话内存增长）。 */
  maxTrackedKeys?: number;
}

const DEFAULT_DUPLICATE_WINDOW_MS = 2_000;
const DEFAULT_MAX_PER_SESSION_PER_SECOND = 5;
const DEFAULT_MAX_TRACKED_KEYS = 512;
const RATE_WINDOW_MS = 1_000;

export interface NotifyGate {
  /**
   * 判断这条通知是否应该显示。放行时记录时间戳；被去重/限频丢弃时打 debug。
   * @param now 可注入时钟，测试用；缺省 Date.now()。
   */
  shouldShow(sessionId: string, message: string, now?: number): boolean;
  /** 清空全部记账（测试 / 会话切换用）。 */
  reset(): void;
  /** 诊断/测试用：当前去重索引里的 key 数。 */
  trackedKeyCount(): number;
}

export function createNotifyGate(options: NotifyGateOptions = {}): NotifyGate {
  const duplicateWindowMs = options.duplicateWindowMs ?? DEFAULT_DUPLICATE_WINDOW_MS;
  const maxPerSecond = options.maxPerSessionPerSecond ?? DEFAULT_MAX_PER_SESSION_PER_SECOND;
  const maxTrackedKeys = options.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS;

  const lastSeenByKey = new Map<string, number>();
  const recentBySession = new Map<string, number[]>();

  function pruneExpiredKeys(now: number): void {
    if (lastSeenByKey.size <= maxTrackedKeys) return;
    for (const [key, seenAt] of lastSeenByKey) {
      if (now - seenAt >= duplicateWindowMs) lastSeenByKey.delete(key);
      if (lastSeenByKey.size <= maxTrackedKeys) break;
    }
  }

  function shouldShow(sessionId: string, message: string, now = Date.now()): boolean {
    const key = `${sessionId}\n${message}`;
    const lastSeen = lastSeenByKey.get(key);
    if (lastSeen !== undefined && now - lastSeen < duplicateWindowMs) {
      return false;
    }

    const recent = (recentBySession.get(sessionId) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= maxPerSecond) {
      log.debug("extension notify rate limited", { sessionId, limit: maxPerSecond });
      recentBySession.set(sessionId, recent);
      return false;
    }
    recent.push(now);
    recentBySession.set(sessionId, recent);

    lastSeenByKey.set(key, now);
    pruneExpiredKeys(now);
    return true;
  }

  function reset(): void {
    lastSeenByKey.clear();
    recentBySession.clear();
  }

  function trackedKeyCount(): number {
    return lastSeenByKey.size;
  }

  return { shouldShow, reset, trackedKeyCount };
}

/** 模块级共享实例：agent-event-handler 防御分支与 agent.notify 订阅入口共用。 */
export const extensionNotifyGate = createNotifyGate();
