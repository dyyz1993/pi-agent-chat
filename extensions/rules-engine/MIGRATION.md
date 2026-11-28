# rules-engine 迁移说明

## 来源

- fork：`@dyyz1993/pi-coding-agent`，标签 `fork-final-0.78.14`
- 路径：`packages/coding-agent/extensions/rules-engine/`（index / cache / config /
  injector / loader / matcher / types，逐文件搬运；逻辑零改动）

## 入口改动（迁移模式见 `../_compat/README.md`）

| fork 写法                                            | 迁移后                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `import { Type } from "@dyyz1993/pi-ai"`             | `import { Type } from "typebox"`                                                      |
| `createTypedChannel` / `defineTool` / `ExtensionAPI` | `ExtensionAPI` / `defineTool` 上游包根入口同名导出；`createTypedChannel` 改 `_compat` |
| `pi.registerChannel(RULES_CHANNEL_NAME)`             | `api.registerChannel(...)`（fd3 桥；channel 名 `rules-engine`）                       |
| `pi.on(...)` × 9                                     | `api.on(...)`（`entries_invalidated` 上游无等价物 → no-op + 只告警一次）              |
| `ctx.ui.setStatus` × 3、`ctx.ui.notify` × 5          | 上游原生方法，forkCtx 经原型链转发（RPC 模式走 stdout 子协议）                        |

## 非机械改动

1. **`READ_TOOLS` 增加 `"find"`**：上游内置文件查找工具名是 `find`（fork 是
   `glob`）；保留 `"glob"` 以兼容自定义同名工具。即条件规则匹配的触发工具从
   `{read, grep, glob}` 变为 `{read, grep, find, glob}`。
2. 顶层 re-export `createTypedChannel` 改指向 `_compat`（测试与历史 import 兼容）。

## 与 fork 行为的差异

- `entries_invalidated`（fork 删除/分段摘要后的上下文失效通知）上游没有等价事件，
  注册为 no-op：`reloaded`（规则曾被失效后重新注入）状态在上游 runtime 不会出现，
  首次注入后只可能是 `already_loaded`。
- channel 可用性：fork 非 RPC 模式 `registerChannel` 抛错；桥降级为不可用通道。
- `matchHistory` 依赖 toolResult 消息上的 `details.rulesMatched`；上游 toolResult
  消息同样带 `details` 时行为一致（`context` / `turn_end` 时从 `event.messages`
  重建）。

## 未覆盖的 fork 用法

- 无 fork 核心私有 API 依赖（不用 permissions / fileSnapshotManager / callLLM）。

## 测试

- `test/unit/extensions/rules-engine/matcher-frontmatter.test.ts`：fork
  `extensions/rules-engine/__tests__/harness.test.ts` 逐用例搬运（40 例）。
- `test/unit/extensions/rules-engine/channel.test.ts`：fork
  `test/builtin-extensions.test.ts` 的 rules-engine 三条注册用例 + channel
  getSnapshot 形状（对照 fork-realnames 夹具）/ snapshot・injected・matched 事件 /
  before_agent_start 注入 / tool_result loaded→already_loaded / 命令与 reload 工具
  （扩展测试工具包 + 内存桥，规则目录经 `.rules-config.json` 指到临时目录）。
- fork `test/builtin-extensions.test.ts` 的 harness 方式（fork ExtensionRunner +
  ChannelManager）没有上游对应物，场景已按工具包等价迁移。
