/**
 * 会话地址（会话优先首页第 1 期）：`#/s/<sessionId>` 直达某个会话。
 *
 * 用途：H5 推送带这个地址点开就落到对应会话（滚到最新）；地址栏随时可复制。
 * 只用 hash，不动 path / query（`?token=` 还要留着）。
 *
 * 真正的打开动作（找到会话所在项目 → 开 tab → 激活）由调用方注入，这里只管地址和监听，
 * 好单测（env 注入 location / history）。
 */

export const SESSION_HASH_PREFIX = "#/s/";

/** `#/s/abc` → "abc"；别的 hash → null。容忍末尾多余的斜杠。 */
export function parseSessionHash(hash: string): string | null {
  if (!hash.startsWith(SESSION_HASH_PREFIX)) return null;
  const id = hash.slice(SESSION_HASH_PREFIX.length).replace(/\/+$/, "");
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

export function buildSessionHash(sessionId: string): string {
  return `${SESSION_HASH_PREFIX}${sessionId}`;
}

export interface SessionRouteEnv {
  getLocationHash: () => string;
  /** 改地址栏但不产生历史记录（会话切换很频繁，不要把返回键塞满） */
  replaceHash: (hash: string) => void;
  /** 监听地址变化（手输 / 推送打开 / 前进后退）；返回取消函数 */
  onHashChange: (handler: (hash: string) => void) => () => void;
}

export interface SessionRouter {
  /** 启动时地址栏里就带着的会话 id（没有则 null） */
  initialSessionId: string | null;
  /** 当前激活的会话变了 → 同步地址栏；null = 首页（去掉 hash） */
  syncActiveSession: (sessionId: string | null) => void;
  dispose: () => void;
}

export function createSessionRouter(
  env: SessionRouteEnv,
  handlers: { onSessionRequested: (sessionId: string) => void },
): SessionRouter {
  const initialSessionId = parseSessionHash(env.getLocationHash());
  let current: string | null = initialSessionId;

  const off = env.onHashChange((hash) => {
    const requested = parseSessionHash(hash);
    if (!requested) return;
    // 地址栏已经被 syncActiveSession 改过的情况不算"外部请求"
    if (requested === current) return;
    current = requested;
    handlers.onSessionRequested(requested);
  });

  return {
    initialSessionId,
    syncActiveSession: (sessionId) => {
      current = sessionId;
      const wanted = sessionId ? buildSessionHash(sessionId) : "";
      const now = env.getLocationHash();
      if (sessionId) {
        if (parseSessionHash(now) === sessionId) return;
        env.replaceHash(wanted);
      } else if (now.startsWith(SESSION_HASH_PREFIX)) {
        env.replaceHash("");
      }
    },
    dispose: off,
  };
}
