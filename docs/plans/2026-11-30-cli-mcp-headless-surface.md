# CLI / MCP 无头接入面：把整套架构的功能暴露给终端与外部 Agent

> 状态：**三期全部实现并合并（2026-11-30）**——P0 CLI（PR #214 → `4d9a4cea`）、P1 server 侧 coordinator WS RPC（PR #215 → `a90bdee1`）、P1 MCP server（PR #216 → `6871270b`）；验收 C1~C4 / M1 / M2 已按用户要求改成自动化代验（见 §7 末尾）。本文 2026-11-30 基于对 master `8363a002` 的两轮代码调研写成（前端→RPC 映射盘点 + 上游 1.7.0 能力盘点，全部结论带文件出处）。本文是施工图：功能清单、分期、每期测试与验收标准都在，实现者不需要重新调研；实现进度见 §7。
>
> 用户原话（2026-11-30）："所有的功能都能够通过 CLI 去实现哦，或者 MCP 都可以。这样的话，有时候不太方便做 UI 去对话的话，可以通过 MCP 呀，或者是 CLI 去对话。" —— 目标：**不打开 UI，也能用上整个架构（同一个大脑、同一份会话、同一套扩展）**。

---

## 0. 一句话架构决策（先读这个）

**CLI 和 MCP 都不做自己的引擎，都连 app server 的 WebSocket**——和浏览器前端走同一条 RPC 通道。

```
终端 CLI（chat）          外部 Agent / IDE（Claude Code 等）
      │  WS + token              │  MCP stdio
      │                          │
      └────────► 本仓库的 MCP server（stdio 子进程）──┘
                        │ 同一条 WS
                        ▼
              app server（pi-agent-chat）   ← 会话/扩展/权限/续跑/记忆/委派 全在这层
                        │ 起子进程（--mode rpc + -e 24 扩展）
                        ▼
              上游 pi CLI 1.7.0（裸引擎）
```

**明确不做的事（实现者必读）：**

- ❌ 不要直接 spawn 上游 `pi --mode rpc` / `--print` 来做 CLI——那会绕过整个 app 层（没有 24 个扩展、没有权限运行时、没有会话注册、没有续跑/记忆/goal/委派），等于另一个产品。
- ❌ 不要用上游 SDK（`createAgentSession`）进程内嵌——同样绕过 app 层，且 SDK 会话不加载内置扩展（`node_modules/@earendil-works/pi-coding-agent/docs/sdk.md` 明确说明）。
- ❌ 上游**不能**当 MCP 服务端（`pi-mcp` 是纯客户端 SDK，`dist/` 里没有任何 server/listener 实现，调研已 grep 证实）——MCP server 这半边必须我们写在 app 层。
- ❌ 不要碰 `src/mainview/**`（本规划零 UI 改动）。
- ✅ 所有功能复用 app server 现有的 RPC / channel；唯一需要新增的 server 能力见 §3.3。

---

## 1. 现状调研结论（事实，均已核对到文件）

### 1.1 app server 已暴露的面（够全）

- **253 个 WS RPC 方法**，按域：agent 91、project 42、goal 18、git 15、session 11、file 11、memory 10、learning 8、hooks 8、system 7、snapshot 6、bash 5、updater 4、notification 4、timer 3、subagent 3、rules 2、lsp 2、usage/todo/coordinator 各 1（全集见 `src/shared/modules/*.ts` 的 `"x.y": {params, result}` 声明）。
- **12 个扩展 channel**（fd3 桥），方法清单单一来源 `src/shared/constants/channel-methods.ts` 的 `CHANNEL_METHOD_MAP`；前端从不直连 channel，全部经 server handler 转发（`src/shared/handlers/channel-helpers.ts` 的 `forwardToChannel`）。
- **已核实**：前端没有任何 channel 调用的方法缺席 `CHANNEL_METHOD_MAP`。

### 1.2 headless 客户端的真实缺口（只有 3 个）

| 缺口                   | 现状                                                                                                                                                                                                        | 处置                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 创建委派任务           | `coordinator.delegate*` 是**扩展→app 方向**的 channel 调用（`extensions/coordinator/handler.ts:330`），没有注册成 WS RPC；委派工具 `session_delegate` 是给模型用的（`extensions/coordinator/index.ts:190`） | 新增 `coordinator.delegate` 等 4 个 WS RPC（§3.3） |
| `project.browseFolder` | 走系统原生选目录对话框，天然交互式                                                                                                                                                                          | CLI/MCP 不需要——直接传路径                         |
| OS 级通知              | 浏览器 PWA 通知；但 server 侧 Drel 深链接推送已存在（`PUBLIC_PI_CHAT_URL` 门控）                                                                                                                            | 无需做                                             |

另有一个死方法顺手清理：`agent.replayHoldEvents`（`src/shared/modules/agent.ts:31`）声明了但没有任何 handler。

### 1.3 无头客户端必须处理的事件面（对齐 UI 的最小集）

WS 事件目录 = `src/shared/rpc-schema.ts` 的 `RPCEvents`；`agent.event` 的 payload 是 `{sessionId, event: AppAgentEvent}`，联合类型在 `src/shared/agent/protocol/index.ts:208-240`。

**必须订阅**：`agent.event`（主流：`agent_start → message_start/update/end → tool_execution_start/update/end → agent_end → agent_settled`，另有 `compaction_*` / `auto_retry_*` / `queue_update` / `entry_appended` / `extension_error` / `custom_entry`）、`agent.notify`、`agent.session_status_changed`、`agent.session_renamed`。

**必须应答**：`extension_ui_request`（方法：`askUserQuestion / select / confirm / input / editor`，可能带 `permissionMeta`——这就是权限审批和提问卡片；用 RPC `agent.respondUI {sessionId, requestId, response}` 应答）。**断线后未决请求可从 `agent.getState().pendingUIRequests` 恢复**——不用自己做重放。

