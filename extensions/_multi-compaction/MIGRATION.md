# \_multi-compaction 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/_multi-compaction/`（13 个文件，1819 行）
- fork 里它是 `_` 开头的内部扩展：fork loader（`loader.ts:778`）与 app 扩展发现
  （`agent-runtime-config.ts` 的 `isPrivateEntry`）都跳过 `_` 目录，两边一致地
  **不默认加载**；app 侧若要启用需显式加入 `allowPrivateEntries` 或 `-e` 挂载，
  属产品决策，本批不改。

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                                                                  | 迁移后                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `import ... from "@dyyz1993/pi-{coding-agent,ai,agent-core}"`                                              | 上游 `@earendil-works/pi-*`（类型）+ `../_compat/index.ts`（createCompatApi）                                                                         |
| `CompactionPreparation` 从 fork 包 import                                                                  | 上游 1.6.1 根入口**没有再导出**该类型 → `type CompactionPreparation = SessionBeforeCompactEvent["preparation"]`（session-memory.ts 再导出，测试同源） |
| `pi.on(...)` / `pi.appendEntry` / `pi.sendMessage` / `pi.registerCommand`                                  | `api.on(...)` 等（CompatApi 原型透传；fork 事件名经兼容层映射）                                                                                       |
| 工厂 `export default function (pi) { setup(pi, config) }`                                                  | 工厂内先 `createCompatApi(pi, undefined, "_multi-compaction")` 再 setup；`createMultiCompaction(override)` 同构                                       |
| `ctx.getContextUsage()` / `ctx.compact()` / `ctx.sessionManager.getBranch()` / `ctx.cwd` / `ctx.ui.notify` | 上游同名成员原样可用（forkCtx 原型链透传），零改动                                                                                                    |

`callLLM` / `callLLMSafe`：本扩展**不使用**（fork 版也不用），兼容层 tools 限制不涉及。

## 逐字节搬运与最小修改的文件

`config.ts`、`reactive.ts` 与 fork 逐字节一致。其余文件只动了 import 行与
下游 noUnusedLocals 暴露的死代码（fork 构建直接复制 TS 源码从不类型检查，
这些死代码在上游 `tsc -p tsconfig.extensions.json` 下是硬错误）：

- `context-fold.ts`：死 import `AgentMessage` / `TextContent` / `ToolCall` 删除；
- `microcompact.ts`：死 import `TextContent` 删除；
- `snip-compact.ts`：死 import `ToolResultMessage` 删除；
- `tool-result-budget.ts`：死接口 `SizedResult` 删除；
- `half-compaction.ts` / `segment-compaction.ts` / `session-memory.ts`：
  `CompactionPreparation` 改为事件类型派生（见上表）。

其余逻辑（阈值、占位符文案、确定性排序、预算策略）逐行未动。

## 非机械改动（为什么）

1. **contextFold 的 turn_end：`pi.appendEntry` + `pi.deleteEntries` → boundary
   drafts。** 上游 1.6.1 没有 `deleteEntries`（fork 私有 API，语义是追加
   `deletion` 条目把目标从模型上下文隐藏）。上游等价物是 turn_end **boundary
   事件**：处理器返回 `SessionBoundaryDraft[]`，由核心（agent-session 的
   `_commitBoundaryDrafts`）原子提交。迁移后折叠批次改为返回：
   - `{type:"custom", customType:"compaction_fold", data}`（折叠元数据，与 fork
     落盘形状逐字段一致）；
   - 每个被折叠条目一条 `{type:"context_edit", targetId, replacement: null}`
     （上游 buildSessionContext 对 `replacement: null` 的语义就是"目标不再进入
     模型上下文"，等价 fork 的 deletion 条目）；
   - 返回数组先展开 `event.entries`，与其他扩展的 boundary 草稿组合（fork 的
     appendEntry/deleteEntries 是命令式追加，天然可组合；这样保持组合语义）。
     `sendMessage(deliverAs:"nextTurn")` 注入折叠摘要与 `ctx.ui.notify` 不变。
2. **"已折叠"跳过集合从 `deletion.targetIds` 改为 `context_edit(replacement ===
null).targetId`。** fork 扫 deletion 条目；上游对应的持久化形状是
   `context_edit`。语义保持"只跳过被完全隐藏的条目"（非 null 的 replacement
   意味着条目还在上下文里，只是换了内容，不跳过——与 fork 只认 deletion 一致）。
   上游核心自己的 `_omitRecoveryAttempt` 也会写 null context_edit，这类目标同样
   被跳过，方向正确（已隐藏的条目不需要再折叠）。
