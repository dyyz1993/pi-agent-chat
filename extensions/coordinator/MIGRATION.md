# coordinator 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/coordinator/{index.ts,handler.ts,server-proxy.ts,types.ts,worktree-isolation.ts}`
- `types.ts` / `handler.ts` / `server-proxy.ts` / `worktree-isolation.ts` 除 import
  行外逐字节一致；`index.ts` 只改 import 块、工厂入口三行与 `pi.` → `api.`
  调用点（20 处，机械替换，已逐行 diff 对照 fork 原文核对）。

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                                           | 迁移后                                                                                                       |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `import { createTypedChannel, type ExtensionAPI } from "@dyyz1993/pi-coding-agent"` | `ExtensionAPI` 来自 `@earendil-works/pi-coding-agent`；`createTypedChannel` / `createCompatApi` 改 `_compat` |
| `import type { ChannelContract } from "@dyyz1993/pi-coding-agent"`（types.ts）      | `../_compat/index.ts`                                                                                        |
| `import type { ServerChannel } from "@dyyz1993/pi-coding-agent"`（handler.ts）      | `../_compat/index.ts`                                                                                        |
| `pi.registerChannel(COORDINATOR_CHANNEL_NAME)`                                      | `registerPrimaryChannel(...)`（本目录 `shared-channel.ts`，fd3 桥；见下）                                    |
| `pi.on("session_start" / "context")`                                                | `api.on(...)`（`createCompatApi(pi, undefined, "coordinator")`）                                             |
| `pi.registerTool` × 7 / `pi.appendEntry` × 10 / `pi.sendUserMessage`                | `api.*`（上游成员经 compat api 原样转发，签名一致）                                                          |

## 非机械改动

1. **`shared-channel.ts`（新文件）**：fork 的 `pi.registerChannel` 是 runner 级
   幂等的（`src/core/extensions/runner.ts` 的 `createIdempotentRegisterChannel`，
   同名返回同一 channel），所以 fork 里 coordinator 与 subagent-v2 两个扩展拿到
   的是同一个 `coordinator` channel。上游兼容层的桥对同名注册是"替换处理器"
   （reload 语义），第二个注册者会清掉第一个注册者的 ServerChannel 处理器。
   `shared-channel.ts` 用 globalThis 进程级注册表（与 `_compat` 桥/UI hub 的
   共享槽同一模式）补回 fork 语义：`registerPrimaryChannel`（属主，每次工厂
   执行替换处理器 = reload 语义）与 `attachChannel`（共用方，已存在则原样复
   用）。subagent-v2 对 `coordinator` channel 走 `attachChannel`。两种装载顺序
   都成立（handle 背后的 bridge entry 在替换时保持不变）。
2. **`server-proxy.ts` / `worktree-isolation.ts` / `types.ts` 的其余部分逐字节
   搬运**，无逻辑改动。

## 与 fork 的行为差异

- channel 可用性：fork 非 RPC 模式 `registerChannel` 抛错；桥降级为不可用通道。
- `client.on("message_received")`（index.ts 末尾的完成信号识别 + 转发）在 fork
  生产链路里同样收不到事件：fork 的 app（master 与当前 rebuild 一致）从不向
  CLI 的 coordinator channel 推 `message_received`（app 用
  `coordinator.event` WS 广播给前端，委派消息流由 app 侧
  `handleCoordinatorDelegateSendOperation` 直接投递），该处理器只在
  standalone RPC 宿主显式推送时触发。迁移原样保留，未改语义。
- `client.on("delegate_progress")`（subagent-v2 订阅）同理：contract 声明了
  事件、fork 无任何发送方（扩展 handler、fork app 侧都没有），原样保留死路径。
- fork 的 app 侧 `CoordinatorHandler.handleCoordinatorCall` 仍是 coordinator
  channel 的宿主服务端（app 代码零改动）；本扩展的 channel server handler
  服务于 standalone RPC 宿主（契约捕获探测的就是它，fork-full 夹具里
  `session_delegate_list` → `{tasks:[]}`）与 `session_delegate_*` 工具经
  serverProxy 发出的宿主调用回包（由 app 按 invokeId 关联，桥上形状一致）。

## 委派索引（coordinator-tasks.json）

- `TaskStore` 逐字节搬运：父会话目录下 `coordinator-tasks.json`、无按时间的
  静默清理、`buildPrompt()` 展示全部任务（含 stopped/completed）。上游
  `ctx.sessionManager.getSessionDir()/getSessionId()` 与 fork 同名同义
  （sessionDir 都是会话 JSONL 所在目录），路径与 fork 相同（live 测试钉住）。

## 未覆盖的 fork 用法

- `pi.appendEntry` 返回值：fork 返回 id、上游返回 void——本扩展从不使用返回值。
- worktree-isolation 的 `PI_WORKTREE_ROOT` 环境变量语义不变（默认
  `~/.pi/worktrees`），测试用临时目录覆盖。

## 测试

- `test/unit/extensions/coordinator/handler.test.ts`：fork `handler.test.ts`
  44 例逐用例搬运，另加 1 例迁移新增（持久化路径契约
  `persists to <sessionDir>/coordinator-tasks.json`，钉 AGENTS.md「Coordinator
  委派索引规则」的文件名/目录）；源码文本断言（读 handler.ts / index.ts 的
  9 例）的 `__dirname` 相对读取改为仓库内 `extensions/coordinator/` 绝对路径。
- `test/unit/extensions/coordinator/handler-behavior.test.ts`：fork 同名文件
  48 例等价迁移——fork 的"两台交叉相连 ChannelManager"换成真实桥拓扑（与
  `test/unit/extensions/bridge.test.ts` 的 pairBridges 同构）：扩展侧
  ExtensionBridge（ServerChannel handler 在这端）× 宿主侧 UpstreamBridge
  （app 侧，reply/push 帧按 invokeId 关联）经内存流对接，宿主 ClientChannel
  经 RawChannel 适配器包 UpstreamBridge（`__call`/`invokeId` 帧过滤保持 fork
  语义）。初版用两根 ExtensionBridge 对接是错误拓扑——扩展侧桥按协议忽略
  reply 帧（reply 只有 app 侧关联），宿主 call 全部挂超时；改为真实拓扑后
  全绿且耗时从分钟级降到 226ms。其余断言逐条保留。
- `test/unit/extensions/coordinator/server-proxy.test.ts`：fork 同名文件 28
  例搬运；fork 的 `vi.mock("console", () => ({...vi.importActual("console")}))`
  把 promise 展开成空对象（console 全被清空，属 fork 测试自身缺陷），修正为
  `async` 工厂 + 只静音 `console.debug`，断言不变。
- `test/unit/extensions/coordinator/worktree-isolation.test.ts`：1 例逐用例搬运。
- `test/unit/extensions/coordinator/shared-channel.test.ts`：新写 5 例（覆盖
  新文件的 primary/attach/reload 语义，含"attach 不清属主处理器"与坏语义对照）。
- fork 的 INTEGRATION.md（文档）不迁移。

（coordinator + subagent-v2 合计 9 个测试文件 / 188 用例，坏样本验证见汇报。）
