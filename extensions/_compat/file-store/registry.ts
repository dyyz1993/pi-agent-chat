/**
 * 按会话（session id + cwd）缓存的 FileSnapshotManager 注册表 —— fork 核心驱动点的兼容替身。
 *
 * fork（@dyyz1993/pi-coding-agent 0.78）核心里 FileSnapshotManager 由 AgentSession
 * 创建和驱动；上游 1.6.1 没有这些核心钩子。逐点对照（fork 路径相对
 * packages/coding-agent/src/core/，行号对齐标签 fork-final-0.78.14）：
 *
 * | fork 核心驱动点                                        | 兼容层接法                                             |
 * | ------------------------------------------------------ | ------------------------------------------------------ |
 * | agent-session.ts:1009 `_initFileSnapshotManager()`     | `getSessionFileSnapshotManager()` 惰性创建（首次 getter 访问 / session_start 处理器触发） |
 * | agent-session.ts:773 `get fileSnapshotManager()`       | `_compat/compat.ts` 的 `api.fileSnapshotManager` getter（按当前 ctx 解析） |
 * | agent-session.ts:780 toolOperationsProvider 换绑 → `reinitializeWorkspaceAsync` | 上游没有 workspace 重挂载（cwd 来自 spawn 且固定），不接；`reinitializeWorkspaceAsync` 保留在类上备用 |
 * | agent-session.ts:1232 `turn_end` 事件后 `onTurnEndAsync` | `installFileSnapshotDrivers()` 注册的 `turn_end` 驱动（提交快照、真实 entryId） |
 * | agent-session.ts:4472 `navigateTree` 后 `restoreFiles`  | 上游核心没有树导航命令；文件恢复由迁移后的 file-snapshot 扩展 `session_tree` 处理器承担 |
 * | agent-session.ts:5114 `previewRollback` RPC            | app 上游后端未实现该 RPC，不接；预览路径依赖上游 `session_tree`（无 preview 字段），行为差异见扩展 MIGRATION.md |
 *
 * 创建语义逐行对齐 fork `_initFileSnapshotManager()`：
 *   git = InternalGit.createForProject(join(getAgentDir(), "file-store"), cwd)
 *   manager = new FileSnapshotManager(git)          （workspaceFs 缺省本地实现；fork 里是
 *                `() => toolOperationsProvider?.fs`，上游没有 toolOperationsProvider）
 *   manager.rebuildIndex(sessionManager.getEntries(), sessionManager.getLeafId())
 *   manager.initialize(cwd)
 *   （fork 还有 void git.enforceLimit(100MB, activeHashes)；这里不接，见函数内注释）
 */

import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { getAgentDir } from "../storage";
import { FileSnapshotManager, InternalGit } from "./index";

interface RegistryEntry {
  manager: FileSnapshotManager;
}

/**
 * 跨 jiti 实例的共享状态：上游 CLI 对每个 `-e` 入口用独立 jiti 实例加载扩展，
 * 本模块会被复制成多份。manager 缓存与驱动 once 标记必须全进程唯一（两个实例
 * 各建 manager 会对同一会话重复提交快照、重复装 turn_end 驱动），与 bridge.ts
 * 的 globalThis 槽同一机制。
 */
const REGISTRY_GLOBAL_KEY = "__pi_agent_chat_compat_file_store_registry__";

interface GlobalRegistryState {
  managers: Map<string, RegistryEntry>;
  driverInstalled: boolean;
}

function loadGlobalState(): GlobalRegistryState {
  const store = globalThis as typeof globalThis & {
    [REGISTRY_GLOBAL_KEY]?: GlobalRegistryState;
  };
  store[REGISTRY_GLOBAL_KEY] ??= {
    managers: new Map<string, RegistryEntry>(),
    driverInstalled: false,
  };
  return store[REGISTRY_GLOBAL_KEY];
}

function registryMap(): Map<string, RegistryEntry> {
  return loadGlobalState().managers;
}

let sharedDriverInstalled = false;

function driverInstalledFlag(): boolean {
  return sharedDriverInstalled || loadGlobalState().driverInstalled;
}

function setDriverInstalled(value: boolean): void {
  sharedDriverInstalled = value;
  loadGlobalState().driverInstalled = value;
}

function registryKey(sessionId: string, cwd: string): string {
  return `${sessionId}\u0000${cwd}`;
}

/**
 * 上游 pi.appendEntry 返回 void，而 fork 返回新条目 id（fork SessionManager.appendCustomEntry
 * 的返回值；FileSnapshotManager.onTurnEnd* 用它做 snapshotIndex 键，快照回滚按该 id 寻址）。
 * 本 helper 恢复 fork 语义：上游的 appendEntry 同步落条目（上游 agent-session.js:2889
 * `appendEntry: (customType, data) => { const entryId = sessionManager.appendCustomEntry(...) }`），
 * 追加后从当前 ctx 的 entries 尾部取回 id。
 */
export function appendEntryReturningId(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  customType: string,
  data: unknown,
): string | undefined {
  const before = ctx.sessionManager.getEntries().length;
  pi.appendEntry(customType, data);
  const entries = ctx.sessionManager.getEntries();
  if (entries.length <= before) return undefined;
  const last = entries[entries.length - 1];
  if (last && last.type === "custom" && last.customType === customType) return last.id;
  return undefined;
}

