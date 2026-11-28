# todo-ext 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的
  `extensions/todo-ext/{index.ts,contract.ts}`。
- **入口改动**：
  - import：`@dyyz1993/pi-agent-core`（AgentToolResult）→
    `@earendil-works/pi-coding-agent` 根入口；`Text` → `@earendil-works/pi-tui`
    （构造签名 `Text(text, paddingX, paddingY)` 一致）；
  - `ChannelContract` / `ServerChannel` / `createTypedChannel` →
    `../_compat/index.ts`；
  - `pi.registerChannel("todo")` → `api.registerChannel(...)`（fd3 桥）；
  - `pi.on(...)` → `api.on(...)`（`session_start` / `session_tree` / `context`
    同名透传，处理器拿 fork 形状 ctx）；
  - 工厂开头 `createCompatApi(pi, undefined, "todo-ext")`。
- **非机械改动**：
  - `updateWidget` 里的 `ctx.ui.theme.fg/strikethrough`：上游 ExtensionUIContext
    没有 `theme` 成员 → 有 theme 时照旧着色（上游交互模式的 theme），没有时按
    纯文本渲染 widget（RPC 模式 app 侧 widget 渲染不依赖 ANSI 色）；
  - `TodoParams` 的 `StringEnum`（fork pi-ai）→ 本地 `stringEnumSchema`（typebox
    `Type.Unsafe`）：上游 pi-ai 的 StringEnum 返回 pi-schema Schema，嵌进
    `Type.Object` 后 Static 推断不出字面量联合；`Type.Unsafe` 发出完全相同的
    `{type:"string", enum:[...]}` JSON schema，模型可见面不变。
- **与 fork 行为的差异**：channel 可用性——fork 非 RPC 模式 `registerChannel`
  抛错；桥降级为不可用（push 静默丢弃），语义一致。
- **未覆盖的 fork 用法**：无。`PI_SUBAGENT` 只读注入、`/todos` 命令、todo widget、
  `context` 注入、appendEntry 持久化全部保持。
- **测试**：`test/unit/extensions/todo-ext/harness.test.ts`（fork
  `extensions/todo-ext/index.test.ts` 全量迁移：注册/channel/工具执行/多步工作流/
  sub-agent 注入共 15 用例；fork Tier 1 的 "pending channels flush" 用例对应
  fork runtime 注册机制，上游桥注册即 hello 通告，由 channel 注册用例覆盖）；
  端到端见 `test/integration/extensions/upstream-ext-b3-live.test.ts`。
