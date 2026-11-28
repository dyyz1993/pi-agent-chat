/**
 * fork `navigateTree` 的 skipFiles 语义在上游的信号桥（`__host` 扩展专用）。
 *
 * fork（@dyyz1993/pi-momo-fork 0.78）的 `AgentSession.navigateTree(targetId,
 * { skipFiles })` 是一个原子动作：切叶子 + （除非 skipFiles）恢复文件。上游
 * 1.6.1 的 `ctx.navigateTree` 只负责树切换，文件恢复由迁移后的 file-snapshot
 * 扩展在 `session_tree` 事件上做；上游的 `SessionTreeEvent` 没有 fork 的
 * `skipFiles` 字段（读到的恒为 undefined），所以 file-snapshot 无法从事件本身
 * 知道"这次导航不要动文件"。
 *
 * 本模块提供全进程唯一的"下一次 session_tree 跳过文件恢复"标志（globalThis
 * 槽，jiti 复制多份模块时共享，与 bridge.ts / compat.ts 的单例同一写法）：
 *  - `__host` 扩展在调用 `ctx.navigateTree(targetId, { skipFiles: true })` 之前
 *    `armSkipNextFileRestore()`；
 *  - file-snapshot 扩展的 `session_tree` 处理器在自身 `e.skipFiles` 检查之后
 *    追加 `consumeSkipNextFileRestore()` 检查（fork 语义：arm 一次只跳过一次）。
 *
 * 消费语义：`consumeSkipNextFileRestore()` 读后即清（arm → 一次导航 → 清零）。
 * 若 arm 之后导航被取消（例如 summarize 失败），标志残留会让下一次无关导航
 * 错误地跳过文件恢复——所以 `__host` 在导航 Promise 落定后（无论成败）调用
 * `disarmSkipNextFileRestore()` 收尾。
 */

const SKIP_FLAG_GLOBAL_KEY = "__pi_agent_chat_compat_skip_next_file_restore__";

const globalFlagStore = globalThis as typeof globalThis & {
  [SKIP_FLAG_GLOBAL_KEY]?: { skip: boolean } | null;
};

function flagHolder(): { skip: boolean } {
  const shared = globalFlagStore[SKIP_FLAG_GLOBAL_KEY];
  if (shared) return shared;
  const created = { skip: false };
  globalFlagStore[SKIP_FLAG_GLOBAL_KEY] = created;
  return created;
}

/** `__host` 导航前调用：下一次 session_tree 的文件恢复将被跳过（一次）。 */
export function armSkipNextFileRestore(): void {
  flagHolder().skip = true;
}

/** `__host` 导航落定后调用：清除未消费的标志（导航取消时不影响后续导航）。 */
export function disarmSkipNextFileRestore(): void {
  flagHolder().skip = false;
}

/**
 * file-snapshot 的 `session_tree` 处理器调用：读后即清。返回 true 表示本次
 * session_tree 应跳过文件恢复（fork `skipFiles: true` 语义）。
 */
export function consumeSkipNextFileRestore(): boolean {
  const holder = flagHolder();
  const skip = holder.skip;
  holder.skip = false;
  return skip;
}

/** 测试用：直接读取当前标志（不清除）。 */
export function peekSkipNextFileRestoreForTests(): boolean {
  return flagHolder().skip;
}

/** 测试用：重置标志。 */
export function resetSkipNextFileRestoreForTests(): void {
  flagHolder().skip = false;
}
