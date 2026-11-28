# message-bridge 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的
  `extensions/message-bridge/index.ts` + `GUIDE.md`（原样复制）。
- **入口改动**：
  - import：`ExtensionAPI` / `AgentEndEvent` 改上游包；`AgentMessage` 改
    `@earendil-works/pi-agent-core`；fork 私有的 `UIEvent` / `UIEventResult`
    改从 `../_compat/index.ts`；ui 处理器 ctx 类型 `ExtensionContext` →
    `CompatExtensionContext`；
  - 工厂开头 `createCompatApi(pi, undefined, "message-bridge")`；
  - `pi.on("ui")` → `api.on("ui")`（兼容层 UI hub 承接 fork 的 ui 事件；处理器
    收到的 event / ctx 形状与 fork 一致，`ctx.respondUI` 原样可用）；
  - `pi.on("agent_end")` → `api.on("agent_end")`（上游 AgentEndEvent 同样带
    `messages`）；`pi.sendUserMessage` 上游原生（返回 void，同步 throw /
    Promise rejection 双路捕获逻辑保持原样，实际走不到 Promise 分支）。
- **逻辑差异**：无（push/pull、超时、错误分级日志、stale 容错全部一致）。
- **行为差异（重要）**：fork 里 `notify` / `confirm` / `select` / `input` /
  `editor` 的 UI 请求也会派发 `ui` 事件，所以本扩展的 notify 转发分支会把
  通知推到手机；兼容层只有 `askUserQuestion` 派发 `ui` 事件（上游原生
  `ctx.ui.notify` 在 CLI 进程内不可观察，走上游 stdout 子协议直达 app）——
  **迁移后 notify 转发分支对上游原生通知不再生效**（代码保留：对未来兼容层
  扩展出的 UI 事件与测试注入仍生效）。askUserQuestion 的远程审批链路完整
  保留：工具 → hub 派发 ui 事件 → 本扩展 push 到 Message Bridge 服务 →
  pull 回答 → `ctx.respondUI` 注入（真实 CLI 端到端已验证）。
- **未覆盖的 fork 用法**：notify 方法的 ui 事件在原生通知路径不再触发（见上）。
- **测试**：`test/unit/extensions/message-bridge/harness.test.ts`（fork 的
  `__tests__/harness.test.ts` 27 用例 + 核心层
  `test/extensions-message-bridge.test.ts` 的 askUserQuestion 全字段 /
  拒绝畸形回答 / 多 assistant 合并等 5 个未在 harness 覆盖的用例合并迁移，
  共 27；注意 `vi.resetModules` 后必须把 extension / \_compat / testing 三个
  入口都动态重新 import，否则 bridge/UI hub 单例对不上旧实例）；端到端
  （本地假 Message Bridge 服务，不连外部网络）见
  `test/integration/agent/upstream-ext-b1-live.test.ts`。