3. **事件 payload 类型显式标注。** 兼容层 `api.on` 的类型面是
   `(event: never, ctx) => unknown`（上游 41 个字面量重载的单一入口），事件类型
   从不上传——处理器按上游事件类型显式标注（`ContextEvent` /
   `SessionBeforeCompactEvent` / `SessionCompactEvent` / `AfterProviderResponseEvent`
   / `TurnEndEvent`），无 `as` 断言。
4. **注册计数。** 默认配置（DEFAULT_CONFIG）下注册：context ×4（budget/snip/
   lineFold/microcompact）、turn_end ×2、session_before_compact ×1
   （sessionMemory；half/segment 只在 strategy 配置为非 full 时注册）、
   session_compact ×1、after_provider_response ×1、agent_start ×1、
   session_start ×1、command compact-force ×1。fork 相同（fork 在 microcompact
   disabled 分支还有第 5 个 context 注册，同一时刻只存在其一）。

## 钩子对账（fork → 上游 1.6.1）

| fork 事件                          | 上游             | payload 异同                                                                                                                                                                                                                                                     | 处理                                                                            | 丢的行为                                                                                                              |
| ---------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `context` ×5                       | 同名             | 上游 `emitContext` 先滤掉 role=system 消息、处理器返回后按位置恢复；本扩展的处理器只操作 user/assistant/toolResult，返回 `{messages}` 形状一致                                                                                                                   | 直接用                                                                          | 无                                                                                                                    |
| `session_before_compact` ×2        | 同名             | 上游有 `preparation`（字段与 fork 对齐：messagesToSummarize/firstKeptEntryId/tokensBefore/previousSummary/settings.reserveTokens，另多 turnPrefixMessages/isSplitTurn/fileOps）、`branchEntries`、`reason`、`willRetry`、`signal`；返回 `{cancel?, compaction?}` | 直接用                                                                          | 无。fork 里就不读 `branchEntries`，只消费 `preparation`（符合架构文档"压缩准备必须用 preparation 的有效历史"约束）    |
| `session_compact` ×1               | 同名             | 上游 payload 多 `compactionEntry`/`fromExtension`/`reason`/`willRetry`；扩展只读 `ctx.sessionManager.getBranch()` 找最近 compaction 条目                                                                                                                         | 直接用                                                                          | 无。上游 pi 生成的 compaction 条目 `details` 同为 `{readFiles, modifiedFiles}`（compaction.js:723），恢复逻辑输入一致 |
| `turn_end` ×2                      | 同名（boundary） | 上游是 boundary 事件（带 `messageEntryId`/`toolResultEntryIds`/`entries`/`continue`/`context`/`outcome`），可返回 `{entries, continue}`                                                                                                                          | contextFold 适配为返回 boundary drafts；reactive 用量告警处理器无返回值，直接用 | 无（见非机械改动 1/2）                                                                                                |
| `after_provider_response` ×1       | 同名             | 上游 `{status, headers}`；fork 只读 `status`                                                                                                                                                                                                                     | 直接用                                                                          | 无                                                                                                                    |
| `agent_start` / `session_start` ×1 | 同名             | 简单事件                                                                                                                                                                                                                                                         | 直接用                                                                          | 无                                                                                                                    |

fork 版实际注册的钩子就这些（grep 全部 13 个文件核实）；任务说明里列的
`tool_result` / `tool_call` / `tool_execution_*` / `resources_discover` /
`message_end` / `input` / `session_shutdown` / `before_agent_start` / `agent_end`
等事件本扩展从未注册，无需映射。

## 与上游原生压缩的关系

上游 1.6.1 原生已有：手动 `/compact`（`AgentSession.compact()`）、threshold /
overflow 自动压缩（`_checkCompaction` Case 1-3，threshold 按最后一次 assistant
`usage.totalTokens` 判定）、LLM 摘要、`context_edit` 条目、重试与熔断。

本扩展与它的分层：

