# run-resume

新增扩展（2026-11-30），**不是从 fork 迁移来的**。fork 的 `agent.continue()` 是核心私有入口
（agent 循环直接从停止处续跑），上游 `AgentSession` 没有这个入口，所以去 fork 之后它在
`upstream-rpc-client.ts` 里被标成 not implemented。这里用公开扩展 API 把同一件事做出来，
并补上 fork 没有的「进程中途死掉 → 进会话时自动续跑」。

一轮没正常收尾时，会话上下文是完整的（之前跑过的工具结果都在）。三种中断：

| kind      | 怎么来的                              | 进会话时                             |
| --------- | ------------------------------------- | ------------------------------------ |
| `crash`   | CLI / app 进程中途死掉（含 app 被关） | 24 小时内、同一段最多 3 次，自动续跑 |
| `aborted` | 用户点了停止                          | 只留「继续」按钮                     |
| `error`   | 模型请求重试用尽后失败                | 只留「继续」按钮                     |

## 入口

- `index.ts`：默认导出工厂；channel `resume` 的三个方法 `status` / `continue` / `autoResume`。
- `contract.ts`：channel 方法面 + 两种会话内标记的类型（app 侧同名类型在
  `src/shared/agent/run-resume-types.ts`，两边各一份、字段一致——扩展不 import app 源码）。
- `analyze.ts`：分支分析（纯函数）。
- `policy.ts`：自动续跑策略（纯函数）。
- `notice.ts`：续跑时发给模型的说明（纯函数）。

## 设计

**「上一轮是怎么结束的」只看会话文件，不落任何旁路状态。** 每轮 `agent_start` 写一条
`run_resume_started`（`{ at }`）、`agent_settled` 写一条 `run_resume_settled`（`{ outcome, at,
errorDetail? }`），都是不进模型上下文、界面不显示的普通 custom 条目。以最后一个收尾条目为界：
之后没有消息 → 按它的 outcome；之后开了头却没收尾 → crash，按叶子形状细分（带 toolCall 没结果
的助手消息 = 工具执行中被杀；末尾是 toolResult = 模型还没回话；末尾是用户消息 = 还没吐出可落盘
的内容；末尾是续跑标记 = 刚发起就又被杀；**末尾是 `stopReason:"aborted"` 的助手消息也按 crash**，
见下）。没有这些条目的老会话退回按助手消息的 `stopReason` 判定。

**开始条目为什么不能省（2026-12-01 验收实测）**：app 整个被强杀时，CLI 的 stdin 断开，上游的
`shutdown()` 会把正在跑的一轮**正常中止**——补 toolResult、落一条 `stopReason:"aborted"` 的助手
消息——然后 `process.exit`，`agent_settled` 根本来不及写收尾条目。光看会话文件，这和用户点停止
一模一样，原来被判成 "被你停止"、不自动续跑。有了开始条目就能分开：有开始、没收尾、末尾是
aborted ⇒ 进程是被 shutdown 带走的 ⇒ crash。用户点停止（`agent.abort`）和 app 主动
`agent.stop`（SIGTERM 路径）都会写收尾条目，仍然是 aborted。

**续跑 = `pi.sendMessage({ customType: "run_resume", … }, { triggerTurn: true })`。** 标记进模型
上下文，说明上次停在哪、为什么停、哪些工具调用没有结果（"MAY have run partially or may still
be running"，有副作用的先查再重跑），由模型自己决定怎么接着做。上游在下一次请求时会给悬空的
工具调用补一条 `role=tool "No result provided"`（只在请求里、不落盘），所以会话不会坏。

**界面上的「已继续」胶囊读的是另一条条目。** 上游不把 `custom_message` 投影给界面
（`getFullMessages` 的 `messages` / `customEntries` 里都没有它，`entry_appended` 也不带它），所以
`resume()` 在发标记之前先 `pi.appendEntry("run_resume", details)` 写一条**普通** custom 条目
（`RESUME_NOTICE_ENTRY_TYPE`，data = 标记的 `details`，`trigger` 区分手动 / 自动）：历史加载走
`customEntries`、实时走 `entry_appended`，app 侧的处理见 AGENTS.md「中断后续跑」。两条条目
customType 同名，靠 `entry.type`（`custom` / `custom_message`）区分。

