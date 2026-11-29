# 上游原装 pi + 扩展包：Step 0–1 验收包

> 分支 `rebuild/upstream-pi`（worktree `~/.pi/worktrees/pi-agent-chat-rebuild_upstream-pi`），自 `master` 的 `e51df8db` 起 5 个提交，未 push、未合并。
> 本文是该 change set 的 validation packet：自动测试、人工验收、证据、边界用例、未测风险。
> 耗时数字旁的"负载 N"是 `uptime` 的 1 分钟均值（12 核机器，当天长期 250–800），不能当基线。

## 现状（2026-11-29 晚核对；下面各节的"明确没做 / 下一步"是当时的记录，以本节为准）

标准：最终产物里 fork 不存在。按层核对：

| 层                   | 状态                                                                | 证据                                                                                                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 依赖                 | **干净**                                                            | `package.json` / `bun.lock` / `packaging/web-deps.package.json` 没有 `@dyyz1993/pi-*`；`node_modules` 里同 scope 只剩 `@dyyz1993/rpc-core`（自己的 RPC 库，不是 pi fork）；上游 `@earendil-works/pi-*` 锁 1.7.0                                                |
| 源码引用             | **干净**                                                            | `src/` `extensions/` `scripts/` 没有 import fork 包；唯一出现是 `extensions/_compat/index.ts` 的一行注释和 fork 时代的契约夹具数据                                                                                                                             |
| 护栏                 | 有                                                                  | ESLint `no-restricted-imports` + `test/unit/utils/no-fork-dependency.test.ts`                                                                                                                                                                                  |
| 启动路径             | **干净**                                                            | `PI_BACKEND` 只有 `upstream` \| `ion`；历史值 `pi` 启动即抛错                                                                                                                                                                                                  |
| fork 的私有 API      | 以兼容层形式保留                                                    | `extensions/_compat/`（41 个文件提到 fork）给 23 个扩展提供等价物；是自己的代码，不是依赖，但属于 fork 遗产                                                                                                                                                    |
| fork 独有命令        | 9 条仍不可用                                                        | `continue` / `setCwd` / `switchAgent` / `deleteEntries` / `summarizeEntries` / `promoteQueuedFollowUp` / `clearQueue(item)` / `toggleMcpServer` / `restartMcpServer`，外加 `sendRemoteToolResult`；调用即抛 `not implemented`，原因见 `upstream-rpc-client.ts` |
| 压缩 / 分叉 / 树导航 | 已迁                                                                | 上游自带 `session_before_compact` 等事件，`_multi-compaction` 已对账；`fork` / `compact` / `navigateTree` / `getTree` 已实现（端到端未单独验过）                                                                                                               |
| 扩展                 | 已迁                                                                | 仓库根 `extensions/`：20 个产品扩展 + `_multi-compaction` + `permissions`，fd 3 桥                                                                                                                                                                             |
| 远程 SSH             | `remote-agent-child` 真实主机验收过；`ssh-command` 只有模拟传输验证 | 见 AGENTS.md                                                                                                                                                                                                                                                   |
| 档位 / 权限          | 已迁到 app 层 / 扩展                                                | Step 2.1 / 2.2                                                                                                                                                                                                                                                 |
| 桌面包               | 1.1.2 已签名公证                                                    | `~/Downloads/pi-agent-chat-desktop-1.1.2/`                                                                                                                                                                                                                     |

还没做（按"最终产物里 fork 不存在"的标准都算缺口）：

1. **线上四端还在跑重构前的构建**：web 版没有按上游重发过（没有打 tag）。
2. **旧会话没在真实数据上迁移**：`scripts/migrate-sessions.mjs` 只在样本上跑过；用户真实的 `~/.pi/agent/sessions` 没做 dry-run 体检，更没迁移（要用户点头）。
3. **用户验收**：验收 worktree（3101 / 5174）开着，但还没有用户按用例走一遍的记录。
4. **性能对照**：没有新旧对照数字（进会话、首字、长会话内存 p50/p95）。
5. **长会话分页**：`getFullMessages` 基于 `get_entries` 的映射只在集成测试里覆盖过。
6. fork 的 model-proxy 反代认证在上游没有等价物（远端 agent dir 要自配 auth / models）。
7. npm 上已发布的 fork 包（`@dyyz1993/pi-coding-agent@0.78.x`）还在，是否标记 deprecated 待定。

