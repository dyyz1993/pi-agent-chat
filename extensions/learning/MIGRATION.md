# learning 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的
  `extensions/learning/{index,store,context-provider,prompts,contract,utils,skip-rules,skill-provider,memory-curator,secret-detector,memory-provider,scheduler,bookmark-creator}.ts`
  （约 5193 行非测试代码）。能逐字节搬运的文件保持逐字节一致
  （prompts / secret-detector（除一处未用常量）/ memory-curator / scheduler /
  skip-rules 零改动；其余文件只有 import 行与 fork 私有 API 调用点的差异，
  可用 `git diff` 对 fork 原文件核对）。

## Channel 注册条件（对账结论）

- **`learning`**：扩展工厂**无条件注册**（`api.registerChannel(LEARNING_CHANNEL_NAME)`
  在工厂体里，try/catch 包住桥不可用的情形）。runtime policy
  （`getExtensionRuntimeResourcePolicy()`，本地 runtime 恒"可用"）只决定 handler
  是真处理还是返回 disabled 快照，不影响注册。fork-bare 契约夹具里
  `learning.*` 无回复是因为那次捕获**没有加载扩展目录**，不是"空会话不注册"。
  fork-full 夹具与本批 `logs/pi-contract/fork-learning.summary.json`（临时
  `--probes` 录制，未进 test/fixtures）里全部 replied。
- **`memory`**：**fork 里不存在名为 `memory` 的 channel**。全 fork 23 个扩展的
  `registerChannel` 调用清单里没有 `memory`；fork-learning 录制时 CLI stderr 明确
  打了 `unknown channel "memory"`，探测 unanswered。app 侧
  `src/shared/handlers/memory.ts` 全部 6 个方法都 `callChannel(sessionId, "learning",
…)`（不是 "memory"），`src/shared/constants/channel-methods.ts` 里的 `memory`
  键是 ion 时代的静态清单遗留，从未被任何 app 代码作为 channel 名调用。迁移后
  行为一致：只注册 `learning`，`memory` 不可用（e2e 与 live 测试都钉住了这条）。

## 逐方法对账（app 调用面 × fork 录制 × 本迁移）

| channel.method                   | app 是否调用                                            | fork 录制（fork-learning.summary.json）                             | 本迁移（upstream-learning.summary.json） | diff   |
| -------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------- | ------ |
| `learning.getSnapshot`           | 是（learning handler，1.2s 超时后走 app 本地 fallback） | replied                                                             | replied                                  | same   |
| `learning.setConfig`             | 是                                                      | 变更类，未录（返回 snapshot 同形）                                  | 变更类（live 测试覆盖）                  | 形状同 |
| `learning.listCandidates`        | 是                                                      | replied `{candidates:[]}`                                           | replied `{candidates:[]}`                | same   |
| `learning.approveCandidate`      | 是                                                      | 变更类，未录                                                        | 变更类（单测+live）                      | 形状同 |
| `learning.rejectCandidate`       | 是                                                      | 变更类，未录                                                        | 变更类（单测）                           | 形状同 |
| `learning.runCurator`            | 是                                                      | replied（完整 LearningRun 形状）                                    | replied                                  | same   |
| `learning.memory.list`           | 是（memory handler → learning channel）                 | replied `{type:"list_result",files,entrypointContent,memoryDir}`    | replied                                  | same   |
| `learning.memory.userRemember`   | 是                                                      | replied `{ok:boolean}`                                              | replied `{ok:boolean}`                   | same   |
| `learning.memory.markIrrelevant` | 是                                                      | replied `{ok:boolean}`                                              | replied `{ok:boolean}`                   | same   |
| `learning.memory.getStatus`      | 是                                                      | replied（skipRules/guardRules/excludeKeywords/recentQueries/dream） | replied                                  | same   |
| `learning.memory.removeRule`     | 是                                                      | replied `{ok:boolean}`                                              | replied `{ok:boolean}`                   | same   |
| `learning.memory.addRule`        | 是                                                      | replied `{ok:boolean}`                                              | replied `{ok:boolean}`                   | same   |

推送（channel.send → channel_data → app broadcast）保持原事件名：
`learning.snapshot` / `learning.run` / `bookmark_creating` / `memory_updated` /
`memory_update_failed` / `memory_irrelevant_marked`（app 侧
`agent-channel-handlers.ts` 的 `handleLearningChannelDataOperation` 按这些 type 广播）。

## 入口改动

