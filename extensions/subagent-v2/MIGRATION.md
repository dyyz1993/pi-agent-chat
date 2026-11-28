# subagent-v2 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/subagent-v2/{index.ts,contract.ts,subagent-shared/*}`
- `contract.ts` / `subagent-shared/{contract.ts,types.ts,index.ts,utils.ts,render.ts}`
  除 import 行外逐字节一致（fork 的 tab 缩进保留）；`index.ts` 只改 import 块、
  新增本地 `StringEnum` helper、工厂入口与 `pi.` → `api.` 调用点（7 处机械替换）。

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                                                         | 迁移后                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `import { StringEnum } from "@dyyz1993/pi-ai"`                                                    | 本目录 `index.ts` 顶部私有 helper（fork `packages/ai/src/utils/typebox-helpers.ts` 逐字节搬运，含 default 支持）           |
| `import { type AgentScope, discoverAgents } from "@dyyz1993/pi-coding-agent"`                     | 本目录 `agent-discovery.ts`（fork 核心最小移植，见下）                                                                     |
| `import { type ExtensionAPI } from "@dyyz1993/pi-coding-agent"`                                   | `@earendil-works/pi-coding-agent`                                                                                          |
| `createTypedChannel`                                                                              | `../_compat/index.ts`                                                                                                      |
| `import { Text } from "@dyyz1993/pi-tui"`                                                         | `@earendil-works/pi-tui`（`Text(text, 0, 0)` 构造签名一致）                                                                |
| `import { getExtensionRuntimeResourcePolicy } from "../runtime-policy.ts"`                        | `./agent-discovery.ts`（fork `extensions/runtime-policy.ts` 的 env fallback 一并随迁）                                     |
| `import type { Message } from "@dyyz1993/pi-ai"`（subagent-shared/types.ts）                      | `@earendil-works/pi-ai`                                                                                                    |
| `import { withFileMutationQueue } from "@dyyz1993/pi-coding-agent"`（utils.ts）                   | `@earendil-works/pi-coding-agent`（上游根入口同名导出，签名 `withFileMutationQueue<T>(filePath, fn)` 一致）                |
| `import { Theme, ThemeColor, getMarkdownTheme } from "@dyyz1993/pi-coding-agent"`（render.ts）    | `@earendil-works/pi-coding-agent`（上游同名导出；`Markdown(text, 0, 0, mdTheme)` 构造签名一致）                            |
| `import { Container, Markdown, Spacer, Text } from "@dyyz1993/pi-tui"`（render.ts）               | `@earendil-works/pi-tui`（`Container.addChild` 一致）                                                                      |
| `import type { ChannelContract } from "@dyyz1993/pi-coding-agent"`（subagent-shared/contract.ts） | `../../_compat/index.ts`                                                                                                   |
| `pi.registerChannel("subagent")`                                                                  | `registerPrimaryChannel("subagent")`（`../coordinator/shared-channel.ts`）                                                 |
| `pi.registerChannel(COORDINATOR_CHANNEL_NAME)`                                                    | `attachChannel(COORDINATOR_CHANNEL_NAME)`（复用 coordinator 扩展注册的同一 channel，fork runner 的 resolvedChannels 语义） |
| `pi.registerTool` × 2 / `pi.appendEntry` × 5                                                      | `api.registerTool` / `api.appendEntry`（`createCompatApi(pi, undefined, "subagent-v2")`）                                  |

## 非机械改动（逐条）

1. **`agent-discovery.ts`（新文件）**：上游没有 `discoverAgents`，把 fork 核心
   `src/core/agent-types.ts` 的发现逻辑最小移植为扩展私有模块——`loadAgentsFromDir`
   （.md + 软链、frontmatter 缺 name/description 跳过）、`findNearestProjectAgentsDir`
   （向上找 `.pi/agents`）、`mergeAgentsByPriority`（后组按 name 覆盖）、
   `getBuiltinAgents`（build → explore → plan，名字/描述/顺序与 fork 一致）、
   `discoverAgents`（user/project scope 与 runtime policy 门控，`getAgentDir`
   走 `_compat` 的 fork 兼容实现）。裁剪点：fork `AgentConfig` 的其余字段
   （tools/systemPrompt/avatar/tier 等）本扩展不消费，不搬运；frontmatter 其余
   字段的 coercion 与 console.warn 提示不搬运。fork 的 `parseFrontmatter` YAML
   解析失败会向上抛错（tool execute 报错）；移植版 catch 后按"无 frontmatter"
   处理（跳过该 agent）——畸形 frontmatter 的 agent 文件从"扩展崩溃"变为"该
   agent 不可见"，是唯一解析语义差异。YAML 解析用 `yaml`（与上游
   `@earendil-works/pi-coding-agent` 同版本 2.9.0；已作为本仓直接依赖声明在
   package.json 里——lsp 扩展也直接 import 它，不能只靠传递依赖被提升）。