**按功能追加订阅**：`todo.event`、`bash.event`、`lsp.event`、`rules.event`、`hooks.executed/blocked`、`memory.*`、`learning.*`、`goal.event`、`subagent.event`、`coordinator.session_*`、`loop-scheduler.event`。

⚠️ **两个容易踩的坑**（调研实测发现）：

1. `file-review` / `file-snapshot` 的 channel 推送**被 server 主动丢弃不出广播**（`src/shared/agent/event-handler.ts:146-155`，因为是批量大 payload）——无头客户端要**轮询 RPC**（`change-review.pending` / `snapshot.list`），不能等事件。
2. server **没有事件重放缓冲**——断线重连的正确姿势 = 重新 subscribe + 重新拉 `agent.getFullMessages`（和前端 `src/mainview/stores/session-active-session.ts:142` 一致）。

### 1.4 连接与鉴权（拿来就用）

- 地址：`ws://host:PORT/ws?token=<AUTH_TOKEN>`（token 只认 query 参数，`src/gateway/ws-handler.ts:46-57`）。
- 帧（`@dyyz1993/rpc-core`，Node 可直接用 `createTypedClient` + `WebSocketTransport`，前端 `src/mainview/lib/api-client.ts:202-207` 就这么用）：
  - 请求 `{id, type:"request", method, params}` → 响应 `{id, type:"response", result?}` / `{..., error:{code,message}}`
  - 订阅 `{id, type:"subscribe", eventType, filter}`（filter 按 metadata 部分匹配，`{sessionId}` 或 `{}` 全收）
  - 事件 `{type:"event", eventType, payload, metadata?, timestamp}`
- 多用户：`TOKEN_USERS="token1=user1,..."` 时子 token 只能碰自己建的会话与打开过的项目（`src/shared/agent/session-ownership.ts`，内存态、重启失效、主 token = 管理员无限制）。CLI/MCP 直接复用这套，不另造鉴权。
- 心跳：server 30s ping；>1MB 背压时事件会被丢（RPC 响应不会）。

### 1.5 可复用的现成测试与驱动资产