- import：`@dyyz1993/pi-agent-core` → `@earendil-works/pi-agent-core`
  （AgentMessage / AgentToolResult）；`@dyyz1993/pi-coding-agent` → 上游根入口
  （ExtensionAPI / ExtensionContext）+ `../_compat/index.ts`（createTypedChannel /
  ChannelContract / encodeProjectPath / getAgentDir / resolveProjectIdentity /
  CallLLMOptions）；
- `pi.registerChannel` → `api.registerChannel`；`pi.on` → `api.on`；
  `pi.callLLMSafe` → `api.callLLMSafe`（callLLMWithRetry 内 1 处，不带 tools）；
  工厂开头 `createCompatApi(pi, undefined, "learning")`；
- `../runtime-policy.ts`（fork 扩展根的共享模块）→ `_compat/runtime-policy.ts`
  （新文件 + `_compat/index.ts` 追加一行 export，见下"共享文件"）。

## 非机械改动（逐条）

1. **`ctx.projectRoot` / `ctx.cwd` → `currentProjectRoot()`**：上游 ctx 没有
   `projectRoot`；fork 的 `ctx.projectRoot = resolveProjectIdentity(cwd)`
   （fork agent-session.ts:3539），用 `_compat/storage.resolveProjectIdentity`
   重建同源语义（worktree 感知的 canonical git root，非 git 目录 realpath）。
   fork 的 `ctx?.projectRoot ?? ctx?.cwd ?? process.cwd()` 等价改写为
   `ctx ? resolveProjectIdentity(ctx.cwd) : process.cwd()`（getStore 与 4 处
   disabledSnapshot 共用一个 helper）。
2. **`ctx.sessionDataDir`（注入指纹持久化）→ `api.sessionDataDir`**：compat 的
   懒 getter，每次访问从"当前 ctx"重算（`<sessionDir>/data/<sessionId>/learning`，
   与 fork runner getter 同路径语义）。fork 的 stale-ctx 抛错场景在 compat 下
   不存在（无 assertActive），取不到 ctx 时返回 null（比 fork 更温和；fork 里
   该路径抛错会被 persist 的 try/catch 吞掉、在无 try/catch 的 mark 路径上抛给
   runner——迁移后统一为静默跳过）。
3. **`before_agent_start` 的 `event.prompt` / `event.source`**：上游事件是
   User/Custom 联合类型，Custom 分支没有 `prompt`（`"prompt" in event` 收窄）；
   `source` 字段上游没有——fork 的判定 `source === undefined || interactive ||
rpc` 里 undefined 即放行，上游恒 undefined → 所有 run 都 prefetch。语义上
   与 fork 的交互/RPC 路径一致（app 只用这两条路径）；fork 的
   `source: "extension"`（委派回复）跳过 prefetch 的行为在上游没有等价信号，
   **该跳过分支失效**（上游不区分来源）。已在本文件"行为差异"里登记。
4. **删除 fork 从未类型检查暴露的死代码**：context-provider / index /
   secret-detector / snapshot-benchmark 里被 import/声明但从未使用的符号
   （AgentMessage、CallLLMOptions、getDefaultRules、MEMORY_SYSTEM_PROMPT、
   truncateEntrypoint、messageText、findExistingMemoryContext、
   ENTROPY_MIN_LENGTH、DEFAULT_LEARNING_CONFIG），上游管线开
   noUnusedLocals/eslint。行为不变。
5. **工具 execute 的 `_ctx` 类型**：fork 是 `ExtensionContext`，上游
   `registerTool` 的 execute 第 5 参是 `ExtensionToolContext`；实现不使用该参数，
   类型放宽为 `unknown`（不引入 any）。
6. **命令 handler**：`/learning` 用 `ctx.ui.select/notify`——上游
   ExtensionCommandContext 原生支持，零改动。

## 与 fork 的行为差异

- **来源判定失效**（上述第 3 条）：fork 里 `source: "extension"` 的委派回复不
  触发 prefetch；上游事件没有 source，所有 run（含委派类）都会 prefetch。
  fork 单测 `index-memory-events.test.ts` 的"skips memory prefetch for
  extension-origin delegate replies"用例按"事件里带 source 字段"迁移保留
  （扩展仍按该字段判定——将来上游若提供来源信号即可生效），live 行为是
  prefetch 照常发生。
- **ctx 过期语义消失**：fork 的 `callLLM`（带 stale 检查）与
  `callLLMSafe`（不过期）在 compat 下行为一致（无过期概念）；learning 只调
  callLLMSafe，无差异。fork 录制时（capture 场景 reload 之后）channel handler
  抛 "extension ctx is stale" 的 stderr 噪声在上游不存在。