| 扩展模块                                                                                 | 与原生压缩的关系                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| toolResultBudget / snipCompact / lineFold / microcompact / slidingWindow（context 钩子） | **互补，无重叠**：都是每次 LLM 请求前的无 LLM 视图裁剪（或落盘），上游原生没有这条路径                                                                                                                  |
| half / segment 策略（strategy ≠ "full" 时注册 session_before_compact）                   | **接管原生压缩的摘要生成**：返回 `{compaction}` 后核心跳过内置 LLM 摘要（`fromExtension=true`）；strategy 默认 "full" → 处理器不注册，原生路径原样跑                                                    |
| sessionMemory（默认启用）                                                                | 同上：`<cwd>/.pi/memory/*.md` 存在且内容够长时用 memory 拼摘要接管压缩；否则返回 undefined，原生摘要继续（runner 语义：后一个处理器的非空返回覆盖前者，注册顺序 strategy → sessionMemory 与 fork 一致） |
| contextFold（turn_end boundary）                                                         | **独有**：上游没有按年龄折叠旧 assistant 消息的机制                                                                                                                                                     |
| postCompactRecovery（session_compact）                                                   | **互补**：原生压缩完成后把最近读/编辑的文件回注下一轮上下文（读 pi 写进 compaction details 的 readFiles/modifiedFiles）                                                                                 |
| reactive（告警 + /compact-force）                                                        | **互补**：/compact-force 走 `ctx.compact()`（上游 CompactOptions 的 customInstructions/onComplete/onError 与 fork 签名一致），压缩本身仍是原生流程                                                      |

**双重压缩风险**：无。扩展不自己发起新的压缩——session_before_compact 只是
替换/接管原生压缩那次调用的摘要产物；context 钩子层不产生 CompactionEntry；
boundary drafts 只追加 custom / context_edit 条目。唯一值得注意的交互：
`_checkCompaction` 只统计原生 usage，扩展的 context 裁剪（microcompact 等）
减小的是模型可见 payload，不影响 usage 计数——fork 行为相同（fork 的阈值检查
同样基于 usage）。

## 与 fork 的行为差异

1. 折叠落盘条目形状：fork 是 `deletion` 条目 + `custom(compaction_fold)`；上游
   是 `context_edit(replacement:null)` + 同形状 `custom(compaction_fold)`。对模型
   上下文的可见效果一致（目标条目消失 + 一条 nextTurn 折叠摘要），JSONL 条目
   类型不同（上游没有 deletion 类型）。
2. boundary 提交时机：fork 的 appendEntry/deleteEntries 在 turn_end 处理器内
   同步落盘；上游的 boundary drafts 在处理器返回后由核心统一提交
   （`_commitBoundaryDrafts`）并广播 entry_appended。同一 turn 内的相对顺序
   保持（先 custom 元数据、后 context_edit）。
3. `session_before_compact` 多了 `reason`（manual/threshold/overflow）与
   `willRetry` 字段——扩展不读它们，行为不受影响。
4. 上游 `session_compact_failed` / `session_compact` 事件带
   `fromExtension`：扩展提供的压缩结果会把 compaction 条目标成
   `fromHook: true`（JSONL 可观察，live 测试钉住）。
5. **tool-result 落盘目录有了保留上限**（有意的行为修正）：fork 每次
   持久化都写一个新文件、从不清理，`<tmpdir>/pi-tool-results/<项目>/` 只增
   不减（违反"任何落盘/缓存结构必须有上限 + 裁剪 + 恢复路径"的设计铁律）。
   现在写新文件前先清：超过 7 天的删掉；剩下的多于 500 个时删最旧的
   （`pruneSpillDir`，常量 `TOOL_RESULT_RETENTION_MS` /
   `TOOL_RESULT_MAX_FILES_PER_PROJECT`）。会话里 `[persisted-output: …]`
   引用的都是近期文件，不受影响。`budgetToolResults` 多了一个可选的
   `env` 参数（cwd / tmpDir / now，测试注入用），调用方不变。
   测试：`test/unit/extensions/multi-compaction/tool-result-budget-retention.test.ts`。

## 未覆盖的 fork 用法

- `pi.deleteEntries` / `pi.summarizeEntries`（fork 私有 API）：本扩展只用了
  deleteEntries，已按 boundary drafts 等价迁移；summarizeEntries 未使用。
- `pi.callLLM` / `callLLMSafe`：fork 版也未使用（半压缩/分段压缩的摘要目前是
  确定性文本拼接，fork 注释明说 "When wired into the full system with
  pi.callLLM(), real summarization is used"——这一未完成状态原样保留，不算迁移
  造成的差异）。

## 测试（fork 三个测试文件的逐用例迁移）

`test/unit/extensions/multi-compaction/`：

- `multi-compaction.test.ts`（fork `test/suite/multi-compaction.test.ts` 全量
  68 用例逐条迁移）：tool-result-budget / snip-compact / line-fold /
  microcompact / cached-microcompact / context-fold 纯函数 / half / segment /
  sliding-window / strip-thinking / post-compact-recovery。import 与夹具类型
  适配（JsonObject），断言零放宽。
