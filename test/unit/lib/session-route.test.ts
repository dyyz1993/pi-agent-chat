/** 会话地址（lib/session-route.ts）：`#/s/<id>` 的解析、同步、外部地址变化。 */
import { describe, expect, it, vi } from "vitest";

import {
  SESSION_HASH_PREFIX,
  buildSessionHash,
  createSessionRouter,
  parseSessionHash,
} from "../../../src/mainview/lib/session-route";

function fakeEnv(initialHash: string) {
  let hash = initialHash;
  const listeners = new Array<(hash: string) => void>();
  const replaced: string[] = [];
  return {
    getLocationHash: () => hash,
    replaceHash: (next: string) => {
      replaced.push(next);
      hash = next;
    },
    onHashChange: (handler: (hash: string) => void) => {
      listeners.push(handler);
      return () => {
        const index = listeners.indexOf(handler);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    emit: (next: string) => {
      hash = next;
      for (const listener of [...listeners]) listener(next);
    },
    replaced,
  };
}

describe("parseSessionHash / buildSessionHash", () => {
  it("accepts #/s/<id> and rejects everything else", () => {
    expect(parseSessionHash("#/s/abc-123")).toBe("abc-123");
    expect(parseSessionHash("#/s/abc-123/")).toBe("abc-123");
    expect(parseSessionHash("#/s/")).toBeNull();
    expect(parseSessionHash("#/s/a b")).toBeNull();
    expect(parseSessionHash("#/settings")).toBeNull();
    expect(parseSessionHash("")).toBeNull();
    expect(buildSessionHash("abc")).toBe(`${SESSION_HASH_PREFIX}abc`);
  });
});

describe("createSessionRouter", () => {
  it("reports the session in the URL at startup and asks for it on later hash changes", () => {
    const env = fakeEnv("#/s/first");
    const onSessionRequested = vi.fn();
    const router = createSessionRouter(env, { onSessionRequested });

    expect(router.initialSessionId).toBe("first");
    // 启动时那一帧不算"外部请求"（恢复流程自己处理）
    expect(onSessionRequested).not.toHaveBeenCalled();

    env.emit("#/s/second");
    expect(onSessionRequested).toHaveBeenCalledWith("second");
    // 和当前一致的 hash 再来一次：不重复打开
    env.emit("#/s/second");
    expect(onSessionRequested).toHaveBeenCalledTimes(1);
    // 不是会话地址的 hash：忽略
    env.emit("#/whatever");
    expect(onSessionRequested).toHaveBeenCalledTimes(1);
  });

  it("keeps the URL in sync with the active session without touching non-session hashes on home", () => {
    const env = fakeEnv("");
    const router = createSessionRouter(env, { onSessionRequested: vi.fn() });

    router.syncActiveSession("abc");
    expect(env.replaced).toEqual(["#/s/abc"]);
    // 同一个会话：不重复写
    router.syncActiveSession("abc");
    expect(env.replaced).toEqual(["#/s/abc"]);

    // 回首页：去掉会话地址
    router.syncActiveSession(null);
    expect(env.replaced).toEqual(["#/s/abc", ""]);

    // 首页上本来就没有会话地址：什么都不写
    const env2 = fakeEnv("");
    const router2 = createSessionRouter(env2, { onSessionRequested: vi.fn() });
    router2.syncActiveSession(null);
    expect(env2.replaced).toEqual([]);
  });

  it("does not treat its own replaceState as an external request", () => {
    const env = fakeEnv("");
    const onSessionRequested = vi.fn();
    const router = createSessionRouter(env, { onSessionRequested });
    router.syncActiveSession("abc");
    // 浏览器不会为 replaceState 触发 hashchange；就算触发了也不该重新打开
    env.emit("#/s/abc");
    expect(onSessionRequested).not.toHaveBeenCalled();
  });

  it("dispose stops listening", () => {
    const env = fakeEnv("");
    const onSessionRequested = vi.fn();
    const router = createSessionRouter(env, { onSessionRequested });
    router.dispose();
    env.emit("#/s/zzz");
    expect(onSessionRequested).not.toHaveBeenCalled();
  });
});