- **fork 单测对真实目录的泄漏被隔离修正**（仅测试，运行时代码零改动）：fork 的
  一批测试不设 `PI_CODING_AGENT_DIR` / `HOME`，会把临时项目的 learning 目录建到
  真实 `~/.pi/agent/projects` 下、skip-words 写到真实
  `~/.pi/agent/learning/.prefetch-skip-words.json`（store.test.ts 里就有
  "previously this test group wrote 99 garbage files into production" 的注释）。
  迁移测试统一走 `installIsolation()`（PI_CODING_AGENT_DIR + HOME → 临时目录）。
- **`getGlobalLearningDir()` 保持 fork 原样**：`join(homedir(), ".pi", "agent",
"learning")` 手拼 homedir、不认 `PI_CODING_AGENT_DIR`——这是 fork 行为
  （对照 AGENTS.md "持久化路径变量"：该路径不属于 `<USER_MEMORY_DIR>`，是
  learning 自己的全局目录），逐字节保持，靠 HOME 隔离测试。
- **`applyMemoryCandidate` 强制重建 MEMORY.md（2026-11-30 修的既有竞态，fork 同样有）**：
  `ensureScopedMemoryEntrypoint` 用"entrypoint.mtime ≥ 最新记忆文件.mtime 就跳过重建"
  当捷径；两次写落在同一毫秒（负载高的机器 / 时钟粒度）时刚写入的条目进不了索引
  （CI 上红过一次：全局 MEMORY.md 只剩标题）。现在 `applyMemoryCandidate` 写完文件后以
  `force` 重建，其余调用方（快照 / 列表）仍走 mtime 捷径。回归：
  `store.test.ts` "rebuilds the scope entrypoint even when its mtime is not older…"。

## 磁盘路径（对照 AGENTS.md "持久化路径变量"）

| 扩展写的路径                                                                                                                            | AGENTS.md 变量                                                                                                   | 证据                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `<agentDir>/projects/<encodeProjectPath(resolveProjectIdentity(cwd))>/learning/{config.json,events.jsonl,candidates/,runs/,snapshots/}` | `<PROJECT_USER_STATE_DIR>/learning/…`                                                                            | `test/unit/extensions/learning/paths.test.ts`（布局逐段断言 + encodeProjectPath 五条 README 基准向量）      |
| `<agentDir>/projects/<encoded>/memory/`（MEMORY.md、\*.md、.archive/、.consolidate-lock、.session-count）                               | `<PROJECT_USER_STATE_DIR>/memory/…`（与 app `getProjectUserStateDir` 一致，memory panel 的 fallback 读同一目录） | paths.test.ts + store.test.ts（project/global scope 分写）                                                  |
| `<agentDir>/projects/<encoded>/skills/`（SKILL.md 包、.usage.json、.archive/）                                                          | `<PROJECT_USER_STATE_DIR>/skills/…`                                                                              | paths.test.ts + store.test.ts                                                                               |
| `<agentDir>/learning/`（全局 skip/guard 规则 `.prefetch-skip-words.json`、跨项目记忆 `memory/`）                                        | fork 历史路径（无 AGENTS.md 变量；按 homedir 拼接、不认 PI_CODING_AGENT_DIR——fork 原样保留）                     | paths.test.ts（`getGlobalLearningDir()` === `join(homedir(), ".pi", "agent", "learning")` 且落在隔离 HOME） |
| `<sessionDir>/data/<sessionId>/learning/learning-injected-fingerprints.json`                                                            | `<SESSION_DATA_DIR>/…`                                                                                           | 单测 lifecycle/index-memory-events（独立 sessionDir，断言指纹不跨 session 复用）                            |

没有写 `<PI_APP_CONFIG_DIR>/config.json`，没有写用户级 `<USER_MEMORY_DIR>`
（`<agentDir>/memory`，auto-memory 的地盘）。

## scheduler / 后台任务体检（任务要求的"不空转、不无限增长"）

- `LearningCuratorScheduler`：`setInterval` 驱动 + `inFlight` 按域互斥 +
  `unref` + `session_shutdown` 时 `stop()`。默认配置
  `curatorSchedule.enabled=false`（memory/skills 都是），不启动任何定时器；
  只有用户显式 setConfig 才启用。**fork 遗留 quirks（照实报告，未改行为）**：
  (a) `intervalMinutes` 是用户配置，若配出 > 2^31-1 ms（约 40582 分钟）的间隔，
  Node 的 setInterval 会立即触发一次（与 loop-scheduler 修过的 24.8 天问题同
  类；这里最坏是一次多余的 dry-run tick，不会循环空转——interval 到点前不会
  重复触发，且 tick 有 inFlight 互斥）；(b) tick 触发的 `runCurator` 默认
  dry-run，无 LLM、有记录即止。
