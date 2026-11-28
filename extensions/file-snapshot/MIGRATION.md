# file-snapshot 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/file-snapshot/{index.ts,contract.ts}`、
  `packages/coding-agent/extensions/file-snapshot/index.test.ts`
- 依赖的 fork 核心（已搬到 `extensions/_compat/file-store/`，逐字节搬运）：
  `src/core/file-store/{internal-git,file-snapshot-manager,index}.ts`、
  `src/core/filesystem-capability.ts`

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                             | 迁移后                                                                                             |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `import ... from "@dyyz1993/pi-coding-agent"`                         | `@earendil-works/pi-coding-agent`（含 `SessionEntry`）                                             |
| `createTypedChannel` 从 fork 包 import                                | `../_compat/index.ts`                                                                              |
| `pi.registerChannel("file-snapshot")`                                 | `api.registerChannel(...)`（fd3 桥；不再只在 RPC 模式可用）                                        |
| `ctx.fileSnapshotManager`                                             | `api.fileSnapshotManager`（按 session id + cwd 缓存的注册表，见 `_compat/file-store/registry.ts`） |
| `ctx.fs.delete(...)`（session_tree 回滚到空目录分支）                 | `api.fs.delete(...)`（本地实现）                                                                   |
| `pi.on(...)`                                                          | `api.on(...)`（fork 事件名映射 + ctx 刷新）                                                        |
| `ctx.sessionManager.getEntries() as SessionEntry[]` 强转              | 去掉（上游 `getEntries()` 本来就返回 `SessionEntry[]`）                                            |
| `(pi as unknown as DynamicEventEmitter).on("session_tree", ...)` 强转 | `api.on("session_tree", ...)`（compat `on` 接受 fork 事件名）                                      |

入口之外未动任何逻辑（handler、GC 配置、`collectSnapshotHashesFromDir` 原样）。

## 每轮快照提交（fork 核心驱动点的接法）

fork 里 step-snapshot 是核心 `agent-session.ts:1232` 在 turn_end 事件后提交的；
上游没有该核心钩子。迁移后由 `_compat/file-store/registry.ts` 的
`installFileSnapshotDrivers(pi, api.on.bind(api))`（工厂末尾安装）承担：

- `session_start` → 创建/初始化 manager（fork `agent-session.ts:1009/_initFileSnapshotManager`、`:3992` 构建时机）；
- `turn_end` → `onTurnEndAsync(cwd, turnIndex, appendEntry, signal)`，abort 静默（fork `:1232-1242`）；
- step-snapshot 的 entryId 用 `appendEntryReturningId` 恢复（上游 `pi.appendEntry`
  返回 void，fork 返回真实条目 id；快照索引与回滚按该 id 寻址）。

## 与 fork 行为的差异

1. **`session_tree` 无 `skipFiles` / `preview` 字段**（上游 `SessionTreeEvent` 没有）：
   代码经结构交叉读取，读到的恒为 `undefined` —— 即不跳过文件恢复、且永远执行
   实际恢复而非预览。fork 的 previewRollback 预览路径（core RPC `:5114`）上游后端
   未实现，预览语义暂缺（见下）。
2. **`navigateTree` 不存在**：fork 核心树导航后的 `restoreFiles`（`agent-session.ts:4472`）
   没有上游等价物；文件恢复由本扩展的 `session_tree` 处理器 + `snapshot.rollback`
   channel 承担。app 侧 `agent.navigateTree` / `previewRollback` RPC 在上游后端
   仍抛 not implemented。
3. **workspace 重挂载不接**：fork `agent-session.ts:780`（toolOperationsProvider
   换绑 → `reinitializeWorkspaceAsync`）对应远程/沙箱 fs 路由，上游没有该机制；
   `reinitializeWorkspaceAsync` 保留在 manager 上备用。
4. **channel 可用性**：fork 在非 RPC 模式 `registerChannel` 抛错（入口有 try/catch）；
   桥在无宿主（终端直启 pi）时降级为不可用而非抛错。
5. **体积控制换成保留策略**（2026-11-28）：fork 在 `session_shutdown` 里做
   `gc` + `enforceLimit(100MB)`，活跃集合取"当前会话目录里出现过的全部哈希"——
   保不住同项目其它 worktree 桶里的会话，而且 fork 的 gc 把所有树都当受保护对象，
   实际上什么都清不掉（真实机器 2.4 GB / 27 万个文件 / 4.2 万个项目目录）。
   现在：`session_start` 之后在后台跑
   `runFileStoreMaintenance`（`_compat/file-store/retention.ts`，按
   `settings.json` 的 `fileStore` 策略扫全部会话文件算活跃集合，默认 24 小时
   最多一次）；通道 `snapshot.gc / snapshot.prune / snapshot.enforceLimit`
   走同一套策略（回复形状不变，多几个字段）；`snapshot.stats` 形状不变。
   `collectSnapshotHashesFromDir` 保留导出但不再用于 GC。

## 未覆盖的 fork 用法

- `agent.navigateTree` / `previewRollback` RPC（app → CLI）：上游后端未实现；
  UI 的"回滚预览"流程依赖它们，当前只能经 `snapshot.rollback` 直接回滚。
- `ctx.fs` 的远程/沙箱路由（`toolOperationsProvider.fs`）：本地实现兜底。
