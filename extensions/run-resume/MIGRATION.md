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

**「上一轮是怎么结束的」只看会话文件，不落任何旁路状态。** 每轮 `agent_settled` 写一条
`run_resume_settled` 自定义条目（`{ outcome, at, errorDetail? }`，不进模型上下文、界面不显示）。
以最后一个这种条目为界：之后没有消息 → 按它的 outcome；之后开了头却没收尾 → crash，按叶子
形状细分（带 toolCall 没结果的助手消息 = 工具执行中被杀；末尾是 toolResult = 模型还没回话；
末尾是用户消息 = 还没吐出可落盘的内容；末尾是续跑标记 = 刚发起就又被杀）。没有这种条目的
老会话退回按助手消息的 `stopReason` 判定。

**续跑 = `pi.sendMessage({ customType: "run_resume", … }, { triggerTurn: true })`。** 标记进模型
上下文，说明上次停在哪、为什么停、哪些工具调用没有结果（"MAY have run partially or may still
be running"，有副作用的先查再重跑），由模型自己决定怎么接着做；界面把这条消息渲染成「已继续」
胶囊（`details.trigger` 区分手动 / 自动）。上游在下一次请求时会给悬空的工具调用补一条
`role=tool "No result provided"`（只在请求里、不落盘），所以会话不会坏。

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

- fork 是核心续跑，不往会话里加东西；这里会写一条进模型上下文的 `run_resume` 自定义消息
  （模型需要知道上次为什么停），每轮收尾多一条 `run_resume_settled` 条目。
- fork 的 continue 忙碌时的行为未核对；这里明确拒绝（`started:false, reason:"busy"`）。
- fork 没有 crash 自动续跑、没有时间窗 / 次数上限。

## 测试

- `test/unit/extensions/run-resume/analyze.test.ts`：分支分析的四条规则与边界。
- `test/unit/extensions/run-resume/policy.test.ts`：配置合并 + 决策。
- `test/unit/extensions/run-resume/extension.test.ts`：事件接线 + 三个 channel 方法（内存桥）。
- `test/integration/extensions/run-resume/run-resume-live.test.ts`：真实上游 CLI + 本地假模型
  （离线、不消耗 token）：kill -9 重开自动续跑 / 主动停止后 continue / 模型 500 后 continue /
  正常会话不触发 / 扩展未加载明确拒绝。

## 已知限制

- CLI 被 `kill -9` 后它起的工具子进程会变成孤儿继续跑（live 测试里用 8 秒的命令让它自然
  退出）。app 侧现在会在 CLI 异常退出后按存活期间拍到的进程树记录把它们清掉
  （`src/shared/agent/upstream-backend/cli-session.ts`，AGENTS.md「CLI 异常死亡后的孤儿清理」）；
  续跑说明里仍然提醒模型"旧进程可能还在跑"，不依赖这次清理一定成功。
- 远程 SSH（remote-agent-child）：扩展随 runtime bundle 一起加载、桥经 TCP 接入，没在真机验证。
- 扩展启用之前的老会话没有收尾条目，只能按助手消息的 `stopReason` 判定；极端情况下（上游
  没落盘 aborted 消息的旧会话）一次主动停止可能被当成 crash，但 24 小时时间窗会挡住自动续跑。