- `agent_end` 的四段后台整理（memory extract / skill distill / dream / purify）：
  fire-and-forget（fork 注释明说是为了避免阻塞 agent_end），无循环、无重试、
  每段独立 try/catch；dream 有 24h + 5 session 双阈值（`.consolidate-lock` +
  `.session-count`），purify 需要至少 2 条用户标记；全部有上限或阈值，不会
  无限增长。
- **磁盘上的 append-only 结构（fork 同款，如实报告）**：`events.jsonl` 只追加
  永不轮转、`runsDir/*.json` 永不删除（快照读取时 `slice(0,30)` 兜底）、
  `candidates/*.json` 决策后保留（用户数据，符合"委派索引/审批记录保留"的
  项目规则）。内存侧结构全部有上限：注入指纹 200 条（LRU+持久化）、skip 历史
  20 条、skip/guard 规则 50/30 条、`listRuns` 30 条、prefetch 30s 最小间隔。

## 测试迁移清单

`test/unit/extensions/learning/`（16 文件，204 用例）：

| 文件                                                                   | fork 来源         | 迁移方式                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| utils / skip-rules / secret-detector / prompts / memory-provider       | `__tests__/` 同名 | 逐用例搬运（import 路径 + 包名）                                                                                                                                                                                                                                                                          |
| store                                                                  | 同名              | 逐用例搬运；`(store as any).snapshotCache` → `Reflect.set`（本仓禁 as any）；加隔离                                                                                                                                                                                                                       |
| context-provider                                                       | 同名              | 逐用例搬运；固定 sleep → `waitSettled` 轮询（负载 200+ 下 50ms 是竞态）；`vi.mock("node:fs/promises")` 实测不传染被测模块 → 换真实临时文件（选择路径仍由 utils mock 驱动）；vi.mock 工厂去 any                                                                                                            |
| memory-curator                                                         | 同名              | 逐用例搬运；`as any` mockLLM → 类型化 `vi.fn(async () => …)`                                                                                                                                                                                                                                              |
| scheduler                                                              | 同名              | 逐用例搬运；`as any` 假 timer → `NodeJS.Timeout` 形状对象；加隔离                                                                                                                                                                                                                                         |
| bookmark-creator / snapshot-benchmark                                  | 同名              | 逐用例搬运（benchmark 保留时延断言，缓存命中 vs 全扫描的 10x 余量在负载下仍稳）；加隔离                                                                                                                                                                                                                   |
| lifecycle / index-channel / index-memory-events / save-memory-tolerant | 同名              | **等价迁移**：fork 手写 fake-pi/fake-channel → `_compat/testing` 工具包（内存桥 + `host.call` + `callTool` + `llm.responses` 队列）；固定 sleep → 条件轮询；每个 runtime 独立 sessionDir（工具包默认共享 `/tmp/test-session-dir`，会把注入指纹跨测试互相恢复——fork 的 fake ctx 是 per-test session-data） |
| paths.test.ts                                                          | **新增**          | 路径向量测试（上表）                                                                                                                                                                                                                                                                                      |

**放弃的测试**：`__tests__/testkit.test.ts` —— 它测的是 fork 的
`__shared__/testkit.ts` 自身；该 testkit 被 `extensions/_compat/testing` 取代，
后者已有自己的自测（`test/unit/extensions/testing/testkit.test.ts`，提交
ac6ecc56）。无行为覆盖损失。

## fork 用法覆盖情况

- `pi.appendEntry` / `pi.registerTool` / `pi.registerCommand` / `ctx.ui.setStatus`
  / `ctx.ui.notify` / `ctx.ui.select`：上游同名成员经原型透传或原生支持，零改动。
- fork 私有成员全部经 `_compat`：registerChannel / createTypedChannel /
  callLLMSafe / sessionDataDir / encodeProjectPath / getAgentDir /
  resolveProjectIdentity / runtime-policy。
- 未使用的 fork 能力：`ctx.fs` / `ctx.fileSnapshotManager` / `ctx.permissions` /
  `pi.events` / `askUserQuestion`（learning 没有用到它们，无需替身）。

## 共享文件改动（本批）

- `extensions/_compat/runtime-policy.ts`：**新文件**（fork
  `extensions/runtime-policy.ts` 的逐语义搬运；上游无
  `getRuntimeResourcePolicy` 导出，探测后走与 fork 相同的 fallback）。
- `extensions/_compat/index.ts`：只追加一组 export（runtime-policy 三行）。
- `scripts/pi-contract/e2e-app-upstream.mjs`：期望可用 channel 集合加入
  `learning`（8 → 9）。
