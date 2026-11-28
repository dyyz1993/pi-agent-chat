# auto-session-title 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的
  `extensions/auto-session-title/index.ts`。
- **入口改动**：
  - import：fork 包 → 上游包（`SessionEntry` / `SessionMessageEntry` 上游同名导出）；
  - 工厂开头 `createCompatApi(pi, undefined, "auto-session-title")`；
  - `pi.on("turn_end")` → `api.on("turn_end")`（上游 TurnEndEvent 同样有
    `turnIndex`；ctx 经兼容层包装成 fork 形状）；
  - `pi.callLLM` → `api.callLLM`（compat：`ctx.modelRegistry.streamSimple`）；
  - `getSessionName` / `setSessionName` / `appendEntry` 上游原生同名，经 api
    原型链原样可用。
- **逻辑差异**：无（清理规则、100 字符截断、失败静默等全部一致）。
- **行为差异**：callLLM 带 tools 时兼容层显式抛错（本扩展不带 tools，无影响）；
  上游没有 fork 的 ctx 过期检查，callLLMSafe 语义等同 callLLM（本扩展未用）。
- **未覆盖的 fork 用法**：无。
- **测试**：`test/unit/extensions/auto-session-title/harness.test.ts`（fork 的
  harness 测试 11 用例全量迁移；`pi.callLLM` 的 mock 改为
  `runtime.llm.responses` 队列 + `runtime.llm.calls` 调用记录断言）；端到端
  （真实 CLI + 假模型 + sessionName / JSONL 条目断言）见
  `test/integration/agent/upstream-ext-b1-live.test.ts`。