2. **runtime-policy**：fork `extensions/runtime-policy.ts` 探测核心包
   `getRuntimeResourcePolicy` 导出；上游没有该导出，恒走 env fallback
   （`PI_RUNTIME_KIND` / `PI_REMOTE_SSH_TOOL_PROXY`），与 fork 在无导出环境下
   的行为一致。共享模块住在 `_compat/runtime-policy.ts`（learning 扩展也用它，
   和 fork 的目录布局一样只有一份），本目录的 `agent-discovery.ts` 原样再导出。
3. **subagent channel 的类型化 server 包装**：fork 里
   `const channel = createTypedChannel<SubagentChannelContract>(rawChannel).server`
   注册后从未使用（fork 无 tsc 检查所以没报）；`tsconfig.extensions.json` 的
   `noUnusedLocals` 不允许。改为 `void createTypedChannel<SubagentChannelContract>(rawChannel)`
   ——保留注册副作用与 ServerChannel 的帧分发行为（宿主误调方法时打
   "no handler" 日志，fork 一致），不保留未使用的局部变量。
4. **`execute(toolCallId, …)` → `_toolCallId`、`{ expanded }` → `{ expanded: _expanded }`、
   handler/server-proxy 的 `fromSessionId` → `_fromSessionId`（coordinator 目录）**：
   fork 同名参数未使用，`noUnusedParameters` 要求下划线前缀（与已迁批次
   bash-ext/preview/todo-ext 的写法一致）；仅改参数名，无逻辑改动。

## 与 fork 的行为差异

- channel 可用性：fork 非 RPC 模式 `registerChannel` 抛错；桥降级为不可用通道。
- `coordinatorClient.call("session_delegate_sync")` 的真实执行方是 app 侧
  `handleCoordinatorDelegateSyncOperation`（fork 与上游重建一致，app 代码零改动）；
  扩展只负责"发现 agent → 解析变量模板 → 递归深度检查 → project-agent 确认 →
  经 coordinator channel 调宿主 → appendEntry → 渲染"。fork 核心的子任务机制
  （`src/core/agents/subtask.ts`、`PI_SUBAGENT_DEPTH` 的设置方）不在 CLI 扩展里：
  扩展只读 `process.env.PI_SUBAGENT_DEPTH`（由 app 在 spawn 子会话时注入），迁移
  原样保留；上游重建 app 当前未设置该变量，深度恒从 0 起算——与 fork 生产在
  app 未注入时的行为一致。
- `client.on("delegate_progress")`：contract 声明了事件、fork 无任何发送方
  （见 coordinator/MIGRATION.md），原样保留死路径。
- `resolveSessionPath` 的缺省 base 硬编码 `~/.pi/agent/sessions`（fork 原样），
  不读 `PI_CODING_AGENT_DIR`——保留 fork 行为，未"顺手修正"。

## 未覆盖的 fork 用法

- 无 fork 核心私有 API 依赖（DataDir / fileSnapshotManager / callLLM 均未使用）；
  fork 核心 `discoverAgents` / `withFileMutationQueue` / `getMarkdownTheme` 的
  替代见上文非机械改动 1 与入口改动表。

## 测试

- `test/unit/extensions/subagent-v2/utils.test.ts`：fork
  `subagent-shared/utils.test.ts` 33 例逐用例搬运（`Message` 类型改上游 pi-ai）。
- `test/unit/extensions/subagent-v2/extract-parent-todos.test.ts`：10 例逐用例搬运。
- `test/unit/extensions/subagent-v2/resolve-session-path.test.ts`：9 例逐用例搬运。
- `test/unit/extensions/subagent-v2/agent-discovery.test.ts`：新写 9 例（覆盖
  移植实现：builtin 顺序、user/project 发现与合并优先级、缺 description 跳过、
  scope 门控、runtime policy env fallback、坏 YAML 降级；全部走临时目录与隔离
  `PI_CODING_AGENT_DIR`）。
- live：`test/integration/extensions/upstream-ext-b5a-live.test.ts` 5 例
  （coordinator/subagent-v2 一起加载的能力表、空 store list 形状对照 fork-full
  夹具、session_delegate 全方法往返 + coordinator-tasks.json 落会话目录、
  真实 turn 调 session_delegate 工具、真实 turn 调 subagent 工具
  （session_delegate_sync depth=1 + toolCallId））。
- `test/unit/extensions/coordinator/shared-channel.test.ts`：5 例，覆盖本扩展
  依赖的 attach 语义（见 coordinator/MIGRATION.md）。
- fork 的 `render.ts`（`renderSingleResult`/`formatToolCall`/`aggregateUsage`）在
  fork 里就没有专属测试（fork `subagent-shared/` 只测 utils），无测试可迁。
