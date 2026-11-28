/**
 * 跨扩展的 permission_request 处理器注册表 —— fork ExtensionRunner 的
 * `emitPermissionRequest` / `hasPermissionRequestHandlers` 的等价物。
 *
 * fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）：
 *   ask-permission 在弹审批卡之前先让各扩展的 `permission_request` 处理器表态
 *   （runner.emitPermissionRequest）：第一个返回 allow/deny 的处理器胜出，处理器
 *   抛错只记错误、继续问下一个。pi-hooks 扩展借此执行 Claude 兼容的
 *   `PermissionRequest` 钩子：钩子 exit 2 = 拒绝（否决）；exit 0 只是不否决，
 *   审批卡照常弹出（fork 的 pi-hooks 处理器只在阻断时返回 deny，其余返回
 *   undefined——它的 `{ decision: "allow" }` 分支不可达）。
 *
 * 上游 1.6.1 没有这个事件，所以做成 globalThis 注册表（jiti 对每个 -e 入口复制
 * 一份模块，注册表必须全进程唯一）：pi-hooks 注册处理器，权限扩展的引擎在询问前
 * 查询（见 extensions/permissions/engine.ts 的 askForRequest）。
 */

import type { PermissionRequestEvent, PermissionRequestResult } from "./ask-permission";

export type PermissionRequestHandler = (
  event: PermissionRequestEvent,
) => Promise<PermissionRequestResult | undefined>;

const SHARED_KEY = "__pi_agent_chat_compat_permission_request_handlers__";

interface SharedHandlers {
  handlers: PermissionRequestHandler[];
}

const globalContainer = globalThis as typeof globalThis & {
  [SHARED_KEY]?: SharedHandlers | null;
};

let localHolder: SharedHandlers | null = null;

function sharedHandlers(): SharedHandlers {
  const shared = localHolder ?? globalContainer[SHARED_KEY] ?? null;
  if (shared) {
    localHolder = shared;
    return shared;
  }
  const created: SharedHandlers = { handlers: [] };
  localHolder = created;
  globalContainer[SHARED_KEY] = created;
  return created;
}

/** 注册一个处理器；返回取消注册函数。 */
export function registerPermissionRequestHandler(handler: PermissionRequestHandler): () => void {
  const store = sharedHandlers();
  store.handlers.push(handler);
  return () => {
    store.handlers = store.handlers.filter((entry) => entry !== handler);
  };
}

/** fork runner.hasPermissionRequestHandlers()。 */
export function hasPermissionRequestHandlers(): boolean {
  return sharedHandlers().handlers.length > 0;
}

/**
 * fork runner.emitPermissionRequest(event)：按注册顺序问，第一个返回结果的处理器的
 * 结果胜出；处理器抛错只上报（stderr）并继续。全部没表态时返回 undefined。
 */
export async function emitPermissionRequest(
  event: PermissionRequestEvent,
): Promise<PermissionRequestResult | undefined> {
  for (const handler of [...sharedHandlers().handlers]) {
    try {
      const result = await handler(event);
      if (result) return result;
    } catch (err) {
      console.error(
        `[pi-agent-chat-compat] permission_request handler failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return undefined;
}

/** 测试用：清空注册表。 */
export function resetPermissionRequestHandlersForTests(): void {
  localHolder = null;
  globalContainer[SHARED_KEY] = null;
}
