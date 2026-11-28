# pi-hooks 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/pi-hooks/`（index / channel-contract /
  config-loader / handler-runner / hooks-log / if-parser / matcher / stdin-builder /
  types，逐文件搬运）
- fork 核心依赖随迁：`src/core/session-hooks.ts`（parseSessionHooks /
  normalizeSessionHooks / getSessionHookGroups / getAllSessionHookGroups /
  clearSessionHooks）逐字节搬到本目录 `session-hooks.ts`（自包含模块，注册表挂
  `globalThis.__piSessionHooksBySession`，对上游多 jiti 副本安全）

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                         | 迁移后                                                                                                                                                                  |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fork 包的 `createTypedChannel` / `ChannelContract`                | `../_compat/index.ts`                                                                                                                                                   |
| `parseSessionHooks` / `normalizeSessionHooks` / session hooks API | `./session-hooks.ts`（随迁模块）                                                                                                                                        |
| `pi.registerChannel(HOOKS_CHANNEL_NAME)`                          | `api.registerChannel("hooks")`（fd3 桥；channel 名保持 fork 的 **`hooks`**）                                                                                            |
| `pi.on(...)` × 11                                                 | `api.on(...)` × 10；`permission_request` 是 fork-only 事件，改经 `_compat/permissions` 的跨扩展注册表（`registerPermissionRequestHandler`）由权限扩展在弹审批卡之前派发 |
| `pi.sendMessage` × 4 / `pi.sendUserMessage` × 2                   | `api.*`（`deliverAs: "followUp" / "nextTurn"` 上游原生支持）                                                                                                            |
| `getCallLLM(pi)` × 2                                              | `getCallLLM(api)`（经兼容层 callLLM）                                                                                                                                   |
| fork `PermissionRequest` / `PermissionDecision` 类型              | `types.ts` 里的结构替身 `HookPermissionRequest` / `HookPermissionDecision`                                                                                              |

## 与 fork 行为的差异（逐条）

1. **`permission_request` 事件换了通路**：上游没有这个事件。Claude 兼容的
   PermissionRequest hook 现在经 `_compat/permissions/permission-request-registry.ts`
   接入权限扩展（`extensions/permissions`）：权限扩展在弹审批卡之前先派发，语义
   与 fork `runner.emitPermissionRequest` 一致（第一个返回 allow/deny 的处理器
   胜出；处理器抛错只记错、继续）。fork 的处理器只在钩子阻断时返回 deny，其余
   返回 undefined——所以 `PermissionRequest` 钩子只能否决，不能自动放行
   （`{ decision: "allow" }` 分支在 fork 里就不可达）。真实 CLI 验证见
   `test/integration/extensions/permissions/upstream-permissions-live.test.ts`。
2. **exit 3（ask）走降级路径**：fork 在有权限运行时时经 `ctx.permissions.ask`
   弹审批卡片；上游 `ctx.permissions` 恒为 undefined，命中 fork "无权限提供方"
   分支 → 直接 block，reason 为 `Confirmation was required but no UI is available: ...`。
   `buildHookApprovalRequest` 等权限请求构造代码保留但上游不可达。
3. **`ctx.variables` / `ctx.permissionMode`**（fork 子代理运行时变量）上游没有：
   读到 undefined，stdin 的 `agent_type` / `permission_mode` 回落为空 / "default"。
4. **callLLM**：两处调用（`prompt` / `agent` hook 类型）都不带 `tools`，兼容层
   支持路径覆盖；`maxTurns`（agent 型的 50）上游兼容层是单轮 streamSimple，无
   多轮工具循环 —— agent 型 hook 退化为单轮无工具评估。
5. `hooks-log.ts` 的死常量 `MAX_COMMAND_DISPLAY_LEN`（fork 即未使用，命令截断处
   内联 200）在本仓 noUnusedLocals 下移除。
6. session-scoped hooks（fork 里由 coordinator/subagent 核心路径注册）在上游
   runtime 没有注册方，注册表恒为空；模块保留以维持 `hooks.getConfig` 快照语义
   与 `session_shutdown` 清理路径。

## 未覆盖的 fork 用法

- agent 型 hook 的带工具多轮循环（fork `callLLM(maxTurns:50)`，兼容层显式不支持
  带 tools 的调用；本扩展两处调用都未传 `tools`）。
- fork 子代理（role / agent_type / permission_mode 变量）相关的 `x-pi-variables`
  匹配在上游子代理缺失时恒通过（无变量即放行，fork 同语义）。

## 测试

- `test/unit/extensions/pi-hooks/config-loader.test.ts`：fork
  `test/pi-hooks-config.test.ts` 逐用例搬运（config sources / matcher /
  if-parser，HOME 隔离）。
- `test/unit/extensions/pi-hooks/handler-output.test.ts`：fork
  `test/claude-hooks-compat-output.test.ts` 逐用例搬运 + fork
  `test/suite/claude-hooks-compat.test.ts` 的 "HTTP hook security" 组与命令变量
  替换下沉为 handler-runner 单测。
- `test/unit/extensions/pi-hooks/channel.test.ts`：fork
  `test/builtin-extensions.test.ts` 的 pi-hooks 两条用例 + 8 个 channel 方法行为。
- `test/unit/extensions/pi-hooks/session-hooks.test.ts`：随迁 session-hooks 模块
  的行为钉子（fork 核心层无对应单测）。
- `test/unit/extensions/pi-hooks/lifecycle.test.ts`：fork
  `test/suite/claude-hooks-compat.test.ts`（1796 行 Harness 套件）的工具包等价
  迁移，38 例：PreToolUse 阻断族 / matcher / if / 配置来源 / 环境变量 / stdin /
  UserPromptSubmit / Stop / SessionStart / Setup / SubagentStop / prompt 型 hook。
  fork Harness（真实 agent 循环 + mock LLM）没有上游对应物；断言同语义迁移
  （block 决策、input 原地修改、sendMessage 注入、执行日志、hook 写出的文件）。
- fork `test/hooks-cli.test.ts`（独立 hooks CLI 入口）与
  `test/permission-pi-hooks-provider.test.ts`（fork 权限 provider）依赖 fork
  核心能力（hooks-cli 二进制 / permission runtime），无上游对应物，未迁。

## 安全注意

本扩展会读取并**执行**用户配置的 hook 命令（来源含 `~/.claude/settings.json`、
`~/.pi/agent/settings.json` 等）。所有测试与集成测试必须在隔离环境跑（HOME /
配置来源指到临时目录），hook 命令只允许无害操作（写临时文件、echo、sleep）。