## 目标与范围

把底层运行时从 pi 的 fork 换成**上游原装 `@earendil-works/pi-coding-agent`**，fork 的功能改成一个独立的扩展包，核心零补丁。本验收包只覆盖：

- **Step 0**：改代码之前，先把 app 依赖的契约和现有测试固化成可对账的基线。
- **Step 1**：app 能在 `PI_BACKEND=upstream`（上游原装、零产品插件）上跑通裸聊天。

不在范围内：产品插件迁移、旧会话迁移、远程 SSH / 沙箱下的上游后端、发布链路。

## 已定决策（2026-11-28，用户拍板）

| 决策       | 结论                                                         |
| ---------- | ------------------------------------------------------------ |
| 路线       | 上游原装 + 扩展包，fork 核心补丁清零                         |
| 分支导航   | 改用上游的 fork 模型（"回到某节点"= 从那里分叉新会话）       |
| ion        | 保留现有适配，不新增投入                                     |
| 运行时形态 | 本轮保留"子进程 + RPC"边界；进程内 SDK / Pi Durable 留作后续 |

## Step 0：改代码之前的基线

### 契约对账

工具 `scripts/pi-contract/`：本地假模型服务（OpenAI 兼容，按对话内容路由）+ 同一份脚本场景分别对两个 CLI 以 `--mode rpc` 回放 + 形状 diff。夹具在 `test/fixtures/pi-contract/`（只含形状，不含内容和路径），守卫测试 `test/regression/agent/pi-contract-baseline.test.ts`（已验证：篡改夹具会变红）。

| 指标                               | 实测结果                                                                                                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 两边都支持的命令                   | 22 条，其中 7 条返回形状变了                                                                                                                                                      |
| 只有 fork 有                       | 9 条：`get_active_tools`、`get_context_usage`、`get_full_messages`、`get_queue`、`get_system_prompt`、`get_tier_models`、`get_tools`、`get_tree_with_leaf`、`set_permission_mode` |
| 只有上游有                         | 2 条：`get_available_thinking_levels`、`get_entries`                                                                                                                              |
| 事件类型                           | fork 13 种、上游 14 种；fork 独有 `ready`、`custom_entry`；上游独有 `agent_settled`、`bash_execution_update`、`tool_execution_update`                                             |
| channel（fork 加载全部 23 个插件） | 30 个只读探测，23 个有回复；上游 0 个                                                                                                                                             |
| 未知命令                           | fork 回错误但不回显请求 id；上游带 id 回错误                                                                                                                                      |

### 旧会话兼容性（上游 1.6.1 读 fork 写的会话，15 个真实样本）

| 情况                             | 数量                              | 上游的表现                   |
| -------------------------------- | --------------------------------- | ---------------------------- |
| v3 主体                          | —                                 | 完整解析，条目零丢失，不改写 |
| 首行不是会话头                   | 613 个（4.5%）                    | 拒绝加载                     |
| 末尾是 `leaf_pointer`            | 121 个（0.9%）                    | 能加载，但上下文为空         |
| 末尾是 `delegate_info`           | 9 个                              | 同上                         |
| `system_event` / `deletion` 条目 | 少量                              | 被丢弃出上下文               |
| v1 格式                          | 1201 个（全是无消息的元数据文件） | 打开即迁移改写               |

结论：切换前必须备份 `~/.pi/agent/sessions`，并跑一次性迁移（工具见下节"旧会话迁移"，已实现）。

### 旧会话迁移

工具：`scripts/migrate-sessions.mjs`（纯 Node、无依赖、逐文件流式，支持 100MB+ 会话）。

```bash
# 1. 体检（默认 dry-run，只读，不创建任何文件）
node scripts/migrate-sessions.mjs --sessions ~/.pi/agent/sessions \
  --json /tmp/zc-migrate-dryrun.json

# 2. 真正迁移（必须显式 --write；写前自动完整备份到
#    <sessions 目录>.pre-upstream-backup-<时间戳>/，校验字节数 + sha256 后才动原文件）
node scripts/migrate-sessions.mjs --sessions ~/.pi/agent/sessions --write
```