**只能由 app 触发，扩展自己不在 `session_start` 里拉起。** 实测在 `session_start` 里
`triggerTurn`，那一轮在 `switch_session` 应答的同一毫秒就开始（+1520 / +1520 ms），app 还没
恢复权限档位、也赶不上之后的 `set_model`（+1568 ms）。前端在会话就绪、
`restoreRememberedPermissionProfile` 之后再调 `agent.autoResume`，每次进会话至多一次。

**自动续跑策略**在全局 settings.json 的 `runResume` 键（缺省 `{ auto: true, windowHours: 24,
maxAutoResume: 3 }`）：只有 crash 才自动；`autoResumes` 按同一轮里连续的自动标记数计，
新的用户消息会把它清零。

**忙碌保护**：进程内 `running` 标记（`agent_start` 置位、`agent_settled` 清除，`continue`
发起后先置位）。在跑时 `status` 报 busy、`continue` / `autoResume` 一律拒绝，不排队。

## 事件为什么走上游原生 `pi.on`

兼容层的 `api.on` 只认 fork 时代的事件名，`agent_settled` / `agent_before_settle` 这两个上游
事件会被它当未知事件**静默丢弃**（单测实测：收尾条目永远写不下去）。所以本扩展的事件全部用
`pi.on` 注册，兼容层只用来 `registerChannel`。handler 拿到的是上游原形的 ctx。

## 与 fork `agent.continue()` 的行为差异

- fork 是核心续跑，不往会话里加东西；这里每轮开始 / 收尾各多一条簿记条目（`run_resume_started`
  / `run_resume_settled`），续跑时写一条进模型上下文的 `run_resume` 自定义消息（模型需要知道上次
  为什么停）和一条同名的普通 custom 条目（界面胶囊读它）。
- fork 的 continue 忙碌时的行为未核对；这里明确拒绝（`started:false, reason:"busy"`）。
- fork 没有 crash 自动续跑、没有时间窗 / 次数上限。

## 测试

- `test/unit/extensions/run-resume/analyze.test.ts`：分支分析的规则与边界（含有开始条目时的
  crash / aborted 区分）。
- `test/unit/extensions/run-resume/policy.test.ts`：配置合并 + 决策。
- `test/unit/extensions/run-resume/extension.test.ts`：事件接线 + 三个 channel 方法（内存桥），
  含"开始 / 收尾 / 胶囊条目都写了、胶囊条目排在标记之前"。
- `test/integration/extensions/run-resume/run-resume-live.test.ts`：真实上游 CLI + 本地假模型
  （离线、不消耗 token）：kill -9 重开自动续跑 / 主动停止后 continue / 模型 500 后 continue /
  正常会话不触发 / 扩展未加载明确拒绝。
- `test/integration/acceptance/interrupted-runs-live.test.ts`：隔离真 server + 假模型，走前端同款
  RPC 的验收（停止 → continue、模型失败 → continue、**强杀整个 app server** → 重开判 crash
  自动续跑、超时间窗只留按钮、app 主动 stop 不杀后台进程）；界面部分在
  `e2e/acceptance/run-resume.spec.ts`（Playwright project `acceptance`）。

## 已知限制

- CLI 被 `kill -9` 后它起的工具子进程会变成孤儿继续跑（live 测试里用 8 秒的命令让它自然
  退出）。app 侧现在会在 CLI 异常退出后按存活期间拍到的进程树记录把它们清掉
  （`src/shared/agent/upstream-backend/cli-session.ts`，AGENTS.md「CLI 异常死亡后的孤儿清理」）；
  续跑说明里仍然提醒模型"旧进程可能还在跑"，不依赖这次清理一定成功。
- 远程 SSH（remote-agent-child）：扩展随 runtime bundle 一起加载、桥经 TCP 接入，没在真机验证。
- 扩展启用之前的老会话没有开始 / 收尾条目，只能按助手消息的 `stopReason` 判定；极端情况下（上游
  没落盘 aborted 消息的旧会话）一次主动停止可能被当成 crash，但 24 小时时间窗会挡住自动续跑。
  2026-12-01 之前写的会话没有开始条目：app 暴死留下的中断仍会被判成 aborted（只留按钮，不会误
  自动续跑）。
