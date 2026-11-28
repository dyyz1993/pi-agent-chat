# ask-tools 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的 `extensions/ask-tools/index.ts`。
- **入口改动**：
  - import：`@dyyz1993/pi-coding-agent` → `@earendil-works/pi-coding-agent`
    （`ExtensionContext` → `ExtensionToolContext`，工具 execute 的上游 ctx 类型）；
  - 工厂开头 `createCompatApi(pi, undefined, "ask-tools")`；
  - 两个工具的 execute 里 `ctx` 手动 `forkCtx(api, ctx)` 包装（execute 不经
    `api.on`，需要 fork 形状 ctx）；
  - `ctx.ui.askUserQuestion` 走兼容层 UI hub（经桥 `__ui`）；`ctx.ui.notify`
    经原型链保持上游原生行为（stdout 子协议）。
- **逻辑差异**：无。工具参数 schema、文案、返回值全部与 fork 一致。
- **行为差异**：
  - fork 里 `askUserQuestion` 在无 UI 环境时立即 undefined；迁移后在 app 宿主
    内经桥弹到前端，桥不可用时保持 fork 语义（见 `_compat/README.md` 差异表）；
  - fork 的 `notify` 也会派发 `ui` 事件给 `pi.on("ui")` 处理器；兼容层只有
    `askUserQuestion` 派发（上游原生对话框在 CLI 进程内不可观察）。
- **未覆盖的 fork 用法**：无（本扩展只用这两个工具 + 两个 UI 方法）。
- **测试**：`test/unit/extensions/ask-tools/harness.test.ts`（fork 的
  `__tests__/harness.test.ts` 全量迁移，7 用例；mock `ctx.ui.askUserQuestion`
  的写法改为 UI hub 处理器注入——forkCtx 挂载的 askUserQuestion 不可以被
  ctx.ui 覆盖）；端到端见 `test/integration/agent/upstream-ext-b1-live.test.ts`。