- **会修（最小改动，消息条目逐字节不变；原子写 = 临时文件 → 校验 → rename）**：
  首个可解析行不是会话头（613 个）→ 把头挪到第一行；完全没有头（34 个）→ 合成最小 v3 头
  （cwd 尽量从同桶兄弟文件推定）；末尾的 fork `leaf_pointer`（121 个）→ 移除并把叶子目标
  记进侧车文件 `<sessionId>.migration.json`，供 app 以后"回到原位置/从这里 fork"；
  末尾的 `delegate_info`（9 个）→ 原文移进同一个侧车文件。
- **不修，只报告**：v1 格式（1201 个，上游打开时自己迁移改写）、重复非头条目 id（上游
  get_tree 会重复挂子树，需人工判断）、cwd 已不存在（可 mkdir 恢复或用"继续/fork"打开）、
  解析不了的行（上游会跳过）、中间的 `delegate_info` / `leaf_pointer`、`system_event` /
  `deletion` 等上游会忽略的类型（语义有损但不影响打开）。
- 幂等：迁移过的文件再跑报告 clean、零改动；单文件失败不影响其它文件（失败清单单列）。
- 真实库 dry-run 汇总（2026-11-28，13.8k 个文件 / 856MB）：可迁移 749 个；其余问题全部
  report-only。数量会随新会话产生漂移，以实际 dry-run 输出为准。
- 测试：`test/unit/scripts/migrate-sessions.test.ts`（23 用例，含 SIGKILL 崩溃安全）、
  `test/integration/scripts/migrate-sessions-upstream-cli.test.ts`（真实上游 CLI：迁移前
  拒绝加载/上下文为空 → 迁移后正常打开、消息条数正确）。

### 现有测试基线

`master` 同一提交：408 个文件、3764 个用例，3760 通过、3 跳过；唯一的失败是负载 800 下的纯计时断言（`getFullMessages-cache.test.ts` 热缓存 <5ms），单跑 20 次全过。**没有真实的代码失败。**

## Step 1：`PI_BACKEND=upstream`

### 改了什么

- `package.json`：`@earendil-works/pi-coding-agent` 精确版本 `1.6.1`。
- `src/shared/agent/upstream-backend/`：挂在 `RpcClientAPI` 接缝后面的适配器，和 ion 后端同构——传输 + 声明式映射 + 能力开关，不做业务 shim。`UpstreamRpcClient implements RpcClientAPI`，由编译器把关。
- `process-manager.ts` 的 `createRpcClient`：加 upstream 分支；`pi` 和 `ion` 路径零变化。
- 默认后端仍是 `pi`。
- `scripts/worktree-common.sh`：`worktree-dev.sh` 每次都从主仓重新生成 worktree 的 `.env`，原先会把本地加的 `PI_BACKEND` / `PI_WARM_POOL` 冲掉；现在这两类开关会从现有 `.env` 原样带回。其它键的行为不变。

### 明确没做（调用即抛 `upstream backend: <method> not implemented`）

fork 独有的 9 条命令里，Step 1 只映射了有上游等价物的：`get_full_messages` 系列（基于 `get_entries` + `get_tree`）、`get_tree_with_leaf`、`get_context_usage`。其余（档位、权限模式、树导航/回滚、快照 diff、扩展/技能/Agent 面板、queue、MCP、远程工具、全部 channel）留给扩展包的桥接层；插件面板由壳模式自动隐藏。

### 自动测试

