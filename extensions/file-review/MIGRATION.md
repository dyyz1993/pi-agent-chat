# file-review 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/file-review/{index.ts,contract.ts}`
- 依赖的 fork 核心（已搬到 `extensions/_compat/file-store/`，逐字节搬运）：
  `src/core/file-store/file-snapshot-manager.ts`（`LiveChange` 类型）、
  `src/core/filesystem-capability.ts`

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                               | 迁移后                                                                                                                     |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `import ... from "@dyyz1993/pi-coding-agent"`                           | `@earendil-works/pi-coding-agent`（`TurnEndEvent` 自带 `turnIndex`）                                                       |
| `createTypedChannel` 从 fork 包 import                                  | `../_compat/index.ts`                                                                                                      |
| `pi.registerChannel(FILE_REVIEW_CHANNEL_NAME)`                          | `api.registerChannel(...)`（fd3 桥）                                                                                       |
| `ctx.fileSnapshotManager`                                               | `api.fileSnapshotManager`（按 session id + cwd 缓存的注册表）                                                              |
| `ctx.fs.*`（`rollbackFile` 的写/删/建目录）                             | `api.fs.*`（本地实现）                                                                                                     |
| `pi.on(...)`                                                            | `api.on(...)`                                                                                                              |
| `onTurnEndAsync(..., (type, data) => pi.appendEntry(type, data) ?? "")` | `appendEntryReturningId(pi, ctx, type, data) ?? ""`（上游 `pi.appendEntry` 返回 void；快照索引以恢复出的真实条目 id 为键） |
| `restoreFiles` 的 `appendEntry` 回调 `pi.appendEntry(...) ?? undefined` | `(type, data) => { pi.appendEntry(type, data); }`（`restoreFiles` 只把回调当 void 用，返回 id 只有 `onTurnEnd*` 需要）     |

审批/去重（net-zero、everApproved、approvedSnapshotEntry）、`review.pending` 的
diff 基线解析逻辑逐行未动。

## 每轮快照提交

同 file-snapshot：fork 核心在 turn_end 提交 step-snapshot（`agent-session.ts:1232`），
上游由 `_compat/file-store/registry.ts` 的 turn_end 驱动承担（工厂末尾
`installFileSnapshotDrivers(pi, api.on.bind(api))`，安装在本扩展自身 turn_end
订阅之后，保证"先记录本轮变更、后提交快照"的 fork 顺序）。

## 与 fork 行为的差异

1. **`ctx.signal`**：上游 ExtensionContext 同样有 `signal`（undefined 于空闲时），
   `getLiveChangesAsync(cwd, signal)` 语义一致。
2. **channel 可用性**：fork 非 RPC 模式 `registerChannel` 抛错；桥降级不可用。
3. **fork 测试 harness 的行为修正（生产语义一致）**：fork 的
   `file-review-rpc.test.ts` 场景 I 断言"未审批的两轮修改 → null→V3 全绿"，依赖其
   harness 手动提交快照时不把 step-snapshot 条目写进 session entries 的 artifact；
   fork 生产核心是 `appendCustomEntry` 写进 session 的，迁移后（turn_end 驱动经
   pi.appendEntry 写真实条目）行为与 fork 生产一致 —— 未审批的修改文件 baseline =
   上一轮快照（V2→V3）。迁移后的测试断言已按生产语义修正并注明。

## 未覆盖的 fork 用法

- `ctx.fs` 的远程/沙箱路由：本地实现兜底。
- 依赖 fork 核心 `navigateTree` / `previewRollback` 的 app 侧流程（上游后端未实现）：
  `review.reject` / `review.rejectAll` 的按文件回滚不受影响；整树回滚走
  file-snapshot 的 `snapshot.rollback`。
