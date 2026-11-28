# goal-vendor 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/goal-vendor/`（index / state / evaluator /
  types / verification / security / ui / authority / channel-contract，约 6650 行
  非测试代码）

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                                                                                                                                                                                                    | 迁移后                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@dyyz1993/pi-agent-core` / `@dyyz1993/pi-ai`                                                                                                                                                                                                | `@earendil-works/pi-agent-core` / `@earendil-works/pi-ai`                                                                                                                        |
| `createTypedChannel` / `getAgentDir` / `ChannelContract` 从 fork 包 import                                                                                                                                                                   | `../_compat/index.ts`（`ChannelContract` 类型同样出自 `_compat`）                                                                                                                |
| `ExtensionAPI` / `ExtensionContext` / `ToolInfo` / `ToolResultEvent` / `Theme` 类型                                                                                                                                                          | 上游包根入口同名导出                                                                                                                                                             |
| `pi.registerChannel("goal")`                                                                                                                                                                                                                 | `api.registerChannel("goal")`（fd3 桥；channel 名仍是 `goal`）                                                                                                                   |
| `pi.on(...)` × 13（session_start / resources_discover / context / before_agent_start / input / tool_call / tool_execution_start / tool_execution_end / tool_result / message_end / session_compact / session_shutdown / resources_discover） | `api.on(...)`（全部命中 compat 映射表）                                                                                                                                          |
| `pi.on("agent_end")` × 1                                                                                                                                                                                                                     | 拆成上游原生 `pi.on("agent_end")`（读 messages）+ `pi.on("agent_settled")`（承接全部 settle 行为）——见非机械改动 0；`agent_settled` 不在 compat 映射表里，直接经上游原生 pi 注册 |
| `pi.callLLM` × 1（refineGoal）、`pi.callLLMSafe` × 1（browser_check 视觉判定）                                                                                                                                                               | `api.callLLM` / `api.callLLMSafe`。两处都**不带 tools**（带 tools 兼容层会抛错，本扩展没踩到）；callLLMSafe 传的是图片块 content，兼容层 `CallLLMContentBlock` 原样支持          |
| `pi.getAllTools` × 1、`pi.appendEntry`（GoalStore 内）× 1、`pi.sendMessage` × 3、`pi.registerTool` × 9、`pi.registerCommand` × 1、`pi.events.on` × 2                                                                                         | 上游同名成员经 compat api 原型透传（`events` 上游是 `EventBus`，`on` 签名一致）                                                                                                  |
| 工厂开头                                                                                                                                                                                                                                     | `const api = createCompatApi(pi, undefined, "goal-vendor")`                                                                                                                      |

`types.ts` / `authority.ts` / `verification.ts` 与 fork 逐字节一致（零 fork import）；
`state.ts` / `security.ts` / `ui.ts` / `channel-contract.ts` 只有 import 行改动 +
下方列出的非机械点；`evaluator.ts` / `index.ts` 见下。

## 非机械改动

0. **评估/续跑的驱动事件从 `agent_end` 移到 `agent_settled`（fork 注释预告过的
   上游语义对齐）**：fork 0.78 的 `agent_end` 发出时 run 已不再 active，
   `ctx.isIdle()` 为 true，评估器（evaluateSettled）与 setup
   awaiting-user 落点都挂在该事件上；上游 1.6.1 的 `agent_end` 发出时
   `_isAgentRunActive` 仍为 true（在 `_emitAgentSettled()` 里才翻 false），
   fork 的 `ctx.isIdle()` 门在 upstream 的 agent_end 时点**恒为 false**——
   评估器永远不会跑（live 测试实测：续跑 turn 正常走完模型请求，但
   `evaluation_started` 永不落盘）。迁移后拆成两个上游原生事件：
   `pi.on("agent_end")` 只读 `event.messages` 记录本轮最后一条 assistant 的
   `stopReason/errorMessage`（供 provider-error 有界续跑判定）；
   `pi.on("agent_settled")` 承接 fork agent_end 的全部行为（错误 turn 续跑/
   封顶、setup awaiting-user、evaluateSettled）。`agent_settled` 不在 compat
   的 fork→upstream 事件名映射表里（它是上游原生名，经上游原生 `pi.on` 注册，
   处理器只用上游 ctx 成员、无需 forkCtx）。行为差异：上游的 agent_settled
   在"排队续跑链全部结束"后才发，评估器每链只跑一次（fork 每次 agent_end
   各跑一次）——语义与 fork 的 isIdle 门一致，是收敛方向的修复。fork 源码
   里 `// NOTE: upstream uses "agent_settled" (0.82+); this fork (0.78) uses