| 项                                                     | 结果                                                                                                                                                                                                                                                         | 证据                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| 全量 unit + integration + regression + smoke           | 412 文件：411 通过、1 跳过；3826 用例：3823 通过、3 跳过；**0 失败**                                                                                                                                                                                         | `logs/step1-vitest.log`、`logs/step1-vitest.json`（负载 274–303，271s） |
| `test/unit/utils/upstream-backend.test.ts`             | 24 通过。输入是两个运行时的真实帧（`test/fixtures/pi-contract/raw/`）                                                                                                                                                                                        | 同上                                                                    |
| `test/unit/utils/upstream-backend-config.test.ts`      | 4 通过（缺省 `pi`、`PI_BACKEND=upstream`、路径解析、缺路径报错）                                                                                                                                                                                             | 同上                                                                    |
| `test/integration/agent/upstream-backend-live.test.ts` | 11 通过。真实上游 CLI + 假模型 + 隔离 agent dir：start、prompt、steer、followUp、abort、getState、getTree、getFullMessages、rawSend、测试辅助、显式未实现                                                                                                    | 同上                                                                    |
| 守卫测试 `pi-contract-baseline.test.ts`                | 7 通过；篡改夹具后 2 个失败，恢复后全绿                                                                                                                                                                                                                      | 同上                                                                    |
| 类型检查                                               | `bunx tsc --noEmit -p tsconfig.json` 0 error                                                                                                                                                                                                                 | 终端输出                                                                |
| lint                                                   | eslint 0 error 0 warning                                                                                                                                                                                                                                     | 终端输出                                                                |
| 端到端（WS 层，零 token）                              | `node scripts/pi-contract/e2e-app-upstream.mjs`：16 项通过、0 失败。隔离的 app server（`PI_BACKEND=upstream`）+ 假模型：`session.create` → `agent.start` → 能力表全关 → `agent.send` → 流式事件 → `agent.getFullMessages` → `agent.stop` → 会话 JSONL 有消息 | 终端输出，主会话独立复跑                                                |

子任务自报通过的结果，主会话都整文件重跑过；审查中发现并修正的问题见提交 `ddbc9d17` 的说明（强转藏住的 9 个漏实现方法、10 处类型不匹配、解释器选错、lockfile 镜像污染）。

## Step 2 进展（2026-11-28）

在 Step 1 的 `PI_BACKEND=upstream` 可选后端之上，把**默认后端切到上游并彻底移除 fork 依赖**：

| 提交       | 内容                                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `03a840ff` | 协议模块与运行时接口：app 只经 `src/shared/agent/protocol/**` 引用上游类型，`RpcClientAPI` 成为编译器把关的接缝               |
| `cfcef364` | 默认后端切上游，删除 fork 启动/spawn 路径；`PI_BACKEND` 联合收敛为 `"upstream" \| "ion"`，非法值（含历史值 `"pi"`）启动即抛错 |
| `2e70cdc4` | 从 `package.json` 卸载 fork 三个包（`@dyyz1993/pi-*`），`.yalc` 删除，上游 `@earendil-works/pi-*` 锁精确版本 1.6.1            |
| `cd3fd7d3` | 护栏：ESLint `no-restricted-imports`（禁 fork 包 + 上游 `dist/` 深层路径）+ `test/unit/utils/no-fork-dependency.test.ts`      |

全量测试（unit + integration + regression + smoke）：**412 文件 / 3818 用例，3815 通过 + 3 跳过，0 失败**。

CI / 脚本 / 文档面同步收敛（本次 change set）：删除 `scripts/ci-hydrate-yalc.mjs` 及全部调用，CI 回归 `bun install --frozen-lockfile`；`release.yml` 的 web-deps 与远程 child 二进制改用上游包；`install-web.sh` / `install.sh` / `start.sh` / `remote-bootstrap.sh` / `worktree-*.sh` 的 fork 假设清理（`PI_CLI_PATH` 变为可选覆盖，worktree 脚本删除 paired fork 选项并把旧 `.env` 里的 `PI_BACKEND=pi`、指向 fork 的 `PI_CLI_PATH` 丢弃留痕）；AGENTS.md 与 workflow/agent/rules 文档改为当前事实。

### 明确没做（当前事实）

- **远程 SSH runtime**：fork 传输已随 fork 卸载删除，上游后端没有远程传输——SSH 项目现在**显式报错**；`scripts/remote-bootstrap.sh` 已改成装上游包但整条链路未验证。
- **档位模型 / 权限模式 / 全部插件**：fork 独有的 tier、`set_permission_mode`、树导航/回滚、快照 diff、extension/skill/Agent 面板、queue、MCP、全部 channel 仍未迁移，调用即抛 `upstream backend: <method> not implemented`；插件面板由壳模式自动隐藏。
- **扩展包**：仓库根 `extensions/` 目录尚未建立（下一步迁移）；上游 `extension_ui_request` 子协议未映射。

