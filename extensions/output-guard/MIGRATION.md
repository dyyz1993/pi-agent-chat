# output-guard 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的 `extensions/output-guard/index.ts`。
- **入口改动**：
  - import：fork 包 → 上游包；上游 `Settings` 类型不经根入口导出（且是封闭
    schema 类型），删除该 import；
  - `loadConfig(ctx)` → `loadConfig(settings)`：上游读设置在 `pi.getSettings()`
    不在事件 ctx 上（`_compat/README.md` 差异表）；三处调用点改传
    `pi.getSettings()`；pdf_read 里的"ctx 缺省给默认值"分支相应简化
    （config 恒可得，截断仍保留"ctx 缺省跳过"的 fork 语义）；
  - **删除 `pi.setName("output-guard")`**：上游 ExtensionAPI 没有 setName
    （扩展名由加载目录决定；本扩展不用数据目录）；
  - `collectLinesBudget` / `buildInlineNotice` / `truncateOutput` 加 `export`
    （测试直接测扩展代码而不是 fork 测试里的拷贝副本），函数体零改动；
  - pdf_read execute 的 `toolCallId` 参数改 `_toolCallId`（上游 strict
    noUnusedParameters）；**不需要 `_compat`**（事件 ctx 只用于 cwd）。
- **逻辑差异**：无（截断策略、自管工具清单、find/ls limit 收口、pdf_parse
  降级全部与 fork 一致）。
- **行为差异**：
  - fork `Settings` 允许任意自定义键；上游 Settings 是封闭 schema 类型——
    `outputGuard` 键上游 schema 不认识，但 `getSettings()` 返回的是运行时
    合并对象，扩展用 `(settings as OutputGuardSettings)` 收窄读取（与 fork
    同位置的类型断言同构）。`<project>/.pi/settings.json` 里写 `outputGuard`
    键是否被上游 SettingsManager 保留，未单独验证（settings schema 若做
    严格剥离则覆盖失效——上游 settings.json 默认宽松存储，风险低）。
- **未覆盖的 fork 用法**：`pi.setName`（上游无等价物）。
- **测试**：`test/unit/extensions/output-guard/` 三个文件共 24 用例——
  `loadConfig.test.ts`（fork harness 全量迁移，9）、`truncation.test.ts`
  （fork 核心层 `test/output-guard-truncation.test.ts` 迁移，改测扩展导出，
  10）、`events.test.ts`（新增：tool_result 截断流 / 自管跳过 / find-ls
  收口 / pdf 降级，5）；端到端见
  `test/integration/agent/upstream-ext-b1-live.test.ts`。