- `harness.test.ts`（fork `multi-compaction-harness.test.ts` 的扩展侧用例 +
  新增，21 用例）：经 `_compat/testing` 运行时驱动——cached/count
  microcompact、strip-thinking、recovery（session_compact 事件 + 夹具分支）、
  sliding-window（fork 用 chdir + 配置文件，等价改用 createMultiCompaction
  覆盖，同一条 setup 路径）、**context fold boundary drafts**（fork 用例 14
  的上游等价：断言 custom 元数据 + context_edit null 的形状与 nextTurn 摘要）、
  **不重复折叠**（fork 用例 14.5 的上游等价：模拟核心提交 boundary drafts 后，
  冷却期内不折叠；用 fake timers 推进过冷却后验证 skip 集合生效——比 fork 版
  更强，fork 版该用例只证明了冷却门控）、half/segment/sessionMemory/
  reactive 429/503/告警与重置/compact-force 命令/hook 链/determinism/
  cache-prefix/累积压缩/5 次确定性；另补 default export 配置文件加载用例。
- `stress.test.ts`（fork `multi-compaction-stress.test.ts` 的扩展侧用例，3 用
  例）：500 工具结果突发、2MB 工具输出预算有界（并清理扩展写进系统 tmpdir 的
  持久化目录）、context-fold O(turns)（fork 断言原样）。

**放弃的 fork 用例及原因**（都是 fork 核心行为，不属于扩展）：

- harness 用例 8（circuit breaker 3 次失败后停自动压缩）、用例 9（streaming
  retry 至 MAX_COMPACT_STREAMING_RETRIES）、stress 用例 1（200 turn 反复压缩）、
  3（50 次压缩循环）、4（threshold/overflow 交替）、7（circuit breaker 激活与
  恢复）：全部驱动 fork 核心私有内部 `_runAutoCompaction` /
  `_consecutiveAutoCompactFailures` / `streamFn` 换桩——上游核心有自己的重试
  与熔断实现（`_checkCompaction` 的 overflow recovery 一轮 + 失败上限），语义
  不同不能逐断言搬；扩展对这些路径的唯一输入是 session_before_compact /
  session_compact 事件与 `{compaction}` 返回，这些契约已被 harness 用例与
  live 测试覆盖。
- harness 用例 7（"context fold compresses old assistant messages"）：fork 里
  就是弱断言（只验证 hasHandlers("turn_end")，fork 注释自认 foldEntry 未接线）；
  被更强的 boundary drafts 用例取代。
- harness 用例 10 / 15（半/分段压缩经真实 `session.compact()`）：核心集成部分
  由 live 测试覆盖（真实 CLI 阈值压缩 + sessionMemory 接管 fromHook=true）；
  扩展侧返回形状由 harness 用例覆盖。
- harness 用例 12 / 13 / 19（确定性 / cache-prefix / 累积压缩）与 fork 原版不同：
  fork 原版没关 interval 门控，两次 transformContext 之间门控状态不同，断言在
  真实时钟下不可能稳定成立（fork 用例 20 与 stress-determinism 自己就是用
  minIntervalMs:0 + 关模块做的确定性验证）。等价迁移沿用 fork 自己的确定性
  配置覆盖，断言不放宽。

端到端：`test/integration/extensions/upstream-ext-b5c-live.test.ts`（真实上游
CLI + 假模型 + 隔离 HOME/PI_CODING_AGENT_DIR + 临时 git 项目，3 用例）：

1. **tool-result-budget + lineFold**：项目 `.pi/compaction.json` 调低预算阈值 →
   真实 read 工具读 8KB 文件 → 工具后的第一个模型请求里工具结果已替换为
   `[persisted-output:` 预览且尾部标记不出现；再下一轮请求（fork 的 10min 门控
   关闭后）原文按 lineFold 折叠（`[... 399 identical lines folded]`）。
2. **上游 threshold 自动压缩 + postCompactRecovery**：假模型按请求体大小报
   usage（上游阈值按最后一次 assistant `usage.totalTokens` 判定）→ 500KB prompt
   后 JSONL 落 pi 生成的 compaction 条目（`details.readFiles` 含被读文件、
   `fromHook:false`、tokensBefore/firstKeptEntryId 齐）→ 下一轮请求里出现
   `[File context restored:` 用户消息，JSONL 落 `compaction_recovery` 的 custom
   条目（filesRestored 元数据）与 custom_message 条目（注入内容）。
3. **sessionMemory 拦截**：项目放 `.pi/memory/notes.md` → 再次超限压缩 →
   compaction 条目 `fromHook:true` 且摘要含 memory 内容，JSONL 落
   `compaction_session_memory` 条目。

坏样本验证见提交前汇报（每条新断言至少红过一次）。
