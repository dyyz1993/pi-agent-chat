# preview 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的 `extensions/preview/index.ts`。
- **入口改动**：仅 import 换上游包——
  - `AgentToolResult` 类型改从 `@earendil-works/pi-coding-agent` 根入口
    （上游根入口直接导出，不必依赖 `@earendil-works/pi-agent-core` 转口）；
  - `Text` 改 `@earendil-works/pi-tui`（构造签名 `new Text(text, paddingX,
paddingY)` 与 fork 一致；`theme.fg/bold` 与 `toolTitle/muted/dim/success/
error` 色名上游都在）；
  - **不需要 `_compat`**：工具只消费 `ctx.cwd` 与 `pi.appendEntry`，两者都是
    上游原生成员。
- **逻辑差异**：无。资源类型探测、URL/本地文件分支、`appendEntry("preview")`
  记账、渲染器全部与 fork 一致。
- **行为差异**：无已知差异。`renderCall/renderResult` 上游多一个 context
  参数（少参数的函数可赋值，无影响）。
- **未覆盖的 fork 用法**：无。
- **测试**：`test/unit/extensions/preview/harness.test.ts`（fork harness 测试
  14 用例全量迁移，结构零改动，只换测试工具包）；端到端工具注册可见性见
  `test/integration/agent/upstream-ext-b1-live.test.ts`（真实 CLI 用假模型调
  preview 工具并断言 `tool_execution_end`）。
