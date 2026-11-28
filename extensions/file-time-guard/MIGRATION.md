# file-time-guard 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的
  `extensions/file-time-guard/index.ts` + `config.ts`（原样复制）+ `README.md`。
- **入口改动**：
  - import：fork 包 → 上游包；`minimatch` 保持直接 import（已在 app
    package.json 显式声明 `11.0.3`——与上游 CLI 自用版本一致；bun 顶层提升的
    3.1.5 来自 eslint 依赖树，API 不同，必须钉版本）；
  - 工厂开头 `createCompatApi(pi, undefined, "file-time-guard")`；
  - 四个事件 `pi.on` → `api.on`（ctx 为 fork 形状；`ctx.ui.notify` 原型链继承
    上游原生方法，block/warn 提示走上游 stdout 子协议到 app）；
  - `registerFlag` / `getFlag` / `registerCommand` 上游原生同名同签名，保持
    `pi.*` 调用；`tool_call` 返回 `{ block, reason }` 与上游
    `ToolCallEventResult` 一致。
- **逻辑差异**：无（时间戳记录、外部修改检测、bash in-place 提取、ignore
  模式、block/warn 模式全部与 fork 一致）。
- **行为差异**：
  - 兼容层修复了一个迁移中暴露的 bug（`extensions/_compat/compat.ts`）：
    `api.on` 的包装处理器原先丢弃处理器返回值，`tool_call` 的 block 结果到
    不了上游 runner——本扩展的 block 路径是第一个依赖返回值的迁移扩展，
    现已透传（有变红证据的单测钉住）；
  - fork 的 `ctx.ui.notify` 在有真实终端时直接渲染；迁移后在 app 宿主内经
    上游 stdout 子协议发给前端（前端当前对 notify 方法**不渲染卡片**，只对
    交互类方法弹窗——见汇报第 3 节）。
- **未覆盖的 fork 用法**：无（flag/command/ui.notify 都是上游原生成员）。
- **测试**：`test/unit/extensions/file-time-guard/` 两个文件 75 用例——
  `bash-in-place.test.ts`（fork harness 全量原样迁移，68）、`lifecycle.test.ts`
  （fork 核心层 `test/file-time-guard-lifecycle.test.ts` 的 4 用例迁移 + 新增
  block 通知 / `file-time-status` 命令 / `session_shutdown` 清理 3 用例；fork
  用自家 ExtensionRunner 驱动，迁移版用测试工具包派发同一事件序列，断言不变）；
  端到端（`/file-time-status` 命令 → app 收到 notify 请求）见
  `test/integration/agent/upstream-ext-b1-live.test.ts`。
