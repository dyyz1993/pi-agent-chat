# loop-scheduler 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的
  `extensions/loop-scheduler/{index.ts,contract.ts}`。
- **入口改动**：
  - import：类型 → 上游根入口；`getGlobalDataDir` / `createTypedChannel` →
    `../_compat/index.ts`（fork 包的 `getGlobalDataDir(extName)` 与兼容层
    `storage.ts` 逐字节同语义，`PI_CODING_AGENT_DIR` 可覆盖）；`fs`/`path` →
    `node:fs`/`node:path`；
  - `pi.registerChannel` → `api.registerChannel`；`pi.on` → `api.on`；
    `pi.registerTool` / `pi.registerCommand` 上游同名成员，走原型透传；
  - `ctx.getSettings`（fork ctx 成员）→ `api.getSettings()`（上游在
    ExtensionAPI 上，不在 ctx 上）；工厂开头
    `createCompatApi(pi, undefined, "loop-scheduler")`。
- **`pi.background`（fork 私有成员）**：兼容层补齐（`ForkExtras.background`）。
  fork 语义（`src/core/extensions/loader.ts`）：每次调用新建 AbortController，
  立即以 `controller.signal` 执行 fn，返回 `{id, signal, promise, cancel}`；
  `cancel()` 调 `controller.abort()`；无 runtime 级任务登记
  （fire-and-forget）。实现无模块级状态，对 "jiti 复制多份" 天然安全。
- **非机械改动**：
  - `pi.setName("loop-scheduler")` 移除（上游 ExtensionAPI 无 setName；扩展名
    由 `createCompatApi` 的 extensionName 参数承担）；
  - `LoopSchedulerChannelContract` 改为 extend `ChannelContract` 的规范形状
    （methods/params/return）：fork 原文件用 `request`/`response` 键且未
    extend，fork 构建直接复制 TS 源码从不类型检查所以从未暴露；方法名、参数、
    返回值逐项不变（`list.return` 按运行时真实形状补了 `isScheduler`）；
  - `loop_manage` 工具 execute 显式标注 `AgentToolResult<LoopManageDetails>`
    （fork 各分支 details 形状并集，上游需要统一 TDetails）；
  - `/loops` 命令 fork 返回 `{text}` 由 fork CLI 展示；上游命令 handler 必须
    返回 void → 改经 `ctx.ui.notify(text, "info")` 展示（交互模式打印 /
    RPC 模式发 app）；
  - `context` hook：fork 原实现把摘要 push 进第二个参数（fork 里是
    ExtensionContext，不是数组）——运行时抛 TypeError、被 runner 捕获，从未
    真正注入过。迁移后按 context 事件契约实现 fork 的本意：返回追加了只读摘要
    （`[Loop Scheduler — read-only status]` + 活跃任务列表）的 messages，写法与
    todo-ext 的注入一致（user 角色文本、放在消息末尾；只统计 enabled 且任务在
    运行的 loop）。这是相对 fork **运行时行为**的修复（fork 本意如此，但没生效）。
    真实 CLI 验证见 `test/integration/extensions/upstream-ext-b3-live.test.ts`
    （模型请求里确实带上了摘要；loop 移除后不再注入）。
  - `abortableSleep` 分段睡（单段最长 1 小时）：fork 原版一次 `setTimeout(ms)`，
    而 Node 对超过 2^31-1 ms（约 24.8 天）的延时溢出成立即触发——下次触发在
    24.8 天以后的 cron（每年 / 部分月度任务）会立刻空转，实测 300ms 内给自己排进
    124 条 prompt。这是 fork 里就有的 bug，与迁移无关；回归测试在
    `test/unit/extensions/loop-scheduler/harness.test.ts`（用 fork 原写法跑会红）。
  - 删除 fork 遗留的死变量 `isSchedulerGlobal`（写而不读）与 `grepLines` 类的
    未使用代码；channel 处理器注册改用局部 `server` 变量（上游 TS 收窄要求）。
- **与 fork 行为的差异**：
  - status 事件推送（`safeEmit`）在 fork 就是 no-op（fork 原始 `Channel` 没有
    `emit` 成员，`rawChannel.emit?.()` 恒 undefined）——迁移后兼容层 RawChannel
    同样没有 emit，行为一致（fork-realnames 夹具里 0 帧 loop-scheduler 推送
    可证）；如需真正的 status push，应改走 `ServerChannel.emit`，属行为变更；
  - 单例锁目录 `<AGENT_DIR>/extensions-data/loop-scheduler/`（fork 同路径，
    兼容层 `getGlobalDataDir` 保证）。
- **未覆盖的 fork 用法**：`pi.events`（EventBus）——本扩展未使用；跨进程 lease
  抢占（`becomeScheduler` force + 心跳退位）语义原样保留。
- **测试**：`test/unit/extensions/loop-scheduler/harness.test.ts`（fork
  `test/suite/loop-scheduler-sync.test.ts` 的 becomeScheduler settings-sync
  回归全量迁移：adopt-before-persist 补齐 + 不重复补齐；另补 channel CRUD /
  loop_manage 工具 / settings 加载 / cron 校验 / `/loops` 命令，共 8 用例；
  fork 的 ChannelManager/ExtensionRunner 换成 \_compat/testing 内存桥，锁目录经
  `PI_CODING_AGENT_DIR` 隔离）；端到端见
  `test/integration/extensions/upstream-ext-b3-live.test.ts`。
