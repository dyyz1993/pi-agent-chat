# lsp 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/lsp/`（index / contract + client/ +
  config/ + hooks/ + monitoring/ + tools/ + utils/，共 21 个源文件，逐文件搬运；
  `.d.ts` / `.js` / `.js.map` 编译产物不带）

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                                                                                              | 迁移后                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `import { ExtensionAPI, ExtensionCommandContext, ServerChannel, createTypedChannel } from "@dyyz1993/pi-coding-agent"` | `ExtensionAPI` / `ExtensionCommandContext` 上游包；`createTypedChannel` / `ServerChannel` 改 `_compat` |
| `pi.registerChannel("lsp")`                                                                                            | `api.registerChannel("lsp")`（fd3 桥；channel 名 `lsp`）                                               |
| `pi.on("session_start" / "session_shutdown" / "agent_end")`                                                            | `api.on(...)`                                                                                          |
| `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`                                                    | `api.sendMessage(...)`（上游原生支持同参数）                                                           |
| `pi.appendEntry("lsp", ...)` × 3                                                                                       | `api.appendEntry(...)`                                                                                 |
| hooks/agent-end、tools/lsp-tool、hooks/writethrough 的 `ExtensionAPI` 类型                                             | 上游包同名类型                                                                                         |

语言服务器子进程启动逻辑（`client/runtime.ts` 的 spawn / LSP stdio 协议、
`config/resolver.ts` 的二进制解析）**零改动**。

## 非机械改动（全部是本仓 noUnusedLocals 要求的死代码清理，逻辑零改动）

1. `client/registry.ts`：stop() 里 `for (const [name, { runtime }] of entries)`
   解构的 `runtime` 未读取 → 改 `for (const [name] of entries)`。
2. `client/runtime.ts`：`_serverTag` 赋值后从未读取 → 移除（声明 + start() 里的
   赋值行）。
3. `monitoring/server-metrics.ts`：snapshot() 里 `const now = Date.now()` 未读取 →
   移除。
4. `utils/project-scanner.ts`：`heapTotalMB` 未读取 → 移除。
5. `hooks/writethrough.ts`：`maybeHandleWriteThrough(event, ctx)` 的 `ctx` 未
   读取 → 改 `_ctx`。
6. `tools/lsp-tool.ts`：`basename` / `dirname` import 未使用 → 移除。

## 与 fork 行为的差异

- channel 可用性：fork 非 RPC 模式 `registerChannel` 抛错（index.ts 有
  try/catch 降级）；兼容层桥不可用时返回降级通道，行为一致（handlers 照常
  注册、无宿主侧到达）。
- 其余行为无差异：事件名（session_start / session_shutdown / agent_end）、
  `sendMessage` 选项、`ctx.ui.notify` 都是上游原生语义。

## 未覆盖的 fork 用法

- fork `lsp-clangd-e2e.test.ts` 依赖真实 clangd 二进制，未迁；集成测试改用
  假 language server 进程（讲 LSP stdio 协议的最小 node 脚本）。

## 测试

- `test/unit/extensions/lsp/lsp.test.ts`：fork `extensions/lsp/lsp.test.ts`
  等价迁移 —— 扩展级用例改扩展测试工具包（fork 的手写 mock pi 无上游对应物），
  纯模块用例（diagnostics-mode / file-tracker / dependency-resolver /
  diagnostics-wait / config / per-server runtime options，含 mock spawn 的假
  language server 协议测试）逐用例搬运，断言不变。
- `test/unit/extensions/lsp/writethrough-refresh.test.ts`：fork
  `extensions/lsp/diagnostics-refresh.test.ts` 的 writethrough 回归组逐用例搬运。
- fork `extensions/lsp/lsp-clangd-e2e.test.ts` 未迁（依赖真实 clangd）。
- 隔离（硬性要求）：单测把 HOME 与 PATH 指到空临时目录 —— 扩展内部的
  `createLspConfigResolver()` 会读 `~/.pi/lsp.json`（经 `homedir()`）并按 PATH
  兜底 `typescript-language-server` 等候选；隔离后用户真实 LSP 配置不可达、
  真实语言服务器二进制不可解析，测试绝不启动真实语言服务器。