## Step 2.1 进展：档位模型搬到 app 层（2026-11-28，分支 `rebuild/tier`）

fork 独有 9 条命令里最先补齐的一块：Fast / Pro / Max 档位映射的存储与解析从 fork 运行时搬到 app 自己这一层，上游后端下档位按钮恢复可用。运行时、插件、前端交互均未改。

- 存储：`<PI_APP_CONFIG_DIR>/config.json` 新增 `tierModels`（全局默认）和 `sessionTierConfigs[sessionId]`（会话覆盖 `{ models, selectedTier? }`，只在用户真正改过档位的会话上出现），经 `project-config.ts` 串行队列读写；新模块 `src/shared/agent/tier-model-store.ts` 负责业务语义（会话覆盖 → 全局默认 → 空的生效链、全局默认为空时首次会话保存播种一次且已存在时绝不覆盖、fork 时代的 `<agentDir>/settings.json` 与会话 JSONL `session_tier_config` 条目一次性导入且导入后不回写运行时）。
- RPC：`agent.getTierModels` / `agent.setTierModels` / `agent.switchTier` 的语义不变但 upstream 下走 app 存储；新增 `agent.getGlobalTierModels` / `agent.setGlobalTierModels` 给全局设置面板专用（ion 后端仍路由到运行时命令，行为不变）。后端分流收在 `process-manager.useAppTierStore()` 一处谓词。
- 映射缺档位时 `switchTier` 仍返回 `Tier "x" is not configured` 明确错误，前端"打开配置弹层"的处理不变。
- 测试：契约测试 `test/unit/utils/tier-model-store.test.ts`（导入/播种/不覆盖/刷新存活/fork 复制/无 project 级 API），`process-manager-tier-switch.test.ts` 按 app 存储语义重写（错误信息断言不放宽），新增真实上游 CLI 集成测试 `test/integration/agent/tier-app-store-live.test.ts`（app 设映射 → switchTier → `getState()` 断言 CLI 当前模型确实变了）。关键断言用坏样本验证过会红（把"全局默认已存在时绝不覆盖"改坏 → 5 个用例红，恢复后全绿）。

## 人工验收用例

状态全部为 **pending**，需要你本人执行。

### Setup

全程用隔离的配置目录和 agent 目录：脚本会把凭据、模型配置和 skills / agents 软链进来，但**不会拷贝旧会话**，所以不会碰 `~/.pi/chat/config.json` 和 `~/.pi/agent/sessions`。

```bash
W=~/.pi/worktrees/pi-agent-chat-rebuild_upstream-pi

# 1. 生成 .env 和端口登记（不启动）
"$W/scripts/worktree-dev.sh" "$W" --no-start

# 2. 在 worktree 的 .env（已 gitignore）末尾加两行
printf '\nPI_BACKEND=upstream\nPI_WARM_POOL=off\n' >> "$W/.env"

# 3. 启动（API 3101，页面 5174）；重启会重写 .env，但这两行会被保留
"$W/scripts/worktree-dev.sh" "$W"
```

打开 <http://localhost:5174/>。这套栈由 launchd 托管，停止用启动时打印的那条命令：

```bash
xargs -n1 launchctl remove < "$W/.worktree-dev.labels"
```

这份 Setup 已由主会话在 2026-11-28 实际走通：`worktree-dev.sh` 健康检查通过，经 WS 调 `session.create` → `agent.start` → `agent.getChannelCapabilities`，返回 `backend=upstream`、可用 channel 数 0，`logs/dev.log` 出现 `[createRpcClient] upstream mode`，CLI 1.1s 就绪，无 ERROR。

### 用例