/**
 * fork ctx.fileSnapshotManager 的兼容入口：按（session id + cwd）惰性创建并缓存。
 * 创建语义 = fork agent-session.ts:1009 `_initFileSnapshotManager()`。
 */
export function getSessionFileSnapshotManager(ctx: ExtensionContext): FileSnapshotManager {
  const key = registryKey(ctx.sessionManager.getSessionId(), ctx.cwd);
  const existing = registryMap().get(key);
  if (existing) return existing.manager;

  // fork agent-session.ts:1010-1021
  const git = InternalGit.createForProject(join(getAgentDir(), "file-store"), ctx.cwd);
  const manager = new FileSnapshotManager(git);
  manager.rebuildIndex(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
  // 基线在后台拍：这里是 session_start 钩子（以及 api.fileSnapshotManager 的首次访问）
  // 走到的同步路径，以前调同步版 initialize() 会在钩子里把整个工作区扫完再写对象，
  // 直接挡住上游 switch_session 的应答。依赖基线的操作各自在 ensureInitializedAsync
  // 里等这次拍摄。
  manager.startInitializeAsync(ctx.cwd);
  // fork 这里还有一句 `void git.enforceLimit(100MB, manager.getActiveTreeHashes())`：
  // 活跃集合只有当前会话的树，在 gc 真正会删东西之后（2026-11-28）等于"超过 100 MB 就把
  // 同项目其它会话的旧快照清掉"。体积控制改由 file-snapshot 扩展按保留策略做
  // （_compat/file-store/retention.ts，会扫全部会话文件算活跃集合）。
  registryMap().set(key, { manager });
  return manager;
}

/** 测试用：注入预构建的 manager（fork 测试把 mgr 通过 ctx 注入；这里改为注册表播种）。 */
export function setSessionFileSnapshotManagerForTests(
  sessionId: string,
  cwd: string,
  manager: FileSnapshotManager,
): void {
  registryMap().set(registryKey(sessionId, cwd), { manager });
}

/** 测试用：清空注册表与驱动器安装标记。 */
export function resetFileSnapshotRegistryForTests(): void {
  registryMap().clear();
  setDriverInstalled(false);
  sharedDriverInstalled = false;
}

// ── turn_end 快照提交驱动（fork agent-session.ts:1224-1245 的等价物）────────

/**
 * 在上游 `turn_end` 事件上接 fork 核心的每轮快照提交。fork agent-session.ts:1232-1239：
 *
 *   await this._fileSnapshotManager?.onTurnEndAsync(cwd, turnIndex, appendCustomEntry, signal)
 *   catch { if (!signal?.aborted) throw }   // abort 静默
 *
 * turnIndex 用上游 TurnEndEvent 自带的 turnIndex；step-snapshot 条目用
 * `appendEntryReturningId` 写入（恢复 fork 的真实 entryId 语义）。
 *
 * 安装时机：迁移扩展在工厂末尾调用一次；模块级 once（jiti 模块缓存保证多个扩展
 * 共享一次安装）。安装在扩展自身 turn_end 订阅之后，保证快照提交发生在扩展记录
 * 本轮变更之后（fork 核心同样是在扩展事件分发完之后提交）。
 *
 * @param pi 用于 pi.appendEntry（compat api 经原型链转发，这里直接要 pi 本体）
 * @param subscribe 事件订阅入口（迁移扩展传 `api.on.bind(api)`，fork 事件名映射与
 *   ctx 刷新随 compat 的 on 一起生效）
 */
export function installFileSnapshotDrivers(
  pi: ExtensionAPI,
  subscribe: (
    event: string,
    handler: (event: never, ctx: ExtensionContext) => unknown,
  ) => () => void,
): () => void {
  if (driverInstalledFlag()) return () => {};
  setDriverInstalled(true);
  const unsubs = [
    // fork agent-session.ts:3992：session 构建时即创建 manager（捕获 session-start
    // 基线）。上游没有构建钩子，接 session_start —— 必须先于首轮 turn_end，否则
    // 基线会把首轮变更也扫进去（首轮 diff 恒空的回归）。
    subscribe("session_start", (_event: never, ctx: ExtensionContext): unknown => {
      getSessionFileSnapshotManager(ctx);
      return undefined;
    }),
    subscribe("turn_end", (event: never, ctx: ExtensionContext): unknown => {
      const turnIndex =
        typeof (event as { turnIndex?: number }).turnIndex === "number"
          ? (event as { turnIndex: number }).turnIndex
          : 0;
      const signal = ctx.signal;
      const manager = getSessionFileSnapshotManager(ctx);
      // fork 语义：abort 导致的失败静默（fork agent-session.ts:1240-1242）
      return manager
        .onTurnEndAsync(
          ctx.cwd,
          turnIndex,
          (type, data) => appendEntryReturningId(pi, ctx, type, data) ?? "",
          signal,
        )
        .catch((err: unknown) => {
          if (signal?.aborted) return undefined;
          throw err;
        });
    }),
  ];
  return () => {
    for (const off of unsubs) off();
  };
}