| 资产                                                               | 用途                                                                                                                                                |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@dyyz1993/rpc-core` 的 `createTypedClient` + `WebSocketTransport` | 帧层直接复用，不要手拼 JSON                                                                                                                         |
| `scripts/pi-contract/e2e-app-upstream.mjs`（1048 行）              | **CLI 的最佳模板**：`wsConnect` / `rpc()` / `waitForAgentEvent` / 完整会话流程（create→start→等 capabilities→send→等 settled→getFullMessages→stop） |
| `scripts/pi-contract/mock-model-server.mjs`                        | 假模型（按对话内容路由，零 token 成本跑全链路）                                                                                                     |
| `test/helpers/integration-server.ts`                               | 起隔离真实 server 的标准配方（HOME/agentDir/appConfigDir 全隔离）+ 哨兵测试会拦没隔离的用例                                                         |
| `scripts/release/smoke-release-shape.mjs`                          | 对发布产物跑最小断言的范式                                                                                                                          |

### 1.6 上游能力边界（决定哪些必须建在 app 层）

- 上游 stdio RPC（`--mode rpc`）只有 **30 个命令、单会话单进程、无订阅过滤、无 `navigate_tree` 命令、无 HTTP/socket 监听、无 MCP 服务端**（全部 grep 证实，出处 `node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/`）。
- 上游能当 MCP **客户端**：`~/.pi/agent/mcp.json`（`mcpServers`，exposure 默认 `codemode`）。CLI/MCP 用户若想给会话配 MCP，走现有 `agent.getMcpServers` / `settings.json` 即可，本规划不新增。
- 上游有进程内 SDK（`createAgentSession`），但如 §0 所述不用它。

---

## 2. 功能清单（无头面 = 现有能力的映射表）

> 每行 = 一个无头能力 → 它依赖的现有 server 方法（都在 `src/shared/handlers/` 有实现）。**没有一行需要新写业务逻辑**；§3.3 的 4 个新 RPC 除外。

### 2.1 会话生命周期

| 能力                               | 依赖                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------- |
| 列会话（含状态/项目）              | `project.scanSessions` / `project.listRecent` / `agent.batchGetSessionsStatus`         |
| 新建 / 打开 / 删除 / 重命名 / 固定 | `session.create` / `agent.start` / `session.delete` / `session.rename` / `session.pin` |
| 历史消息（分页）                   | `agent.getFullMessages` / `getFullMessagesAround` / `getMessageNavPage`                |
| 会话统计 / 上下文占用              | `agent.getSessionStats` / `agent.getContextUsage`                                      |

### 2.2 对话控制

| 能力                             | 依赖                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 发消息（流式收回答）             | `agent.send` + `agent.event` 订阅                                                                                  |
| 插话 / 排队 / 清队列             | `agent.steer` / `agent.followUp` / `agent.getQueue` / `agent.clearQueue` / `agent.promoteQueuedFollowUp`           |
| 停止                             | `agent.stop` / `agent.abort`                                                                                       |
| 压缩 / 自动压缩 / 自动重试       | `agent.compact` / `agent.setAutoCompaction` / `agent.setAutoRetry` / `agent.abortRetry`                            |
| 换模型 / 档位 / 思考等级         | `agent.getAvailableModels` / `agent.setModel` / `agent.switchTier` / `agent.setThinkingLevel` / `agent.cycleModel` |
| 中断后续跑（状态 / 继续 / 自动） | `agent.getResumeStatus` / `agent.continue` / `agent.autoResume`                                                    |

### 2.3 交互应答（权限 / 提问）

| 能力              | 依赖                                                               |
| ----------------- | ------------------------------------------------------------------ |
| 收权限 / 提问请求 | `extension_ui_request` 事件 + `agent.getState().pendingUIRequests` |
| 应答              | `agent.respondUI`                                                  |
| 权限档位 / 规则   | `agent.setPermissionMode` / `agent.getSettings`+`setSettings`      |

### 2.4 文件与仓库

| 能力                       | 依赖                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| 浏览 / 读写文件            | `file.listDir` / `file.readFile` / `file.writeFile` / `file.editFile` / `file.delete`                   |
| git 全套                   | `git.status/diff/log/commit/add/push/pull/checkout/branches/worktreeList/worktreeAdd`                   |
| 变更审查（待审 / 批 / 驳） | `change-review.pending/approvals/approve/reject/approveAll/rejectAll`（**轮询，无推送**，见 §1.3 坑 1） |
| 快照 / 回滚                | `snapshot.list/get/rollback/unrevert` + `agent.navigateTree` / `agent.previewRollback`                  |

### 2.5 执行与后台

| 能力                      | 依赖                                                                           |
| ------------------------- | ------------------------------------------------------------------------------ |
| 跑 bash / 后台进程 / 日志 | `bash.list` / `bash.command` / `bash.readLog` / `bash.watchLog` + `bash.event` |
| Todo                      | `todo.list` + `todo.event`                                                     |
| LSP 诊断                  | `lsp.status` / `lsp.setMode` + `lsp.event`                                     |

### 2.6 记忆与知识

| 能力                                  | 依赖                                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 记忆读写 / 规则                       | `memory.listFiles` / `memory.remember` / `memory.addRule` / `memory.removeRule` + `memory.*` 事件 |
| 学习面板功能（快照 / 候选 / curator） | `learning.getSnapshot` / `learning.approveCandidate` / `learning.runCurator`                      |
| 记录到记忆                            | `memory.remember`（= save_memory）                                                                |

### 2.7 目标与调度

| 能力                                         | 依赖                                                                                                                                                       |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Goal 全生命周期（起草 / 审批 / 报告 / 历史） | `goal.getStatus` / `goal.startSetup` / `goal.getPendingContract` / `goal.approveContract` / `goal.getTaskReport` / `goal.getTriggerHistory` + `goal.event` |
| 定时任务（loop）                             | `loop-scheduler.callChannel`（list/create/update/toggle/remove/getStatus） + `loop-scheduler.event`                                                        |
| 委派任务（子任务）                           | 列表/状态走 `coordinator.session_event` + 子会话 RPC；**创建**见 §3.3                                                                                      |

### 2.8 配置与环境

| 能力                                          | 依赖                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 扩展 / 技能 / 资源文件 / Agent 定义           | `agent.getExtensions` / `agent.getSkills` / `agent.getContextFiles` / `agent.getAgents` / `agent.readResourceFile` |
| MCP server 配置（会话的 MCP 客户端）          | `agent.getMcpServers` / `agent.toggleMcpServer` / `agent.restartMcpServer`                                         |
| 档位模型 / 设置 / 项目信任 / 沙箱             | `agent.get/setTierModels` / `agent.getSettings` / `agent.getProjectTrust` / `agent.getExecutionSandbox`            |
| 项目管理 / Quick Create / SSH 项目 / worktree | `project.*`（42 个方法全覆盖，含 `project.confirmQuickCreate`）                                                    |
| 通知设置（Drel 推送开关）                     | `notification.getSettings` / `setAgentEndPush*`                                                                    |

---

## 3. 要新建的东西（全部清单）

### 3.1 P0 — `cli/` 终端对话客户端

**位置**：仓库根新建 `cli/` 目录（`cli/pi-chat.mjs` 入口 + `cli/lib/*.mjs`）。跑在仓库 checkout 里（`node cli/pi-chat.mjs` 或 `bun run chat`），依赖只用现有 `ws` + `@dyyz1993/rpc-core`（**零新 npm 依赖**）。

**连接配置**：env `PI_CHAT_URL`（默认 `ws://127.0.0.1:3100`）+ `PI_CHAT_TOKEN`（必填；不设时若连不上给出明确报错）。不落盘、不进日志（铁律：token 永不打印）。

**形态 A：一次性模式（先做，最好测）**

```bash
node cli/pi-chat.mjs -p "跑一下测试并总结失败原因"          # 新会话跑完退出
node cli/pi-chat.mjs --session <id> -p "继续"              # 指定会话
node cli/pi-chat.mjs --resume -p "..."                     # 交互挑会话
node cli/pi-chat.mjs -p "..." --project /path/to/repo      # 指定项目
node cli/pi-chat.mjs -p "..." --json                       # 机器可读输出（JSON 行事件 + 最终回答）
```

语义：`session.create`（或复用）→ `agent.start` → 订阅 → `agent.send` → 流式打印 → 等 `agent_settled` → 打印最终回答 → `agent.stop`。非 TTY 下自动变 JSON 模式（方便脚本接）。

**形态 B：交互 REPL**

```bash
node cli/pi-chat.mjs                    # 进入 REPL：读一行 → 发送 → 流式打印 → 回到提示符
```

- 输入行直接发 `agent.send`；**流式中再输入 = steer**（server 已有队列语义，客户端只是转发）。
- 命令前缀 `/`（第一版最小集）：`/sessions`（列会话）、`/switch <id>`、`/new`、`/model [query]`（列/换模型）、`/compact [说明]`、`/stop`、`/status`（队列/上下文占用/待决请求）、`/review`（列出待审变更）、`/approve <path>`、`/reject <path>`、`/resume`（中断续跑状态/继续）、`/todo`、`/quit`。每个 `/` 命令 = 一次 RPC 调用 + 结果格式化，实现薄。
- **流式渲染**：`message_update` 增量打文本（delta 在 `assistantMessageEvent`）；工具调用打单行状态（`⚙ bash …` / `✓ bash (1.2s)`）；thinking 默认折叠不显示。
- **UI 请求应答（关键，权限/提问在终端的形态）**：收到 `extension_ui_request`（askUserQuestion/select/confirm/input）→ 在终端原样渲染选项 → 读用户输入 → `agent.respondUI`。带 `permissionMeta.dangerous_bash` / `path_boundary` 的请求显示成 `[权限]` 样式。断线重连后先查 `agent.getState().pendingUIRequests` 补渲染。
- **重连**：WS 断开自动重连（指数退避，上限 5 次），重连后 re-subscribe + 重拉 `getFullMessages` 补历史。

**明确不做（第一版）**：彩色 diff 渲染、mermaid、图片、主题、多项目并行 tab。这些是 UI 的事。

### 3.2 P1 — `cli/mcp-server.mjs` MCP 服务端（stdio）

**目的**：让 Claude Code / Codex / Cursor 等外部 Agent 把本 app 当工具用。MCP 协议用 stdio 传输（外部 Agent 负责 spawn 我们，配置写在其自己的 MCP 配置里；本机/远程 server 由 env 指定）。

**依赖**：MCP 协议 SDK `@modelcontextprotocol/sdk`（**唯一新增 npm 依赖**，实现时确认走 npmjs registry；协议细节以 SDK 为准，本文不固定版本号）。

**工具面（一个功能域一个工具，数量克制，目标 ≤ 16 个）**：

| 工具名                                                | 入参（概要）                                                        | 返回                                                                                | 背后 RPC                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `sessions_list`                                       | `projectPath?`                                                      | 会话数组（id/名称/时间/状态）                                                       | `project.scanSessions` + `agent.batchGetSessionsStatus`              |
| `session_create`                                      | `projectPath`                                                       | `{sessionId}`                                                                       | `session.create`                                                     |
| `send`                                                | `sessionId`, `content`, `waitForSettled?=true`, `timeoutMs?=300000` | 默认阻塞到 settled：`{answer, toolCalls[], usage}`；`waitForSettled=false` 立即返回 | `agent.send` + 订阅等 `agent_settled` + `agent.getLastAssistantText` |
| `messages`                                            | `sessionId`, `afterEntryId?`, `limit?`                              | 消息页                                                                              | `agent.getFullMessages`                                              |
| `status`                                              | `sessionId`                                                         | streaming/idle + 队列 + **pendingUIRequests**                                       | `agent.getStatus` / `agent.getState` / `agent.getQueue`              |
| `respond_ui`                                          | `sessionId`, `requestId`, `response`                                | `{ok}`                                                                              | `agent.respondUI`                                                    |
| `abort`                                               | `sessionId`                                                         | `{ok}`                                                                              | `agent.stop`                                                         |
| `steer`                                               | `sessionId`, `message`                                              | `{ok}`                                                                              | `agent.steer`                                                        |
| `resume_status` / `resume_continue`                   | `sessionId`                                                         | `ResumeStatus` / `ResumeContinueResult`                                             | `agent.getResumeStatus` / `agent.continue`                           |
| `models` / `set_model`                                | `sessionId` [, `provider`, `modelId`]                               | 模型列表 / `{ok}`                                                                   | `agent.getAvailableModels` / `agent.setModel`                        |
| `compact`                                             | `sessionId`, `instructions?`                                        | `CompactionResult`                                                                  | `agent.compact`                                                      |
| `review_pending` / `review_approve` / `review_reject` | `sessionId` [, `path`]                                              | 待审清单（含 unifiedDiff）/ `{ok}`                                                  | `change-review.*`（轮询语义天然适合 MCP）                            |
| `snapshot_rollback`                                   | `sessionId`, `snapshotId?`                                          | `RollbackResult`                                                                    | `snapshot.rollback`                                                  |

设计约束：

- **工具是有界的**：不把 253 个 RPC 一对一透传（外部 Agent 会被工具表淹没）；上面 16 个覆盖"对话 + 观察 + 审批 + 回退"的主干，其余能力走 CLI。
- **鉴权沿用 token**：`PI_CHAT_URL` / `PI_CHAT_TOKEN` env；TOKEN_USERS 语义天然生效（子 token 只见自己的会话）。
- **并发**：MCP server 内部维护一条 WS 连接（可复用 3.1 的连接库）；`send` 的阻塞等待按 sessionId 串行化，多工具并发调用排队。
- **超时**：`send` 默认 5 分钟；超时**不中止**会话，返回"仍在跑 + status 工具可查"（外部 Agent 可再轮询）。

### 3.3 P1 — server 侧新增（最小）

新增 RPC（`src/shared/modules/coordinator.ts` 声明 + `src/shared/handlers/coordinator.ts` 实现，转发到现有 channel 处理器 `extensions/coordinator/handler.ts`）：

- `coordinator.delegate {parentSessionId, task, agent?, worktree?}` → 委派创建（等价于模型调 `session_delegate` 工具）
- `coordinator.delegateSend {delegateId, content}` / `coordinator.delegateStatus {delegateId}` / `coordinator.delegateList {parentSessionId}`
- 回滚安全：只增不改；`coordinator` channel 现有 9 个方法不动。

顺带清理：删除死方法 `agent.replayHoldEvents`（声明无 handler，前端未调用——实现时先 grep 复核一遍再删）。

### 3.4 P2（明确不在本期）

- CLI 富渲染（diff/图片/mermaid）、审批行内快捷键、多项目 tab
- MCP resources / prompts（MCP 的另外两个原语）
- CLI 的 npm 全局发包 / 安装到部署机（xyz-mac 等）
- 把上游 stdio RPC 的 30 命令做成透传工具（会绕过 app 层语义，禁止）

---

## 4. 测试方案（每期都有，红→绿才准合）

> 现有基建：`test/unit` 316 文件、`test/integration` 124、`test/regression` 46、Playwright 分层 e2e；隔离铁律——**任何起真实 server/CLI 的测试必须用 `test/helpers/integration-server.ts` + `isolatedCliEnv`，哨兵 `test/regression/agent/isolated-runtime-in-tests.test.ts` 会拦**。新增测试全部放 `test/unit/cli|server`、`test/integration/cli|server`，跑法沿用 `bunx vitest run <路径>`。

### 4.1 P0 CLI

**单元（假 WS，不起进程）** `test/unit/cli/`：

1. 帧层：请求/响应按 id 配对；超时报错；订阅重连后自动 re-subscribe。
2. 事件累积：`message_update` 增量 → 最终文本拼接正确；`agent_settled` 触发完成回调。
3. UI 请求应答：select/confirm/input 三种请求 → 生成正确 `respondUI` payload；`permissionMeta` 渲染标记。
4. one-shot 退出码：正常完成 0；`aborted`/`error` 停止原因非 0（对齐上游 print 语义）。
5. `--json` 模式输出逐行合法 JSON。

**集成（隔离真实 server + 假模型，零 token）** `test/integration/cli/`：6. 全链路：spawn `node cli/pi-chat.mjs -p "TOOLCALL ..."`（stdio 子进程）对着 `startTestServer` + mock 模型 → 断言退出码 0、stdout 含最终回答、会话文件落盘。7. 权限应答链：mock 模型让模型发起 askUserQuestion → CLI 终端应答（喂 stdin）→ `respondUI` 到达扩展 → 任务继续完成。8. 断线重连：server 重启 → CLI 自动重连 → 补拉历史 → 继续。9. `--resume`：列出 server 上会话、选中后接上旧上下文。10. 多用户：`TOKEN_USERS` 下子 token 只见自己会话（复用 `session-ownership` 语义）。

**终端 UX 验收（原计划"需要真人"，2026-11-30 用户授权自动化代验，全部有可重跑的脚本 / 测试）**：

- C1 流式观感（逐字出现、工具单行状态）→ `bun scripts/acceptance/run-repl-pty-smoke.ts`：`expect` 驱动真 pty，断言 SLOW 的 token 逐个到达、`⚙ bash …` / `✓ bash (…ms) — 输出` 单行状态
- C2 Ctrl-C：中断当前发送不退出 REPL；再按退出 → 同上脚本：运行中 `\x03` 后出现"已中止"且提示符回来、REPL 还能继续对话；空闲 `\x03` 以 0 退出；`\x04`（Ctrl-D）以 0 退出
- C3 权限请求在终端的呈现可读、回答方式直觉 → 同上脚本：真实权限审批（假模型发 `rm -rf`）在终端亮出命令和编号选项，`n` 被拦（`✗ bash — User selected "Deny once"`），`y` 放行且命令真的执行（项目里的 `scratch-dir/keep.txt` 被删）；askUserQuestion 用 `1a` 应答
- C4 `--json` 可被 `jq` 消费 → `test/integration/cli/json-jq.test.ts`：在 bash 里用真 `jq` 逐行校验、取 `answer` / `tool_end` / `sessionId`、`--quiet` 只出一行、退出码穿过 `jq | ` 管道不变（机器上没有 jq 时跳过）

### 4.2 P1 MCP server

**单元** `test/unit/mcp/`：

1. 工具清单 = 规格 §3.2 的 16 个（名字/入参 schema 快照断言）。
2. `send` 阻塞语义：waitForSettled=true 时等 settled 才返回；false 立即返回。
3. `send` 并发串行化：同 sessionId 两个调用顺序执行。
4. 超时：不中止会话，返回 running 状态。

**集成** `test/integration/mcp/`：5. spawn `node cli/mcp-server.mjs`（stdio JSON-RPC）→ `tools/list` 断言 → `tools/call sessions_list` → `tools/call send`（隔离 server + mock 模型）→ 断言 answer。6. `respond_ui`：mock 模型发起提问 → 外部先 `status` 看到 pendingUIRequests → `respond_ui` → 任务完成。7. 错误路径：token 错 → 工具返回明确错误；sessionId 无权访问（TOKEN_USERS）→ 403 透传。

**外部 Agent 验收（原计划"人工"，2026-11-30 自动化代验）**：

- 外部 Agent = **上游 pi 的 print 模式**（`--mode json --print`）——它自带的 MCP 客户端是独立实现（stdio 传输、自己的工具命名），不是本仓库的代码；模型 = 脚本化假模型（`test/helpers/mock-model.ts` 的 `ACCEPT:M1` / `ACCEPT:M2` 场景，按对话里已有的工具结果决定下一步调哪个 MCP 工具）。测试：`test/integration/mcp/external-agent-live.test.ts`。
- M1 把 MCP server 配进外部 Agent，让它"列会话 → 发一个任务 → 回报结果"全链路走通 → 工具调用序列恰为 `sessions_list → session_create → send`，回报 `ACCEPT-M1-DONE … outcome=done answer=…`；app 侧会话文件落盘、含任务和工具输出。
- M2 权限请求出现在外部 Agent 对话里并可应答 → `send(waitForSettled=false)` → `status` 轮询到权限请求 → `respond_ui`（照 `status` 给的 `responseExample` 选"允许一次"）→ `status` 轮询到收尾 → `messages` 取回答；被放行的命令真的执行了（`scratch-dir` 被删）。
- 没做的：没有驱动 Claude Code / Codex 这类商业 Agent（会花用户的额度）；它们的 MCP 配置就是 §3.2 的 `mcpServers` 片段，协议层和上面走的是同一套（上游 pi 的 `mcp list` 也确认 `connected, 16 tools`）。

### 4.3 P1 server 新增 RPC

11. `coordinator.delegate` 四方法的 handler 单测（转发正确、错误透传）。
12. 集成：隔离 server 上 headless 创建委派 → `coordinator.session_created` 事件到达 → 子会话出现在列表。
13. 全量回归：`bunx vitest run` 全绿 + `lint` / `format:check` / `tsc --noEmit` 全过（每期合并前必须）。

### 4.4 LLM 级端到端（可选，接现有 `test:e2e-llm` 配置）

14. CLI 对真实模型跑一个脚本化任务（建文件 + cat 确认），断言产物——和 xyz-mac 验收同款。

---

## 5. 验收标准（Definition of Done）

- **P0**：`node cli/pi-chat.mjs -p "<任务>"` 在本机 dev server 上完成一个真实任务（工具调用 + 最终回答 + 退出码正确）；REPL 可持续对话、可 `/model` 换模型、可 `/review`+`/approve` 走完一轮审查；权限请求可在终端应答；新增测试 ≥10 个全绿；全量测试无回归。
- **P1**：外部 Agent 通过 MCP 完成一次"列会话 → 发任务 → 拿回答"全链路；16 工具清单与规格一致；headless 可创建委派任务；新增测试 ≥8 个全绿。
- **通用**：token 不出现在任何日志/报错里；`--help` 完整；文档（本文"实现状态"节 + `AGENTS.md` 一段）随代码合并。

---

## 6. 风险与开放问题

| 风险                                   | 缓解                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 终端渲染坑（raw mode / Ctrl-C / 长行） | 第一版不用 raw mode：逐行读 stdin（readline），Ctrl-C = 中断发送，双击退出；避免整屏 TUI                           |
| 新依赖 `@modelcontextprotocol/sdk`     | 只进 devDependencies + cli 运行时；lockfile 变化走 `bun install --registry https://registry.npmjs.org`（既有铁律） |
| 同一会话 UI 和 CLI 同时使用            | WS 广播天然双客户端；输入交错 = steer/follow-up 语义（server 已有）；文档写明"建议同一时间一个入口发任务"          |
| `send` 阻塞占用 MCP 工具调用           | 超时返回 running + `status` 工具轮询；不中止                                                                       |
| 事件背压丢弃（>1MB）                   | CLI 以 RPC 拉取为准、事件只做触发器（file-review 已经是这个模式）                                                  |
| token 泄漏                             | 只经 env 传入；报错信息脱敏；`--help` 示例用占位符                                                                 |

**开放问题（实现者遇到时问用户，不要自行决定）——2026-11-30 用户已答复**：

1. CLI 要不要支持远程 server（`PI_CHAT_URL` 指向 xyz-mac）——设计上天然支持，但要确认是否开放使用。**用户：先不需要远程连接，需要的话再说。** → 不另做限制也不另做推广，文档只写本机用法。
2. MCP 工具要不要加"只读模式"开关（外部 Agent 只能看不能发）。**用户：可以有只读，但是有需求再说。** → 方向认可、暂不实现。
3. `coordinator.delegate` 的入参形状（是否暴露 worktree/agent 选择）。**用户没有答复**（只回了前两条）→ 维持现状：`agent` 已暴露，`worktree` 不暴露。

---

## 7. 实现状态

每期合并后在此登记：日期 / PR / 完成度 / 偏离设计的决定。

### P0 — `cli/` 终端客户端（2026-11-30，PR #214 → master `4d9a4cea`；CI 六项绿，全量 5949 用例过）

- **交付**：`cli/pi-chat.mjs` + `cli/lib/{events,args,ui-request,client,session,commands,render}.mjs`，`bun run chat` = `node cli/pi-chat.mjs`。一次性模式（`-p`，非 TTY 自动 `--json`）与 REPL（13 条 `/` 命令、流式中插话、Ctrl-C 停本轮、提问 / 权限在终端应答）都按 §3.1 落地；连接配置、退出码、实测事实与改动同步规则见 `AGENTS.md`「终端客户端」一节。
- **测试**：单测 123 个（`test/unit/cli/`，含内存版 rpc-core）、集成 12 个（`test/integration/cli/`，真 CLI × 隔离真 server × 假模型）：§4.1 的 6~10 全覆盖（全链路含工具调用与落盘、ask-user-question 终端应答、server 中途重启 → 重连 → 同会话接着聊、`--session`/`--resume` 接旧会话、TOKEN_USERS 下别人的会话用不了）；另加 Ctrl-C 中止、stdin 关闭时问题按取消、token 永不出现。REPL 用 `expect` 驱动 pty 做了机械冒烟（全步通过）；C1~C4 后来按用户要求改成自动化代验（§4.1、§7「代验收」）。
- **偏离 / 补充的决定**：① 鉴权失败的判定改成"WS 连不上后再发一次 HTTP GET"（Node 自带 WebSocket 的 401 文案没有状态码，§3.1 原设想按文案判不出来）；② 一次性模式退出前 `agent.stop`（照 §3.1），REPL 的 `/quit`、Ctrl-D 同样；③ 结果行带 `sessionId` / `sessionPath`（脚本接 `--session` 要用，原设计没写）；④ `--max-turns` 定义为"助手发工具调用的轮数"上限，`--quiet` 只输出最终回答，`PI_CHAT_RUN_TIMEOUT` 可调等收尾上限（原设计没写）；⑤ TOKEN_USERS 下 server 对别人的会话是 **Forbidden**（`scanSessions` 仍列得出），CLI 翻成"无权使用会话"退出 2——不是"看不见"。
- **没做**：REPL 富渲染（diff / 图片 / mermaid）、npm 全局发包、装到部署机（§3.4 P2）。§6 的三个开放问题用户已答复两条（远程连接暂不需要、MCP 只读有需求再做），delegate 的 worktree 入参没答复、维持不暴露。

### P1（server 侧）— `coordinator.*` WS RPC（2026-11-30，PR #215 → master `a90bdee1`；CI 六项绿，全量 5963 用例过）

- **交付**：`coordinator.delegate` / `delegate_send` / `delegate_status` / `delegate_list` 有了 handler（`src/shared/handlers/coordinator.ts` → `src/shared/agent/coordinator-rpc.ts` → channel `coordinator`）。这四个名字原本只在 `src/shared/modules/coordinator.ts` 里有声明、没进 `RPCMethods` 也没有 handler（调用必 `Method not found`）；现在声明改了形状：`sessionId` = **发起委派的父会话**（与 agent.\* 一致，多用户部署的归属闸门就是按 `params.sessionId` 查的），子会话叫 `targetSessionId`；`delegate` 多了 `timeoutMs`。channel 现有 9 个方法一个没改。死方法 `agent.replayHoldEvents` 已删（复核过：代码里只剩声明，其余是历史文档和注释）。
- **测试**：单测 9 个（`test/unit/server/coordinator-rpc.test.ts`：转发的方法名 / 参数、`agent` 优先于 `agentName`、剥 `invokeId`、扩展的失败回包翻成抛错）；集成 5 个（`test/integration/server/coordinator-rpc.test.ts`，隔离真 server × 假模型）：无头创建委派 → `coordinator.session_created` 事件到达 → 子会话在 `delegate_list` / `delegate_status` 里 → `delegate_send` 送达 → TOKEN_USERS 下 bob 借 alice 的会话发委派是 403、自己的可以。
- **实测到的行为 / 偏离**：① 扩展的 `session_delegate` 失败时不抛、回 `{sessionId:"error-…", error}`——RPC 把它翻成抛错，不把失败伪装成结果；② 父会话的 agent 没起时 `callChannel` 会把它拉起来（`ensureManagedClient`），委派照常成功，不需要先 `agent.start`；③ 委派子会话的 id 是 `sess_coord_*`；④ `worktree` 没有暴露：工具的 worktree 是在 CLI 进程的 `execute` 里建的，RPC 走 channel handler 不经过那段——§6 开放问题 3 仍待用户；⑤ 其余五个声明（`delegate_stop / remove / clear_stopped / fork / sync`）仍只有声明没 handler，没在本次范围内。
- **顺手**：假模型抽成 `test/helpers/mock-model.ts`，CLI 集成测试和 server 侧集成测试共用一份。

### P1（MCP）— `cli/mcp-server.mjs`（2026-11-30，本 PR）

- **交付**：stdio 上的 MCP 服务端，16 个工具（`cli/lib/mcp-tools.mjs`），每个是 app server WS RPC 的薄封装；`bun run mcp` = `node cli/mcp-server.mjs`。协议用 `@modelcontextprotocol/sdk` 的低层 `Server`（JSON Schema 直接当 inputSchema，不在自己的代码里 import zod）。配置示例、语义、坑见 `AGENTS.md`「MCP 服务端」。
- **工具数 16 的来历**：§3.2 的表写"≤ 16"但展开是 17 个名字（`resume_status` / `resume_continue` 各算一个）；按"一个功能域一个工具"把这两个并成一个 `resume {sessionId, continue?}`，正好 16。
- **测试**：单测 27 个（`test/unit/mcp/`：工具清单 / schema 快照、必填校验、`send` 阻塞 / 排队 / 同会话串行且失败不传染 / 超时不中止、未决请求不自动应答、agent 没在跑时的启动与有界记忆、各工具映射；stdio JSON-RPC 用注入流 + 假连接走真 SDK）；集成 6 个（`test/integration/mcp/mcp-server-live.test.ts`，spawn 真进程 × 隔离真 server × 假模型）：initialize → tools/list 16 个 → session_create → send（工具调用 + 最终回答）→ status / messages；§4.2 的 5~7 都覆盖（外部 Agent 先 `status` 看到未决提问再 `respond_ui`、阻塞中的 `send` 随之收尾；错 token 每个调用 isError 且点名 `PI_CHAT_TOKEN`、`tools/list` 仍可用；TOKEN_USERS 下 bob 借 alice 的会话发任务 → `code:403`、管理员可以）；token 不出现在 stderr 和任何结果里。
- **偏离 / 补充的决定**：① `abort` 用 `agent.abort`（中止本轮、会话保留）而不是表里写的 `agent.stop`（那是杀进程）；② `send` 里权限 / 提问请求不自动应答也不自动取消（新增 `sendAndWait({deferUi:true})`），否则外部 Agent 还没来得及 `status` 请求就已被取消；③ 403 透传：rpc-core 把 server 的错误码丢了，`PiConnection.call` 按归属闸门的固定文案把 `code=403` 补回去；④ 依赖钉在锁文件里本来就有的 `@modelcontextprotocol/sdk@1.29.0`（它原本是别的包的间接依赖）——先试过 `bun add` 最新版 1.32.2，连带把顶层 zod / ajv / iconv-lite 的提升位置全改了，回退成同版本零漂移；即便如此 `bun add` 仍重排了那四个包的提升位置（仓库里没人直接 import 它们，上游 pi 也不用 zod，CI 全量过了）。
- **server 侧配套（实测才发现的缺口）**：`agent.getState().pendingUIRequests` 原本只有上游原生对话框——askUserQuestion / 权限确认走 `__ui` 桥，不在里面，MCP 的 `status` 永远看不到（第一轮集成测试红的根因）。现在 `UpstreamUIRegistry` 留桥来源交互式请求的原文，两处 getState 组装用 `mergePendingUiRequests` 合并（`test/unit/agent/upstream-ui-pending.test.ts`）。前端重连恢复和 CLI 的 `fetchPendingUiRequests` 顺带受益。
- **没做 / 待用户**：MCP resources / prompts、npm 发包、装到部署机（§3.4 P2）；商业 Agent（Claude Code 等）没有实跑（见下面「代验收」）。

### 代验收（2026-11-30，用户："你直接自动化验收就好了呀，为什么还要我嘞"）

- **C1~C4 / M1 / M2 全部改成自动化**（怎么跑见 §4.1、§4.2），证据在 `~/.agents/projects/pi-agent-chat/acceptance/2026-11-30-headless-cli-mcp/`（pty 终端记录、外部 Agent 的 JSON 事件流、回归日志、`REPORT.md`）。本机结果：pty 13/13 步、jq 4/4、外部 Agent 3/3。
- **顺带修掉的（都是代验时才暴露的）**：
  - 权限审批在终端原本是"题号 + 选项字母"的通用提问样式（`1. … / a. 1. Allow once`），命令本身不显示，`y` 不认。现在权限请求（`askUserQuestion` + `permissionMeta.type === "permission_runtime"`）先亮出要放行的命令 / 路径，选项按自带编号列出，`y` = 允许一次、`n` = 拒绝一次、数字 = 第几个选项（`cli/lib/ui-request.mjs` 的 `isPermissionAsk`）。
  - MCP 的 `status` 里未决请求原本只有渲染过的文字，外部 Agent 没法可靠地构造 `respond_ui` 的答案。现在带结构化的 `questions`（题号 / 选项 / 是否多选）和一份可直接用的 `responseExample`。
  - 一次性 `--json` 的结果行加了 `answer`（= 最终回答，和 MCP 的 `send` 同名；`text` 保留）。
- **上游 pi 当 MCP 客户端时实测到的事实**（写测试时踩的）：① 它给 MCP 工具起名会把 server 名里的 `-` 换成 `_`（`mcp__pi_agent_chat__sessions_list`），写成带连字符的就一直 "Tool not found"；② `--no-builtin-tools` 会把 MCP 工具一起关掉；③ print 模式下首个 prompt 不等 MCP server 连上（系统提示里可能还没声明这些工具），连接在 ~150ms 内完成，之后调用正常；④ `pi mcp list --json` 是独立的连接诊断，能看到 `state` / `exposure` / 工具清单；⑤ 它把 MCP server 的日志记在 `<agentDir>/mcp.log`。
- **测试侧的坑**：假模型和测试跑在同一个进程里，用 `spawnSync` 跑被测进程会堵住事件循环、假模型无法应答（表现为 CLI 等到超时、退出码 4）——一律用异步 `spawn`。

### PR #209 / #210 的"人工验收"改成自动化（2026-12-01，用户："接下来呢，还有什么东西没操作的吗"）

按"验收默认自己自动化做掉再报"的规矩，把中断后续跑（A1~A5）和孤儿进程清理（B1~B3）里原本留给人工的项全部写成测试。**两轮都验出了真 bug**，都已修、都有红→绿证据：

- **A4 强杀 app 后不自动续跑**：原来只验过 `kill -9` CLI；整个 app server 被强杀时，CLI 的 stdin 断开，上游的 `shutdown()` 把正在跑的一轮**正常中止**（补 toolResult、落一条 `stopReason:"aborted"` 的助手消息）再退出，`agent_settled` 写不了收尾条目——和用户点停止长得一模一样，重开判成"被你停止"、只留按钮。修法：`agent_start` 多写一条 `run_resume_started`，"有开始、没收尾、末尾是 aborted"一律按 crash。用户点停止 / app 主动 stop 都写收尾条目，仍是 aborted。
- **A2 的「已继续」胶囊从来没显示过**，而且是三处叠在一起：① `MessageCard.tsx` 自己那份"custom 块是否全隐藏"的清单漏了 `run_resume`，整条消息被当全隐藏 `return null`；② 上游不把 `custom_message` 投影给界面（`getFullMessages` 里没有），刷新后就算显示了也会消失；③ 上游把 fork 时代的 `custom_entry` 事件换成了 `entry_appended`，前端只认旧名字——**所有**靠这条路实时出现的东西（续跑胶囊、模型切换胶囊、后台进程卡、步骤快照、learning 的记忆条目）在上游运行时上都要等刷新才看得到。修法：扩展续跑时先写一条普通 `custom/run_resume` 条目（胶囊读它：历史走 `customEntries`、实时走 `entry_appended`）；前端把 `entry_appended` 里的普通 custom 条目归一化回 `custom_entry`；`MessageCard` 补白名单并直接渲染 `RunResumeCard`；`message_start`（role=custom，给模型看的标记）那条路径跳过 `run_resume`，否则一次续跑两条胶囊。
- **B1~B3 全部成立**（实测）：sleep 是 server → `pi` → `sleep` 的后代；app 被 SIGKILL 后 CLI 和 sleep 都在 ~0.5 秒内消失（上游自己收的）；app 主动 `agent.stop` 时已转后台的进程保留。
- **A1 / A3 / A5 行为成立**：用户停止 → `manual_only`；模型 500 → `error` → 续跑正常；中断超过 24 小时 → `window_elapsed`、手动续跑仍可。

**测试**：`test/integration/acceptance/interrupted-runs-live.test.ts`（6 个，隔离真 server + 假模型，走前端同款 RPC；A4 那条去掉修复必红）+ Playwright `e2e/acceptance/run-resume.spec.ts`（project `acceptance`，CI 的 e2e 一起跑：流式中点停止 → 播放键 → 胶囊 + 接着答 → 刷新后胶囊还在且只有一条）。前端单测新增 `agent-event-entry-appended.test.ts`（9）、`MessageCard-run-resume.test.tsx`（2，去掉修复必红）、`chat.test.ts` 加刷新重建一条；扩展单测加开始条目 / 胶囊条目三条。假模型加了 `LONGRUN` / `BACKGROUND` / `MODELFAIL` 三个路由和 `RESUMED_TEXT`。

**测试侧的坑**：① 假模型按"对话里出现过这条 sleep 命令"判断要不要再要一次——续跑标记会成为新的 user 消息，所以要看全部 user 消息而不是最后一条；② `failNextRequests=1` 会被标题生成 / 记忆抽取这类旁路请求吃掉，要让模型失败得按用户消息里的标记路由；③ Playwright spec 不能用 `import.meta.url`（会被当 ESM 加载，`require is not defined`）；④ 刷新后侧栏的会话标题就是首条用户消息，`getByText` 整页会数到两个，数消息要按 `[data-msg-card-id]`；⑤ 这台机器负载 250+ 时 UI 验收会假失败（模型回答 60 秒内没渲染出来），跑之前看 `uptime`。
