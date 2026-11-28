# bash-ext 迁移说明

- **来源**：`pi-momo-fork@fork-final-0.78.14` 的
  `extensions/bash-ext/{index.ts,contract.ts,sandbox-runtime.ts}`。
- **入口改动**：
  - import：`@dyyz1993/pi-agent-core` → 上游根入口；`BashToolDetails`、
    `BashOperations`、`DEFAULT_MAX_BYTES`、`DEFAULT_MAX_LINES` 上游根入口都有；
    fork 核心私有助手（`OutputCollector` / `spawnManagedProcess` /
    `waitForChildProcess` / `killProcessTree` / `sanitizeBinaryOutput`）不在
    上游 exports map 里 → 搬到 `extensions/_compat/bash-core.ts`（fork 源码
    逐字节搬运，detached pid 跟踪表挂 globalThis）；`getShellConfig` 上游根
    入口直接用；`strip-ansi` 在 app `package.json` 显式声明（^7.1.0，此前是
    传递依赖，CI 全新 install 拿不到）；
  - `ChannelContract` / `ServerChannel` / `createTypedChannel` →
    `../_compat/index.ts`；
  - `pi.registerChannel("bash")` → `api.registerChannel(...)`；`pi.on` →
    `api.on`；工厂开头 `createCompatApi(pi, undefined, "bash-ext")`。
- **channel 名**：注册的是 **`bash`**（fork 同名；app 侧 bash handler
  `callChannel(sid, "bash", ...)` 与 `AGENT_CHANNEL_NAMES` 都用这个名字）。
  app 静态表 `CHANNEL_METHOD_MAP` 里的 `bash-ext` 是 ion 时代的别名，被
  `pi-contract-baseline` 夹具守卫钉住（重命名需要重录 fork-full 夹具，本批
  不动）；能力表 `CHANNEL_EXTENSION_REQUIREMENTS` 补了 `"bash": "bash"` 条目
  （`bash-ext` 别名保留给 ion 后端，两者在 ion 上门控同一扩展）。
- **非机械改动**：
  - bash 工具 execute 的解构去掉未使用的 `description` 绑定（schema 里保留，
    模型可见面不变；fork 该参数本来就没在 execute 里用）；删除 fork 遗留的
    未使用函数 `grepLines`（fork 从未调用）；
  - `pi.getToolOperationsProvider()` → `api.getToolOperationsProvider()`：fork
    的 provider 由 sandbox/remote 运行时注入；上游没有注入方，生产路径恒走
    本地 spawn 分支。兼容层提供了 getter/setter（globalThis 单例），fork 的
    provider 分支代码原样保留且可用测试注入覆盖（fork 同款用例迁过来了）；
  - `BashToolDetails` 用上游同名类型（truncation/fullOutputPath 字段一致），
    `terminated` / `background` 扩展字段照旧。
- **与 fork 行为的差异**：channel 可用性同 todo-ext（fork 非 RPC 抛错 / 桥
  降级）。进程管理语义（timeout/kill 进程组/detached/日志落盘）逐字节保持。
- **未覆盖的 fork 用法**：`getToolOperationsProvider()` 的 sandbox/remote
  路由（上游没有 workspace provider 注入方；代码保留，测试可注入）。
- **测试**：`test/unit/extensions/bash-ext/harness.test.ts`（fork
  `test/bash-ext-unit.test.ts` 全量迁移，25 用例：工具执行路径 / provider 后台 /
  channel kill/list/remove/subscribe/stdin / get_background_process 过滤）+
  `sandbox-runtime.test.ts`（fork 目录内测试，仅改 import 路径）；mock channel
  换成 \_compat/testing 内存桥，进程清理按 channel 事件里的 PID 进程组
  SIGKILL；端到端见 `test/integration/extensions/upstream-ext-b3-live.test.ts`。