| #   | 步骤                                                     | 预期                                                                                                 | 证据                  | 状态    |
| --- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------- | ------- |
| A1  | 新建会话，发一条普通消息                                 | 回复逐段流式出现，没有整段一次性蹦出，也没有空白                                                     | 截图 + `logs/dev.log` | pending |
| A2  | 让模型调用一次工具（例如"列出当前目录"）                 | 工具卡出现，结束后输出可见                                                                           | 截图                  | pending |
| A3  | 回复进行中点停止                                         | 立即停下，状态回到空闲，没有卡在"生成中"                                                             | 截图                  | pending |
| A4  | 对话几轮后刷新页面                                       | 历史完整恢复，顺序正确，不丢首条                                                                     | 截图                  | pending |
| A5  | 看右侧面板                                               | Goal / Learning / Rules / 变更审查 / 快照 / Hooks / Loops / LSP / MCP 等插件面板被隐藏；Git 面板仍在 | 截图                  | pending |
| A6  | 切换模型再发一条                                         | 生效，回复正常                                                                                       | 截图                  | pending |
| A7  | 侧栏切换到另一个会话再切回                               | 历史正确，不串会话                                                                                   | 截图                  | pending |
| A8  | 手机视口（390×844）重复 A1                               | 右侧图标栏在，发送可点                                                                               | 截图                  | pending |
| N1  | 把 `.env` 里的 `PI_BACKEND=upstream` 删掉重启            | 回到 fork 后端，插件面板全部回来，行为和现在线上一致                                                 | 截图                  | pending |
| N2  | 把 `UPSTREAM_PI_CLI_PATH` 指到一个不存在的路径再新建会话 | `agent.start` 报"upstream pi CLI not found"，页面不白屏                                              | 截图 + 日志           | pending |

验收完执行上面的 launchctl 停止命令，并把 `.env` 里的 `PI_BACKEND=upstream` 删掉，这套栈就回到 fork 后端。

## 边界与反向用例（已自动覆盖）

- 未知命令：上游带 id 回 `Unknown command`；`rawSend` 返回 `success:false` 而不是抛错。
- 上游新增事件（`agent_settled`、`tool_execution_update`、`bash_execution_update`）：透传，前端忽略。
- 上游的 `role:"system"` 消息事件：显式丢弃并记账，不会渲染成消息。
- `message_update` 只发增量：适配器累积成 fork 的形状；`toolcall_delta` 中途不是合法 JSON 时保留上一次可解析的参数。
- 缺字段的帧、空树、嵌套树转平铺：单测有用例。
- 上游包未安装：live 集成测试整文件跳过，不影响其它套件（CI 规则）。

## 未测风险

1. **预热进程池**：所有验证都关着 `PI_WARM_POOL`。预热路径给上游 CLI 传 `--no-session`、再 `switch_session` 挂载真实会话，这条链路没有测过。
2. **真实模型**：全部验证用假模型。真实 provider 下的流式分片、thinking 块、图片输入没有测。
3. **浏览器层**：没有跑 Playwright。渲染端对上游事件的容忍度只靠 WS 层推断。
4. **旧会话**：用上游后端打开 fork 写的旧会话没有测，已知有 4 类坑（见上）。验收步骤特意避开。
5. **`extension_ui_request`**（上游的扩展 UI 子协议）：没有映射，`respondUI` 只打日志。零插件时不会触发；接扩展包时必须补。（2026-11-28 更新处置：交互类 `askUserQuestion`/`confirm`/`select`/`input`/`editor` 前端弹卡片；`notify` 由服务端转 `agent.notify` 广播进 app 通知 store，前端 `extensionNotifyGate` 做同内容 2s 去重 + 每会话每秒限频；`setStatus`/`setWidget`/`setTitle`/`set_editor_text` 是终端专用，app 无展示位，服务端显式忽略并打 debug。）
6. **打包发布**：上游 CLI 路径默认相对 app 根的 `node_modules`，桌面端和 Docker 镜像里的布局没有验证。
7. **历史分页映射**：client 侧 `getFullMessages` 三件套是基于 `get_entries` 的最小映射，app 在 pi 路径下不调用它们（走直读 JSONL）；只有集成测试覆盖，没有在长会话上验证过分页语义。
8. **性能**：没有做新旧对照。当天负载太高，耗时数字不可用。

## 下一步（未开始）

1. 扩展包的桥接层：app 与 CLI 子进程之间多开一根 stdio 管道，扩展侧 `registerChannel`、app 侧 `channel.call`，名字和方法与现在一致，app 的 handler 不用改。
2. 会话迁移工具：修首行、处理末尾 `leaf_pointer` / `delegate_info`、转换 `system_event` / `deletion`，带 dry-run 和备份。
3. 插件分批迁移：基础小件 → 文件安全 → 编排 → 规则/定时/远程 → goal / learning / LSP。
4. 在负载正常时补性能对照（进会话、首字、长会话内存，p50/p95）。