"agent_end".` 的注释即为此预留。
1. **工具 execute / 命令 handler 的 ctx 手动 forkCtx 包装**：`api.on` 的事件回调
   由兼容层自动包成 fork 形状 ctx；但 `pi_goal_submit_contract` /
   `pi_goal_request_authority_amendment` 的 execute 和 `/goal` 命令 handler
   拿到的是原始上游 ctx——`requestGoalApproval` 需要 `ctx.ui.askUserQuestion`
   （fork 私有 UI），按 README 指引在这三处入口
   `forkCtx(api, rawCtx)` 包一次。其余工具 execute（不碰 askUserQuestion）保持
   原始 ctx，成员经原型链全部可用。
2. **`requestGoalApproval` / `handleDetailAction` / `reviewSetupContract` /
   `showFinalSetupTranscript` / `showDetailOverlay` / `showSetupCard` /
   `showSetupTranscriptEditor` 的参数类型从 `ExtensionCommandContext` 收窄为
   `ExtensionContext`**（前两者 `CompatExtensionContext`）：这些函数只用
   `ctx.ui.*` / `ctx.abort` / sessionManager，从未用 command-only 成员
   （waitForIdle / newSession / fork）——类型面收窄以接受 forkCtx 包装的 ctx，
   运行时零变化。
3. **`IsolatedModelRunner`（隔离子会话）的 `createAgentSession` 适配**：
   - fork 传 `modelRegistry: options.ctx.modelRegistry`；上游
     `CreateAgentSessionOptions` 没有 modelRegistry，只有 `modelRuntime`（缺省
     自 agentDir 的 auth.json/models.json 构造）——**省略该字段**，语义最接近
     fork（fork 的 ModelRegistry 本来就由同一 agentDir 的 auth/models 构造）。
     已知差异：外层会话经 `registerProvider` 临时注册的 provider 对隔离子会话
     不可见（fork 的共享 registry 能看到）。
   - `model: options.ctx.model as Model<any>` 改为先提升为局部 `const model`
     并判空（免掉 `as` 强转；上游 `model` 选项类型相同）。
   - 其余选项逐字段核对过上游 1.6.1 的 `CreateAgentSessionOptions` /
     `DefaultResourceLoaderOptions` / `SettingsManager.inMemory` /
     `SessionManager.inMemory`：`noExtensions: true` 等 5 个 no\* 选项、
     `systemPrompt`、`compaction.enabled=false`、`retry.enabled/maxRetries`
     上游全部同名同义。**`noExtensions: true` 保持不变**——CLI 进程里已有一份
     fd3 桥，隔离子会话再加载 `_compat` 会出现第二个读流。
4. **`toolResult` 改泛型**（`<TDetails = Record<string, never>>`）：fork 的
   `pi_goal_run_check` 用 `result as unknown as Record<string, unknown>` 把
   `VerificationResult` 塞进 details；泛型推断后删掉了这处 fork 强转（本仓禁止
   新增 `as unknown as`），返回形状不变。
5. **上游 1.6.1 的 `session_compact` 事件同时有 `fromExtension` 和 `willRetry`**
   （fork 注释里说 `fromExtension` 是 fork-only —— 实际上游 1.6.1 也有），
   `event.fromExtension` 的读取原样成立；`agent_end.messages`、assistant
   `stopReason: "error"` / `errorMessage` 上游同形，错误 turn 自动续跑逻辑零改动。
6. **死代码清理（strict 类型检查暴露，行为零变化）**：`verification.ts` 的
   `BROWSER_CHECK_TIMEOUT_MS`（声明后从未使用）删除；
   `runBrowserCheck` 的 `workspaceRoots` 参数改 `_workspaceRoots`（从未使用）；
   `projectState` 的 `ctx` 参数改 `_ctx`（从未使用，fork 同款保留签名）。
7. **正则机械修复（语义不变，eslint no-useless-escape）**：`authority.ts`
   字符类里多余的 `\[` 去掉转义（`\]` 保留——类内 `]` 必须转义）；
   `evaluator.ts` 的 `[:.\-]` → `[:.-]`（`-` 移到类尾）。
8. **`prefer-const` 修复**：`finishAudit` 的 `inputFingerprint`（先声明后单次
   赋值）改为赋值处 `const`；`submitContract` channel handler 的 `draft`
   （仅属性变更）改 `const`。
9. **eslint 配置一处新增**（`eslint.config.mjs`，test/extensions 范围）：
   `no-control-regex: off`——fork 搬运的安全代码有意用控制字符正则做清洗/拒绝
   （`redactText` 的 `\u0000-\u001f` 过滤、verification/authority 的 `\u0000`
   argv 拒绝、browser_check 的 ANSI `\x1b` 剥离），改写正则会改变 fork 行为；
   与该范围已有的 `no-empty: allowEmptyCatch` 同一处置。

## 与 fork 行为的差异

- **channel 可用性**：fork 非 RPC 模式 `registerChannel` 抛错；桥降级为不可用
  通道（README 通用差异）。
- **`refineGoal` / 视觉判定走 compat `callLLM`**：无工具路径语义一致
  （`ctx.modelRegistry.streamSimple`）；`ctx.thinkingLevel` 上游是 fork 同名
  成员，compat 按 `"off"` 不传 reasoning。
- **隔离子会话的 model registry**：见非机械改动 3（registerProvider 的临时
  provider 在隔离会话里不可见）。
- **`checkToolStatus` 的带外自调用**：扩展经 `rawGoalChannel.call("goal.getStatus")`
  向宿主发请求——app 桥没有给 goal channel 注册宿主侧方法处理器（fork 的
  ChannelManager 同样没有），两个运行时下带目标的 `checkToolStatus` 都按 5s
  超时返回 `{reachable:false, error:"..."}`。转发逻辑本身由单测的回灌（echo）
  用例钉住（`channel.test.ts`）；`probe-goal-channel.mjs` 按 app 语义如实录制
  超时形状。
- **UI 审批**：`requestGoalApproval` 的 `askUserQuestion` 经 `_compat/ui.ts`
  的 fork 形状 UI hub（`permissionMeta.type = "goal_approval"`，字段照抄）；
  app 侧 GoalPanel 卡片无差别消费。`respondUI` 注入缺 answers 的回答时落定
  `undefined`（README 差异表，fork 会重开对话框）。

## 未覆盖的 fork 用法

- fork 的 `ctx.permissions` / fork 权限运行时：goal-vendor 的 authority /
  工具状态检查是扩展自带的 typed-authority 引擎（`security.ts` / `authority.ts`
  拦在 `tool_call` 事件），**没有**用 fork 权限运行时或 `ctx.permissions`，
  因此未引入 `_compat/permissions/`。
- `ctx.fs` / `ctx.fileSnapshotManager` / `ctx.getSettings`：本扩展未使用。

## 磁盘写入路径（对照 AGENTS.md 路径变量表）

| 路径                                                                                                                 | 变量                               | 写入内容                                          |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------- |
| `<PI_AGENT_DIR>/pi-goal/sessions/<sha256(sessionId)[:24]>/state.json`                                                | `<PI_AGENT_DIR>` 派生              | GoalState 全量镜像（原子写）                      |
| `<PI_AGENT_DIR>/pi-goal/sessions/<hash24>/evidence.json`                                                             | 同上                               | evidence 数组镜像                                 |
| `<PI_AGENT_DIR>/pi-goal/sessions/<hash24>/events.jsonl`                                                              | 同上                               | `GoalEventRecord` 追加日志                        |
| `<PI_AGENT_DIR>/pi-goal/sessions/<hash24>/setup.lock`                                                                | 同上                               | 跨进程 setup 锁（O_EXCL，10 分钟陈旧接管）        |
| `<PI_AGENT_DIR>/pi-goal/current/index.json`                                                                          | 同上                               | 当前 goal 索引（goalId/status/revision 摘要）     |
| 会话 JSONL 内 `custom` 条目 `pi-goal-state-v1`                                                                       | `<SESSION_ROOT>/<sessionId>.jsonl` | state 每次 persist 的分支条目（`pi.appendEntry`） |
| 会话 JSONL 内 `custom_message` 条目 `pi-goal-continuation-v1` / `pi-goal-setup-continuation-v1` / `pi-goal-complete` | 同上                               | 续跑/完成消息（`pi.sendMessage`）                 |

（路径与 fork 逐字节一致：`getAgentDir()` 来自 `_compat/storage.ts`，`PI_CODING_AGENT_DIR`
可覆盖；没有引入任何新路径。）

## 无上限结构核查（按任务要求如实报告）

fork 自带以下有界结构，迁移后保持原样：`observations` 截尾 250、`evidence`
500、`evaluatorReports` 100、`auditReports` 50、`recoveryEvidence` 250（都在
`GoalStore.persist` 里 `slice` 裁剪 + 落盘重建）；`interrupt.attempts` 截尾 8、
`deferredRisk.alternativeToolCallIds` 只增但有 deferredRisk 单例覆盖；
`repeatedToolCalls` 命中上限 3 后走 doom-loop 恢复并可被成功结果/evidence
清除；后台任务用单例锁文件 + 10 分钟陈旧接管，`verificationRecoveryTimer`
是**单发** `setTimeout`（10 分钟窗口、`unref`、cancel 路径齐全，无 loop-scheduler
那类 >24.8 天溢出问题）；评估器/审计的隔离子会话每次用完 `dispose` 并从
`active` 集合移除（`abortAll` 兜底）。
**发现一处 fork 固有的无上限增长**：`state.outcome.amendments`（用户 steering
列表）只增不裁剪——每个 amendment 是一条小红记录（id/text/时间戳），正常会话
量级下不构成风险，但长会话高频 steering 时会随 state.json 全量落盘放大。按
「发现 fork 无上限结构如实报告、不悄悄改行为」的要求，本迁移**未**改动它，
建议作为 fork 侧的后续修复项。

## 测试

- `test/unit/extensions/goal-vendor/`（fork 全部 12 个测试文件逐用例迁移，
  fork ExtensionRunner/ChannelManager/testkit → `_compat/testing` 工具包 +
  内存桥；`PI_CODING_AGENT_DIR` 全程指临时目录）：
  - `channel.test.ts`：fork `goal-vendor-channel.test.ts` 全量 17 例 + 2 个
    `checkToolStatus` 例（fork-realnames 夹具的空会话形状对账 + 回灌自调用）；
  - `load.test.ts`：fork `goal-vendor-load.test.ts` 4 例；
  - `setup-adopt.test.ts`：fork 同名 2 例（跨进程锁 adopt）；
  - `audit-resume.test.ts`：fork 同名 5 例（auditing 崩溃恢复 + provider-error
    turn 有界续跑/封顶）；
  - `store-convergence.test.ts`：fork 同名 4 例（纯 state.ts）；
  - `security.test.ts`：fork 同名 2 例；`authority-targets.test.ts`：3 例；
    `authorities-selfheal.test.ts`：5 例；`submit-rejection.test.ts`：4 例；
  - `verification.test.ts`：fork 同名 ~17 例（DENIED_EXECUTABLES/npm/git 只读/
    file_contains/file_exists/command_exit）；
  - `browser-check.test.ts`：fork 同名 ~17 例（URL 校验 + live xbrowser runner
    - 视觉判定 mock）。live xbrowser 用例**默认跳过**（显示为 skipped）：它们会在
      本机真实驱动浏览器（UI 自动化 + 截图），只有显式 `PI_RUN_XBROWSER_TESTS=1`
      且本机装有 xbrowser 时才跑；fork 原版是"装了就跑"。
- `test/integration/extensions/upstream-ext-b5d-live.test.ts`：真实上游 CLI
  live 测试（goal channel 能力表 / 空会话与 setup 后只读形状对账 fork 录制 /
  真实 turn 的 state.json + appendEntry + events.jsonl 落盘形状 / 隔离子会话
  评估决策跑通且无第二桥 / 按 PID 清理无残留）。
- `scripts/pi-contract/probe-goal-channel.mjs`：对给定 CLI（fork 或上游 + goal
  扩展）以完全相同输入跑 setup → 只读探测 → 清理，形状摘要写
  `logs/pi-contract/<label>.goal-shapes.json`（HOME/PI_CODING_AGENT_DIR 隔离；
  按 spawn PID 清理）。
- 放弃的测试：无。fork 的 `goal-vendor-rpc.test.ts`（fork RpcClient 子进程）由
  live 测试等价承接（fork RpcClient 不存在于本仓）。
- 上游事件序列适配：非 mechanical 0 的 agent_end/agent_settled 拆分反映在测试
  夹具上——runner 型单测（channel.test 的 settle 用例、audit-resume 的
  provider-error 组）每轮在 `agent_end` 之后补发 `agent_settled`（上游运行时
  每轮的真实序列），断言内容与 fork 逐条一致。