## Step 2.2 进展：权限运行时迁为扩展（2026-11-28，分支 `rebuild/perm`）

fork 独有命令里安全相关的一块恢复：`set_permission_mode` / `get_state.permissionMode`
与工具调用审批在 upstream 后端回到可用。运行时、前端组件均未改。

- 纯逻辑搬运：fork `src/core/permissions`（runtime/profiles/providers/store/
  patterns）+ `ask-permission.ts` + `path-permission-store.ts` →
  `extensions/_compat/permissions/`（逐文件头标注来源；`encodeProjectPath`
  用兼容层实现、UI 请求走兼容层 UI hub、store 宿主由
  `project-settings-host.ts` 直读写 `<PROJECT_SHARED_DIR>/settings.json` 的
  `permissions.rules`——上游 SettingsManager 没有开放任意字段写入，fork 老数据
  直接可用）。
- 扩展：`extensions/permissions/`（`tool_call` 拦截 + 两阶段引擎 + 路径边界 +
  保留 channel `__app` 的 `get/set_permission_mode`；fail-safe：引擎抛错一律
  block）与 `extensions/auto-approver/`（提供方注册入口，改到跨扩展 globalThis
  注册表）。档位照 fork：进程内存、默认 `normal`。
- app 侧：`__app` 加入保留 channel 集合（不进能力表）；
  `UpstreamRpcClient.setPermissionMode` 走桥、`getState()` 合并桥查询到的
  `permissionMode`（缓存 + set 后刷新）；权限扩展未加载时两者保持显式
  not implemented。RPC handler / 前端 store / 审批卡片零改动（契约不变）。
- 依赖其它扩展的提供方：`pi-hooks` 未迁移（另一任务），链中该环节在注册表
  为空时自动跳过，注册接口已写进 `_compat/README.md` 的交接说明；
  `file-time-guard` 与 fork 一致不在提供方链（扩展自己拦截）。
- 与 fork 的行为差异（安全组件，逐条记录在 `_compat/README.md` 差异表）：
  auto-approver 改注册表驱动（fork 的 builtin 恒装配使"禁用扩展"实际无效，
  本实现禁用即从链里消失）；Agent 声明（tools/paths）上游后端尚无 Agent
  能力、不填充（未声明不拦截，fork 语义一致）；档位切换不写
  `approval_mode_changed` 审计条目（上游 appendEntry 会冒 custom_entry 到
  前端）。
- 测试：fork 单元用例移植（`test/unit/extensions/permissions/`，15 文件）+
  真实 CLI 集成（`upstream-permissions-live.test.ts`，9 用例：审批/拒绝/记住/
  yolo/readonly/setPermissionMode/输入改写探针/fail-safe 探针/能力表/进程
  清理）。坏样本验证：把 deny→block 映射改坏 → deny 与 readonly 用例变红，
  改回全绿。

## 复跑命令

```bash
cd ~/.pi/worktrees/pi-agent-chat-rebuild_upstream-pi

# 契约捕获（对两个运行时各跑一遍，再 diff）
node scripts/pi-contract/capture-rpc.mjs --cli node_modules/@dyyz1993/pi-coding-agent/dist/cli.js \
  --label fork-bare --out logs/pi-contract --probe-channels
node scripts/pi-contract/capture-rpc.mjs --cli node_modules/@earendil-works/pi-coding-agent/dist/cli.js \
  --label upstream-161 --out logs/pi-contract --probe-channels
node scripts/pi-contract/diff-captures.mjs --a logs/pi-contract/fork-bare.summary.json \
  --b logs/pi-contract/upstream-161.summary.json --labels fork,upstream

# 上游后端相关测试
bunx vitest run test/unit/utils/upstream-backend.test.ts test/unit/utils/upstream-backend-config.test.ts \
  test/integration/agent/upstream-backend-live.test.ts test/regression/agent/pi-contract-baseline.test.ts --maxWorkers=2

# 端到端
node scripts/pi-contract/e2e-app-upstream.mjs
```
