# pi-agent-chat 扩展兼容层（`_compat`）

让写在 pi fork（`@dyyz1993/pi-coding-agent` 0.78）里的扩展尽量原样跑在上游原装
pi（`@earendil-works/pi-coding-agent` 1.6.1）上。本目录**不是扩展**：app 的扩展
发现跳过 `_` 开头的目录（`scanExtensionDir` 的 `isPrivateEntry` 规则），它只作为
普通 TS 模块被扩展 import；app 以 `-ne -e extensions/<name>/index.ts` 显式加载
扩展（`-ne` 关闭默认发现），jiti 直接加载 `.ts`，`_compat` 里的相对导入随之生效。

> 源码格式：`extensions/**/*.ts` 统一按本仓 prettier 配置（2 空格，`bun run format:check` 与
> pre-commit 钩子都会检查）。各扩展 `MIGRATION.md` 里说的"逐字节搬运 / 逐字节一致"指
> **忽略空白后**与 fork 源码一致——和 fork 对照时用 `diff -w` 或先对 fork 文件跑 prettier。

```
extensions/
  _compat/            ← 本目录（不被加载为扩展）
    bridge.ts         扩展侧 fd3 桥传输（模块级单例）+ 原始 Channel
    channel.ts        fork 的 ServerChannel/ClientChannel/createTypedChannel（原样搬运）
    storage.ts        fork 的扩展数据目录函数（与 fork 逐字节兼容）
    compat.ts         createCompatApi：上游 ExtensionAPI + fork 私有成员
    ui.ts             fork UI 机制：askUserQuestion / respondUI / pi.on("ui") / forkCtx
    index.ts          导出（无默认导出，避免被当成扩展）
  <name>/index.ts     迁移后的扩展
```

## 桥协议（fd 3 / TCP，JSONL）

app spawn 上游 CLI 时多开一根双工管道：`stdio: ["pipe","pipe","pipe","pipe"]`，
子进程侧是 fd 3。桥帧与 RPC stdout 上的上游协议帧完全独立（上游对 fd 3 无感知）。

### 传输选择（remote-agent-child 的 TCP 桥）

本地 spawn 用 fd 3；远程（remote-agent-child）下 CLI 经 plain
`ssh <target> <remoteShell> -c <launch>` 在远端启动，只有 3 根 stdio，桥帧改走
TCP：app 先在本机 `127.0.0.1:<随机端口>` 起监听
（`src/shared/agent/upstream-backend/upstream-bridge-listener.ts`），ssh 命令带
`-R 127.0.0.1:<port>:127.0.0.1:<port>` 反向转发，并在远端 launch 脚本里注入

```
PI_AGENT_CHAT_BRIDGE=tcp://127.0.0.1:<port>
```

扩展侧桥按该环境变量改用 TCP 连接（`extensions/_compat/bridge.ts` 的
`resolveBridgeTarget`；未设置/非法值一律回落 fd 3，本地行为不变）。两种传输的
帧格式、hello 握手、closed 语义完全一致；app 侧 `UpstreamBridge` 对传输无感知。

连接规则与重连语义（两种传输统一）：

- fd 3 由 spawn 顺序保证；TCP 侧 app 先起监听再 spawn ssh，但 `-R` 转发监听在
  远端是惰性的（首连才转发），所以扩展侧首连有**有界重试**（默认 6 次 × 500ms，
  测试可经 `setBridgeTcpConnectRetryForTests` 缩短）；重试窗口内的写入在端点层
  缓冲（上限 512 帧，超限按协议错乱关闭），连上后按序冲出。
- 重试耗尽 → 桥按 closed 语义落定（pending invoke 拒绝、后续写入丢弃）。
- 连接建立后再断开是 **terminal closed，不重连**——桥的生命周期就是一次 CLI
  进程的生命周期（ssh 链路断开时远端 CLI 的 stdin 会收到 EOF 退出，进程随之
  结束，不存在"换一条连接续用"的场景）。
- app 侧监听只接受**第一个**连入的连接为桥传输，多余连接立即销毁并 warn 一次
  （一个会话一个远端 CLI）；close() 销毁连接并关监听，幂等。

### 传输细节（fd 3）

- 读：`fs.createReadStream("", { fd: 3, encoding: "utf8" })`，按 `\n` 切帧（每轮
  循环重新查找换行位置）；单帧上限 4MB，超限关闭桥自保。
- 写：`fs.write(fd, ...)` 回调串行化（前一块写完才写下一块），形成天然背压；
  队列上限 256 帧，超限丢弃并告警一次。对端关闭（EPIPE / read end）后标记
  closed，丢弃后续写入，不抛未捕获异常。
- 可用性检测：`fs.fstatSync(3)` 存在且 `isFIFO() || isSocket()`。不可用（例如
  直接在终端启动 pi、没经过 app 宿主）时：`send` 为 no-op、`onReceive` 永不
  触发、`invoke`/`call` 以明确错误 reject，只告警一次。
  （与 fork 的差异：fork 在非 RPC 模式下 `registerChannel` 直接抛错；这里
  返回降级通道，因为上游扩展工厂通常没有 try/catch。）

帧格式（字段名固定）：

| 方向      | 帧                                   | 说明                                                                 |
| --------- | ------------------------------------ | -------------------------------------------------------------------- |
| app → ext | `{ t: "call", id, channel, data }`   | `data` 是 fork 形状载荷 `{ __call?: <method>, invokeId, ...params }` |
| ext → app | `{ t: "reply", channel, data }`      | `data` 是 `{ ...result, invokeId }`；app 按 `data.invokeId` 关联     |
| ext → app | `{ t: "push", channel, data }`       | 扩展事件推送（fork 的 `channel.send`）                               |
| ext → app | `{ t: "hello", channels: string[] }` | 能力通告：当前已注册的全部 channel 名                                |

### 保留 channel `__ui`（fork UI 机制）

app ↔ 兼容层内部通道（`extensions/_compat/ui.ts` ×
`src/shared/agent/upstream-backend/upstream-ui.ts`），承载 fork 私有 UI 方法，
不出现在 `getChannelCapabilities()`，也不计入 capture 脚本 `--probe-channels`
的"已注册插件 channel"。帧：

- 请求（ext → app，push）：`{ t:"push", channel:"__ui", data:{ type:"extension_ui_request", id, method:"askUserQuestion", title, message?, questions, toolCallId?, hookMeta?, permissionMeta?, timeout } }`——与 fork 当年 stdout 上发的形状一致；app 侧把它作为 `extension_ui_request` 事件发出（与上游原生帧同一出口，前端卡片无差别）。
- 回答（app → ext，call）：`{ t:"call", id, channel:"__ui", data:{ __call:"respond", id: <请求 id>, ...answer } }`——扩展侧落定 pending 并回 ack reply `{ ok:true, invokeId }`。
- 已解决（ext → app，push）：`{ t:"push", channel:"__ui", data:{ type:"extension_ui_resolved", id, reason: "responded"|"timeout"|"aborted" } }`——由扩展侧在**每次落定**（宿主回答 / ctx.respondUI 注入 / 超时 / abort）时发，app 不重复发。

app 侧按 id 记每个未决请求的来源（stdout / 桥，先登记者为准；两边 id 空间独立）：
`respondUI(requestId, answer)` 对桥来源回 `__ui` call 帧，其余按 fork
`RpcClient.respondUI` 的序列化写 CLI stdin（CLI 不在 / stdin 不可写 / 来源未知
时静默，fork 行为）。

fork 语义对照：

- 扩展侧 `raw.send(data)`：data 是带 string `invokeId` 的对象 → `reply` 帧，
  否则 → `push` 帧（fork 里两者走同一条 channel_data 线，宿主按 invokeId 区分）。
- app 侧 `channel(name).call(method, params)`：发 `call` 帧并等 `reply`；
  `invoke(data)` 同理但 `data` 不带 `__call`。reply 与"带匹配 invokeId 的 push"
  都能关联（fork 中扩展发起的 invoke 回包也是 channel_data 帧）。
- app 侧 `onReceive(handler)` 收到该 channel 的**所有**入站帧（reply + push），
  与 fork 一致；fork 的 `ClientChannel.on` 自己过滤 `__call`/`invokeId` 帧。
- 扩展发起的 `invoke(data)`（向宿主请求）：以 push 帧承载（带 invokeId），等宿主
  后续回带同一 invokeId 的帧；app 的 channel 处理器不回包时按超时结束，与 fork
  宿主行为一致。
- 同名重复注册：按"替换处理器"处理（上游在 `switch_session` / reload 时可能
  重新执行扩展工厂）——旧 onReceive 处理器清除、pending invoke 拒绝，然后重发 `hello`。
- 处理器抛错：只打日志、不回包 —— 宿主 `call` 按超时结束（fork server-channel
  行为，单测钉住）。

## UI 机制（askUserQuestion / respondUI / pi.on("ui")）

fork 的 UI 机制（`ctx.ui.askUserQuestion`、`ctx.respondUI`、`pi.on("ui",
handler)`）上游 1.6.1 没有；兼容层经保留 channel `__ui` 在桥上重建（实现见
`ui.ts`，fork 语义来源：fork runner.ts 的 wrapUIForInterception /
pendingUIResponses / noOpUIContext 与 rpc-mode/rpc-ui.ts 的 createDialogPromise）。

### 迁移写法（改动最小路径）

```ts
// fork 原始写法
export default function (pi) {
  pi.on("ui", (event, ctx) => { /* 观察 UI 请求，ctx.respondUI(event.id, r) 注入远程回答 */ });
}
export default function (pi) {
  pi.on("session_start", async (_e, ctx) => {
    const a = await ctx.ui.askUserQuestion(questions, { title });
    ctx.respondUI(id, { action: "responded", answers });
  });
}

// 迁移后：createCompatApi 的 on 会把 ctx 包装成 fork 形状（forkCtx）传入，
// ctx.ui.askUserQuestion / ctx.respondUI / api.on("ui") 全部原样成立
import { createCompatApi } from "../_compat/index.ts";
export default function (pi) {
  const api = createCompatApi(pi, undefined, "<扩展名>");
  api.on("ui", (event, ctx) => { ... });          // fork 形状 UIEvent/UIEventResult
  api.on("session_start", async (_e, ctx) => { ... });  // ctx 是 fork 形状
}
```

只在**不经 `api.on` 的事件回调**（如 `pi.registerTool` 的 execute、channel 处理
器）里拿到原始上游 ctx 时，才需要手动包装一次：`const fctx =
forkCtx(api, ctx)`（`forkCtx` 从 `../_compat/index.ts` 导出；`api` 参数保留调用
位，当前实现只用 ctx + 模块级 hub）。

上游原生 `ctx.ui.select / confirm / input / editor / notify / setStatus /
setWidget / setTitle / set_editor_text` 保持可用：forkCtx 的 `ui` 经原型链继承
上游对象，它们走上游自己的 stdout 子协议，由 app 侧原生帧接住（回答仍走
`agent.respondUI`）。`ctx.ui.custom()` 上游 RPC 模式返回 undefined（上游文档
docs/rpc-extension-ui.md），与 fork 有真实终端时不同。

### 与 fork 的行为差异（逐条）

| fork 行为                                                                         | 兼容层行为                                                                                                                                            |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `askUserQuestion` 无 UI 环境（noOpUIContext）：`async () => undefined`            | 桥不可用时同：仍先派发 `ui` 事件给处理器（wrapUIForInterception 也包 noOp UI），处理器没回包则落定 `undefined`，不发桥请求                            |
| `respondUI(id, result)`：未知 id 也调用 respondUIFn（默认 no-op），返回其取消函数 | 同：未知 id 静默，返回 `() => {}`；先到先得，晚到的被忽略                                                                                             |
| `confirm / select / input / editor / notify` 也会派发 `ui` 事件给处理器           | 只有兼容层发出的 `askUserQuestion` 派发 `ui` 事件；上游原生对话框在 CLI 进程内不可观察（stdout 帧只到 app，进程内无钩子）                             |
| respondUI 注入缺 `answers` 的回答时，wrappedAskUserQuestion 会重新打开对话框      | 不重开：按 rpc-ui parseResponse 语义落定 `undefined`（回答必须是 `{action:"responded", answers}` 才有效）                                             |
| 落定通知（`extension_ui_resolved`）由 CLI 在 stdout 发（timeout/abort/responded） | 桥来源请求由扩展侧在 `__ui` 上 push（四种落定都发）；app 不重复发。上游 1.6.1 的 stdout 原生 UI 请求不发该事件（dist 无此字符串），app 侧保留接收分支 |
| fork 私有类型 `PermissionAction[]` / `PermissionRequest["rememberOptions"]`       | `permissionMeta` 结构照抄、内部类型放宽为 `string[]` / `unknown`（字段名与层级不变）                                                                  |
| app 回答透传整包（CLI 自行解析）                                                  | 桥回答落定时只提取 `{action, answers, annotations}`（rpc-ui parseResponse 语义），不透传 `__call/id/invokeId` 等 wire 字段                            |

fork 的 `askUserQuestion` 超时 / signal 语义原样保留：`signal.aborted` 在入口
直接 `undefined`（不发请求）；中途 abort → `undefined` + resolved(aborted)；
`timeout` 非法值（非数字 / NaN / ≤0）回退 60s；超时 → `undefined` +
resolved(timeout)。

## createCompatApi(pi, ctx?, extensionName?)

返回 `CompatApi = ExtensionAPI & ForkExtras`（交叉类型对象，不是 Proxy）。
上游成员原样转发；fork 私有成员：

| 成员                      | 语义                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `registerChannel(name)`   | 桥上注册原始 channel（fork ChannelManager.registerOrReplace 语义）                                       |
| `createTypedChannel(raw)` | fork channel-factory 原样搬运                                                                            |
| `cwdDataDir` 等 4 个目录  | fork ctx 的懒 getter 语义：每次访问从"当前 ctx"重算；ctx 由包装过的 `on` 在每次事件分发时刷新            |
| `callLLM(options)`        | 无 tools：`ctx.modelRegistry.streamSimple`（上游 docs/extensions.md "Streaming model calls" 受支持方式） |
| `callLLMSafe(options)`    | 行为与 callLLM 一致（上游没有 fork 的 ctx 过期检查语义；名字保留以兼容 fork 源码）                       |
| `on(event, handler)`      | fork 事件名映射（见下表）+ ctx 刷新；上游事件名原样透传                                                  |

`CallLLMOptions` / `CallLLMContentBlock` 与 fork `extensions/types.ts` 的声明一致；
返回 `Promise<string>`（assistant 文本块按 `\n` join，与 fork 一致）。
reasoning 按 `ctx.thinkingLevel`（`"off"` 时不传）。

**callLLM 带 tools：not supported yet。** 上游 1.6.1 没有受支持的进程内临时
agent 循环构造方式：`ctx.executeTool` 只在工具 execute 内可用；官方 subagent
示例（examples/extensions/subagent）是另起一个 pi 进程。兼容层对非空 `tools`
显式抛 `not supported yet` 错误，不硬凑。需要带工具子调用的扩展，迁移时改成
subagent 进程模式或拆成无工具调用。

### 数据目录（与 fork 逐字节兼容）

`storage.ts` 搬运 fork `src/core/storage.ts` + `src/config.ts` 的
`findCanonicalGitRoot`（worktree 感知）。`getAgentDir()` =
`PI_CODING_AGENT_DIR ?? ~/.pi/agent`。基准值（单测钉死）：

- `encodeProjectPath("/Users/xuyingzhou/Project/temporary/pi-agent-chat")` → `2a2dde5a--pi-agent-chat`
- `encodeProjectPath("/Users/xuyingzhou/Project/study-web/猴子")` → `e8ee7279--__`
- `encodeProjectPath("/tmp/x")` → `ff28930c--x`
- `encodeProjectPath("/a/b/c")` → `1c76b10e--c`
- `encodeProjectPath("/Users/xuyingzhou/Project/temporary/pi-mono-fork")` → `cedd5402--pi-mono-fork`
- projectDataDir → `<AGENT_DIR>/project-data/<encoded>/<扩展名>`
- cwdDataDir → `<AGENT_DIR>/cwd-data/<encoded>/<扩展名>`（注意：按**字面 cwd**
  编码，不做 git root 归一，与 fork 一致）
- globalDataDir → `<AGENT_DIR>/extensions-data/<扩展名>`
- sessionDataDir → `<sessionDir>/data/<sessionId>/<扩展名>`

## 事件名对照表（fork → 上游 1.6.1）

fork 扩展（23 个）实际用到的 `pi.on(...)` 事件名 × 上游 41 个事件：

| fork 事件名                     | 上游 1.6.1                                                                                                | 说明                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `session_start`                 | 同名透传                                                                                                  |                                                                                                                                |
| `context`                       | 同名透传                                                                                                  | fork 的 `preparation` 形状与上游不同，按上游形状消费                                                                           |
| `session_shutdown`              | 同名透传                                                                                                  |                                                                                                                                |
| `agent_start` / `agent_end`     | 同名透传                                                                                                  | fork `agent_end` 带 `messages`/`willRetry`；上游没有，按上游形状消费                                                           |
| `tool_result`                   | 同名透传                                                                                                  | 结果形状有漂移（上游 structuredContent 等），按上游形状消费                                                                    |
| `turn_start` / `turn_end`       | 同名透传                                                                                                  |                                                                                                                                |
| `session_compact`               | 同名透传                                                                                                  |                                                                                                                                |
| `session_before_compact`        | 同名透传                                                                                                  | 上游也有 `preparation`；字段细节有漂移                                                                                         |
| `session_tree`                  | 同名透传                                                                                                  | **上游 1.6.1 原生有 `session_tree`**（没有叫 `tree` 的事件）；fork 的 `skipFiles`/`preview` 字段上游没有，读到的会是 undefined |
| `tool_call`                     | 同名透传                                                                                                  |                                                                                                                                |
| `before_agent_start`            | 同名透传                                                                                                  |                                                                                                                                |
| `tool_execution_start`          | 同名透传                                                                                                  | 上游没有 `timestamp` 字段                                                                                                      |
| `tool_execution_end`            | 同名透传                                                                                                  | 上游 `durationMs` 可选                                                                                                         |
| `resources_discover`            | 同名透传                                                                                                  |                                                                                                                                |
| `message_start` / `message_end` | 同名透传                                                                                                  |                                                                                                                                |
| `input`                         | 同名透传                                                                                                  |                                                                                                                                |
| `after_provider_response`       | 同名透传                                                                                                  |                                                                                                                                |
| `entries_invalidated`           | **无等价物 → no-op + 告警一次**                                                                           | fork 删除/分段摘要后的上下文失效通知；上游没有                                                                                 |
| `permission_request`            | `api.on` 仍是 no-op + 告警一次；真正的通路是 `_compat/permissions` 的跨扩展注册表（见「权限运行时」一节） | fork 权限运行时的请求回调；上游没有这个事件，改由权限扩展在弹审批卡之前派发                                                    |
| `ui`                            | 由兼容层 UI hub 承接                                                                                      | fork 远程 UI 事件（askUserQuestion 等）；兼容层派发 fork 形状 UIEvent，处理器可用 ctx.respondUI 注入回答（见「UI 机制」一节）  |

（fork 的 `test_event` 只出现在 fork 自己的测试代码里，不在映射表内；未知事件名
一律 no-op + 告警一次。）

**上游新增、fork 没有的事件（`agent_settled`、`agent_before_settle` 等）同样算"未知"**：
经 `api.on` 注册会被静默丢弃（run-resume 的单测实测，收尾条目永远写不下去）。要监听
这类事件就注册上游原生 `pi.on(event, handler)`——handler 拿到的是上游原形的 ctx
（`ctx.sessionManager` 等可直接用），只是不再享受 fork 形状的 ctx 与事件名映射。

## 与 fork 的其它差异（迁移时核对）

| fork API                                                                                              | 上游 1.6.1 状况                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi.appendEntry(customType, data)`                                                                    | 签名一致，直接转发                                                                                                                                                                                                                                                   |
| `pi.sendMessage(message, options?)`                                                                   | 上游多 `triggerTurn`/`deliverAs` 选项；fork 调用形态兼容                                                                                                                                                                                                             |
| `pi.registerTool(tool)`                                                                               | 上游要求 `tool.parameters` 是对象 schema（typebox `Type.Object`）；fork 的注册形态需核对                                                                                                                                                                             |
| `ctx.ui.*`（notify/select/confirm…）                                                                  | 上游有 `ctx.ui`，方法集有差异；`ctx.ui.custom` 是上游新增；fork 的 `askUserQuestion` 经 forkCtx 补回（见「UI 机制」一节）                                                                                                                                            |
| `ctx.fs` / `ctx.fileSnapshotManager` / `ctx.permissions` / `ctx.permissionMode` / `ctx.sessionSignal` | 上游没有；迁移时需要替身或剔除（`ctx.respondUI` 已由 forkCtx 补回）                                                                                                                                                                                                  |
| `ctx.getSettings()`                                                                                   | 上游在 `pi.getSettings()`（ExtensionAPI 成员），不在 ctx 上                                                                                                                                                                                                          |
| `ctx.extensionName` / `ctx.projectRoot`                                                               | 上游没有；用 `createCompatApi` 的 `extensionName` 参数与 `storage.resolveProjectIdentity`                                                                                                                                                                            |
| `pi.background(fn)`                                                                                   | **兼容层补齐（ext-b3 起，`ForkExtras.background`）**：fork 语义是每次调用新建 AbortController、立即执行 fn、返回 `{id, signal, promise, cancel}`（cancel 调 abort，无 runtime 登记，fire-and-forget，见 fork loader.ts）。实现无模块级状态，对 jiti 复制多份天然安全 |
| `pi.set/getToolOperationsProvider()`                                                                  | **兼容层补齐（ext-b3 起）**：fork 由 sandbox/remote 运行时注入；上游没有注入方，生产恒 undefined（`bash-ext` 走本地 spawn 分支）。存储挂 globalThis（runtime 级唯一）；测试注入用 `setToolOperationsProviderForTests`（testing 工具包 cleanup 会重置）               |
| `@dyyz1993/pi-tui` 的 `Text`                                                                          | 改 import `@earendil-works/pi-tui`（上游同名字段，组件 API 有版本漂移需逐个核对）                                                                                                                                                                                    |
| `typebox` 的 `Type`                                                                                   | 上游官方支持 `import { Type } from "typebox"`（也经 `@earendil-works/pi-ai` 转口）                                                                                                                                                                                   |
| `defineTool` / `wrapRegisteredTool` 等                                                                | 上游 `@earendil-works/pi-coding-agent` 根入口同名导出                                                                                                                                                                                                                |

## 进程清理注意（app 侧）

- 上游 CLI 启动后把进程名改成 `pi`：`pgrep -f cli.js` 找不到。清理只能用 spawn 时
  记下的 PID（`UpstreamRpcClient.getProcessSnapshot().pid`）。
- 卡死的扩展进程会忽略 SIGTERM：`stop()` 已有 SIGTERM → 2s → SIGKILL 兜底；
  自写驱动脚本必须结尾 `process.exit`，并按 PID + SIGKILL 兜底清理。
- CLI **异常**死亡后它留下的进程（上游给每条命令 `detached: true`，不在 CLI 的进程组里）
  由 app 侧清：CLI 存活期间拍进程树快照记下后代 `{ pid → 启动时间 }`，异常退出后核对
  启动时间再按进程组 SIGKILL（`src/shared/agent/upstream-backend/cli-session.ts`）。
  app 自己 `stop()` 的不清理，后台进程照旧保留；扩展侧不要为此再做一套。

## jiti 副本与进程级单例（多扩展共存语义）

上游 loader 对**每个** `-e` 扩展路径都新建一个 jiti 实例且 `moduleCache: false`
（dist/core/extensions/loader.js 的 `loadExtensionModule`），所以 `_compat` 会
被加载成 N 份模块副本。fork 里 runner 级共享的状态在兼容层是进程级单例，放在
`globalThis` 的 `Symbol.for("pi-agent-chat.compat.shared-state")` 容器里跨副本
共享：一根 fd 3 桥（`bridge.ts`）、一个 UI hub 与 bare ctx（`ui.ts`）——多个
扩展的 `registerChannel` / `ctx.ui.askUserQuestion` / `pi.on("ui")` 落在同一份
状态上（fork 语义）。测试注入/重置函数写同一容器。副作用：`agent.reload` /
switch_session 重新执行扩展工厂时，hub 的 ui 处理器按引用去重（Set），但重新
创建的闭包引用不同会累积（fork 是整个 runner 替换、旧处理器随之消失）；迁移
扩展若在 reload 场景重复注册 ui 处理器，需要自行用返回的退订函数管理。

## 类型检查 / lint

`bunx tsc -p tsconfig.extensions.json`（`npm run typecheck:extensions`）；
`extensions/**` 已在 `eslint.config.mjs` 的 files glob 内，允许直接 import 上游
包根入口（app `src/**` 的"只能经协议模块 import"规则不适用于扩展）。

## 扩展测试工具包（`_compat/testing/`）

`extensions/_compat/testing/index.ts` 是 fork `__shared__/testkit.ts` 的继任者：
让迁移扩展的单测**不启动 CLI 进程**跑通"工厂 → createCompatApi → 事件分发 /
工具执行 / UI 请求 → channel 帧"。放在 `_compat` 下（`_` 目录不会当成扩展、
和被测兼容层同仓同类型检查、后续批次直接复用）。用法：

```ts
import { createExtensionTestRuntime, type ExtensionTestRuntime } from "<rel>/extensions/_compat/testing";

let runtime: ExtensionTestRuntime | undefined;
afterEach(() => runtime?.cleanup());   // 重置桥 / UI hub / warn-once 单例

runtime = createExtensionTestRuntime();
extensionFactory(runtime.pi);          // 扩展内部 createCompatApi(runtime.pi, …)

runtime.llm.responses.push("标题");    // callLLM 假件（streamSimple；errors 队列测失败）
await runtime.emit("turn_end", event, ctx);       // 按上游事件名派发；ctx 自动 forkCtx
await runtime.callTool("preview", params, ctx);   // 直接执行注册工具
await runtime.callCommand("file-time-status");    // 直接执行注册命令
runtime.appendEntry / setSessionName / sendUserMessage / ui.notify …  // 全是 vi.fn
runtime.host!.call("channel", "method", params)   // 宿主侧 call（fork channel.call 语义）
runtime.host!.respondUI(id, answer)               // 对 `__ui` 注入回答
runtime.host!.frames / pushes / channels          // 断言桥帧（hello / push / reply）
runtime.emitUI(forkUiEvent, ctx)                  // 派发 ui 事件给 api.on("ui") 处理器
```

与 fork testkit 的差异：

| fork testkit                          | 本工具包                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 直接 mock `ctx.ui.askUserQuestion`    | `askUserQuestion` 由 forkCtx 挂载不可覆盖；回答走 UI hub 处理器（`getSharedUIHub().onUI`）或 `host.respondUI` |
| 直接 mock `pi.callLLM`                | `runtime.llm.responses` 文本队列（`errors` 队列测失败）；调用记录在 `runtime.llm.calls`                       |
| `runtime.handlers` 按 fork 事件名派发 | 按上游事件名派发（compat `on` 映射后的名字；fork-only 事件是 no-op 派发不到）                                 |
| `emitUI` 直接调处理器                 | 经 `CompatUIHub.emitUIEventForTests`（兼容层只有 askUserQuestion 自然产生 ui 事件）                           |
| 无桥                                  | 内存桥默认开启（`bridge: false` 也注入"恒不可用"单例——绝不探测真实 fd 3，vitest worker 持有它，碰了会挂死）   |
| fork 事件名 / fork 形状断言           | 上游事件名；事件 ctx 是 fork 形状（compat 包装）                                                              |

注意：用 `vi.resetModules()` 重载扩展模块图时（MESSAGE_BRIDGE_URL 这类模块级
env），extension / `_compat` / `_compat/testing` 三个入口都要**动态重新
import**，否则单例分属新旧两个模块实例（参见
`test/unit/extensions/message-bridge/harness.test.ts` 的 `loadExtensionGraph`）。

## fork 核心 bash 助手（`_compat/bash-core.ts`，ext-b3 起）

上游 1.6.1 的 exports map 只暴露根入口，fork 的 bash 进程助手不在其中
（`getShellConfig` 除外——上游根入口直接有）。`bash-core.ts` 按 fork 源码
逐字节搬运：`killProcessTree` / `trackDetachedChildPid` / `untrackDetachedChildPid`
/ `killTrackedDetachedChildren`（跟踪表挂 globalThis，跨 jiti 副本唯一）/
`getShellEnv`（binDir = `<AGENT_DIR>/bin`，与 fork、上游各自实现同语义）/
`sanitizeBinaryOutput` / `waitForChildProcess` / `spawnManagedProcess` /
`OutputCollector`（truncateTail/DEFAULT_MAX_BYTES 用上游根入口的）。fork 的
`spawnProcess`/`cross-spawn` 未搬运：fork 的 `spawnManagedProcess` 本来就直接
用 node spawn。

## channel 名对账（ext-b3）

扩展按真实名字注册 channel：`extensions/bash-ext` 注册 `bash`
（`contract.ts` 的 `BASH_CHANNEL_NAME`），`extensions/pi-hooks` 注册 `hooks`。
`bash-ext` / `hooks-engine` 是 ion 时代 app 侧的别名，不是任何运行时存在的
channel 名，各处口径如下：

- `src/shared/constants/channel-methods.ts` 的 `CHANNEL_METHOD_MAP` 与
  `scripts/pi-contract/read-only-channel-probes.json` 只用真实名（`bash` /
  `hooks`）；守卫测试 `pi-contract-baseline.test.ts` 会在这两个旧别名回到表里
  或夹具里时变红；
- `src/shared/agent/ion-backend/capability.ts` 的 `CHANNEL_EXTENSION_REQUIREMENTS`
  是 ion 后端自己的表，保留 `bash-ext` 别名（ion 后端不改）；
- `src/shared/agent/upstream-backend/upstream-capability.ts` 以 ion 表为底，
  经 `UPSTREAM_CHANNEL_ALIASES` 把旧别名换成真实名后才生成 upstream 能力表，
  所以 upstream 能力表里不会出现永远"未注册"的假条目；
- `todo` channel 只有事件推送没有方法，不在静态清单里，
  `upstreamBridgeCapabilities` 会把 hello 注册的清单外 channel（todo 等）如实
  追加为 available。

## 权限运行时（`_compat/permissions/` + `extensions/permissions`）

fork 的权限运行时（"权限档位" + "工具调用审批"）在上游的还原，分三层：

```
extensions/_compat/permissions/     ← fork src/core/permissions 的搬运（纯逻辑，无 CLI 依赖）
  runtime.ts / profiles.ts / provider.ts / types.ts / store.ts
  patterns.ts / command-patterns.ts / path-patterns.ts / helpers.ts
  providers/（tool-gate / stored-decision / pi-hooks / auto-approver /
             path-access / dangerous-command / readonly）
  ask-permission.ts                 ← fork src/core/ask-permission.ts（ask → UI + 记住）
  path-permission-store.ts          ← fork src/core/path-permission-store.ts（fork 里也是
                                       无调用方的 API 面；app 的 pi-agent-paths.ts 仍登记
                                       <agentDir>/projects/<key>/path-permissions.json）
  project-settings-host.ts          ← PermissionStore 宿主的兼容层实现（读写
                                       <PROJECT_SHARED_DIR>/settings.json 的 permissions.rules）
  provider-registry.ts              ← 跨扩展提供方注册表（globalThis 单例）
  path-boundary.ts                  ← fork agent-session _checkPathBoundary 的参数化移植
extensions/permissions/             ← 扩展本体
  index.ts                          tool_call 处理器 + __app 控制通道 + fail-safe 兜底
  engine.ts                         两阶段评估 + 决定应用（fork _evaluateToolPermission 语义）
  mode-state.ts                     档位状态（fork _permissionMode 语义：进程内存、默认 normal）
extensions/auto-approver/           ← auto-approver 提供方的注册入口扩展
```

### 架构

- 上游没有权限 API；扩展用官方 `tool_call` 事件拦截（docs/extensions.md）：
  处理器可 async（runner 会 await）、可**就地改写 `event.input`**（真实执行
  采纳改写，集成测试有探针实证）、返回 `{block:true, reason?}` 拦截、处理器
  抛错时工具被拦截（"tool_call errors block the tool (fail-safe)"）。
- 两阶段语义照搬 fork：pre 提供方（defaultDecision=pass）→ 应用决定（deny
  → block；ask → 询问后递归；mutate → 原位替换 input 后继续）→ pre 为
  allow 直接放行（跳过 post）；post 提供方（defaultDecision 缺省 allow）→
  应用决定。放行后跑路径边界（fork beforeToolCall 的第二段）。
- "ask" 经兼容层 UI hub 发 fork 形状的 `extension_ui_request`
  （`permissionMeta.type = "permission_runtime"` / `"path_boundary"`，字段与
  fork ask-permission 输出逐字段一致），app 的审批卡片无差别消费；"记住"
  写 PermissionStore → 项目 settings（见下），超时/abort 按 fork 落定
  （undefined → deny，fail-closed）。
- 档位：`normal` / `autopilot` / `readonly` / `yolo` + 旧别名（`auto` /
  `acceptEdits` / `dontAsk` / `always-allow` / `always-deny`），提供方链照
  fork profiles.ts。档位是**进程内存态、默认 `normal`**（fork 事实：
  `_permissionMode` 不落盘、会话恢复不读回，只有 Agent frontmatter 播种；
  上游后端还没有 Agent 能力，frontmatter 播种未实现）。存取走 `__app` 控制
  channel（见下）。

### `__app` 保留控制 channel

与 `__ui` 同样的保留机制（`RESERVED_BRIDGE_CHANNELS`，不进能力表）。由权限
扩展注册，方法（fork RPC 语义；以后其它 fork-only 控制 RPC 继续挂这里）：

| 方法                  | 参数       | 返回                                                                                    |
| --------------------- | ---------- | --------------------------------------------------------------------------------------- |
| `get_permission_mode` | —          | `{ ok: true, mode }`                                                                    |
| `set_permission_mode` | `{ mode }` | `{ ok: true, mode }`（归一化后）；非法值 `{ ok: false, error }`（fork rpc-mode 同文案） |

app 侧消费：`UpstreamRpcClient.setPermissionMode(mode)`（bridge call，成功后
刷新本地档位缓存）；`getState()` 把缓存/桥查询到的档位合并进
`state.permissionMode`（fork RPC `get_state` 的形状；扩展未加载时字段保持
省略，`setPermissionMode` 保持显式 not implemented——缺口可见，不静默降级）。

### "记住"的存储（与 fork 同文件同格式）

- fork 的 remember 规则由 `PermissionStore` 写**项目共享设置**
  `<PROJECT_SHARED_DIR>/settings.json`（即 `<cwd>/.pi/settings.json`）的
  `permissions.rules`；项目不受信任时降级为会话内存规则（ask-permission 按
  "Project is not trusted; refusing to write project settings" 文案降级）。
  兼容层 `project-settings-host.ts` 做同一件事：上游 SettingsManager 没有开放
  任意字段写入口（markProjectModified 私有），这里直接 read-modify-write
  settings.json（保留其它键；上游设置加载容忍未知键、写路径只在 modified
  字段上合并，`permissions` 不会被清掉）。信任状态来自上游
  `ctx.isProjectTrusted()`。老数据（fork 写的 `permissions.rules`）直接可用。
- `<agentDir>/projects/<projectKey>/path-permissions.json` 是 fork
  `PathPermissionStore` 的文件；fork 里它同样没有任何调用方（remember 实际
  走 PermissionStore）。搬运保留该 API 与文件格式（app 侧路径登记未变），
  权限运行时本身不写它。

### 提供方链的最终形态（与 fork 的差异表）

| 项                                                                                     | fork                                                                                                                                                                              | 上游化实现                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内置提供方（tool-gate / readonly / stored-decision / path-access / dangerous-command） | core 内置，switch 装配                                                                                                                                                            | `_compat/permissions/providers` 逐字节搬运，engine 同款 switch 装配                                                                                                                                                                                                                                                                                           |
| `auto-approver`                                                                        | builtin case 恒装配内置实现（`pi.permissions.registerProvider` 实际是死入口；禁用扩展**不影响链**）                                                                               | 注册表驱动：auto-approver 扩展注册，扩展禁用（未加载）时环节跳过。这是按任务要求做的行为修正                                                                                                                                                                                                                                                                  |
| `pi-hooks`（PreToolUse 钩子）                                                          | fork 的 pi-hooks 扩展**从不**注册提供方（`pi.permissions.registerProvider` 全仓无调用方）：PreToolUse 走普通的 `tool_call` 事件处理器；链里的 `pi-hooks` 环节因注册表为空而不装配 | 同 fork：`extensions/pi-hooks` 用 `api.on("tool_call")` 跑 PreToolUse；`createPiHooksProvider` + 提供方注册表保留给需要的扩展，未注册时环节跳过                                                                                                                                                                                                               |
| 自定义 providerId                                                                      | `runner.getPermissionProvider(id)`                                                                                                                                                | 同一个注册表（`getPermissionProviderById`）                                                                                                                                                                                                                                                                                                                   |
| `file-time-guard`                                                                      | case 返回 undefined（扩展自己用 tool_call 拦截）                                                                                                                                  | 同 fork（`extensions/file-time-guard` 已迁移，链里不装配——无双重处理）                                                                                                                                                                                                                                                                                        |
| `ctx.agent`（Agent frontmatter 的 tools/disallowedTools/paths）                        | 由当前 Agent 配置填充                                                                                                                                                             | 上游后端无 Agent 切换能力，不填充——tool-gate / path-access 对未声明恒 pass（fork 语义：未声明不拦截）                                                                                                                                                                                                                                                         |
| `emitPermissionRequest`（fork `permission_request` 事件回调）                          | runner 有处理器时提供（pi-hooks 总是注册处理器 → 总是提供）                                                                                                                       | 跨扩展注册表 `permission-request-registry.ts`：pi-hooks 注册处理器，引擎在 `hasPermissionRequestHandlers()` 为真时提供——语义同 fork（第一个返回 allow/deny 的处理器胜出；处理器抛错只记错、继续问下一个）。注意 fork 的 pi-hooks 处理器只在钩子阻断时返回 deny，其余返回 undefined，所以 `PermissionRequest` 钩子**只能否决，不能自动放行**（审批卡照常弹出） |
| 档位审计                                                                               | `set_permission_mode` 往会话 JSONL 追加 `approval_mode_changed` system_event                                                                                                      | 不写（上游 appendEntry 是 custom 条目会冒 custom_entry 事件到前端）；档位以 `__app` 查询为准                                                                                                                                                                                                                                                                  |
| 档位持久化                                                                             | 进程内存，重启回 normal                                                                                                                                                           | 同 fork（globalThis 共享，跨 jiti 副本/扩展工厂重执行）                                                                                                                                                                                                                                                                                                       |
| settings 写锁                                                                          | SettingsManager 文件锁                                                                                                                                                            | 直写（记住操作频率极低；README 上文已记）                                                                                                                                                                                                                                                                                                                     |

### PermissionRequest 钩子怎么接进权限运行时（fork `permission_request` 事件）

上游没有 `permission_request` 事件，`api.on("permission_request", …)` 只是 no-op。
真正的通路是跨扩展注册表 `_compat/permissions/permission-request-registry.ts`
（globalThis 单例，跨 jiti 副本共享）：

```ts
// extensions/pi-hooks/index.ts
const unregister = registerPermissionRequestHandler(async (event) => {
  // event: { toolName?, toolCallId, input, request, ... }（fork PermissionRequestEvent 形状）
  const result = await processHookEvent(
    "PermissionRequest",
    { toolName: event.toolName ?? "", input: event.input, toolCallId: event.toolCallId },
    lastHookCtx,
  );
  if (result?.block) return { decision: "deny", message: result.reason };
  return undefined; // 不否决 → 审批卡照常弹出
});
// session_shutdown 时 unregister()：reload 会重跑扩展工厂，不撤会重复派发
```

权限扩展的引擎（`extensions/permissions/engine.ts` 的 `askForRequest`）在弹审批卡
之前先 `emitPermissionRequest(event)`；其它扩展想对权限请求表态也走同一个注册表。

### 测试

- 单元：`test/unit/extensions/permissions/`（fork 测试移植 + engine/扩展接线/
  mode-state/注册表用例；工具包 + 内存桥，不碰真实 fd 3）。
- 真实 CLI 集成：`test/integration/extensions/permissions/upstream-permissions-live.test.ts`
  （审批/拒绝/记住/yolo/readonly/setPermissionMode/输入改写探针/fail-safe 探针/
  能力表/进程清理）。

## 宿主面（`extensions/_host` + 保留 channel `__host`）

fork 独有 RPC 命令（设置/扩展/技能/工具/Agent 面板、树导航 + 文件回滚、快照
diff、系统事件等）在上游的还原：`extensions/_host`（内部扩展，`_` 目录不参与
扩展发现，由 `agent-runtime-config.discoverExtensionPaths` 显式追加）经保留
控制通道 `__host`（`RESERVED_BRIDGE_CHANNELS` 登记，不进能力表）按 `__call`
方法名分发，回包 `{ ok, data?, invokeId }`（void 成功不带 data，与 fork 的
无数据成功同形）；错误 `{ ok: false, error, invokeId }`，error 文案与 fork
rpc-mode 的 `error(id, command, message)` 一致，app 侧 `UpstreamRpcClient.callHost`
转成 throw（与上游 RPC 失败路径同型）。未知方法回结构化拒绝
（`Unknown __host method`，比 fork channel 的"不回包等超时"更快失败，与
fork RPC 对未知命令回 error 同语义）。

命令上下文（`ctx.navigateTree` / `ctx.reload` 只在 `ExtensionCommandContext`
上）：扩展注册内部命令 `__host_bootstrap` 捕获命令 ctx；app 侧见 reply 的
`ctxMissing` 标记时经上游 RPC `prompt "/__host_bootstrap"` 自动引导后重试
（命令处理器不做任何事，不触发模型回合）。`reload()` 之后通道经 hello 重新
注册，适配器重新引导一次。

fork 语义还原要点（详见扩展头注释与 `extensions/_host/agents.ts`）：

- `navigate_tree`：fork 的新叶子计算（user/custom_message 目标跳过 custom
  祖先链）、"会移除全部 user 消息"保护与 `editorText` 提取都照搬；文件回滚由
  file-snapshot 的 `session_tree` 处理器承担，`skipFiles` 经
  `_compat/host-navigation` 的全进程标志（上游 `SessionTreeEvent` 没有该字段）
  arm → 消费（读后即清）。
- `set_settings`/`get_settings`：文件级 read-modify-write（全局
  `<agentDir>/settings.json`、项目 `<cwd>/.pi/settings.json`），项目写入过
  `ctx.isProjectTrusted()` 信任门（fork 同文案拒绝，不静默降级）。
- Agent 发现（get_agents/get_agent_detail/get_agents_files）：fork
  agent-types 的三个 builtin + 用户/项目 `.pi/agents/*.md` frontmatter 解析
  （fork 同优先级合并）；fork 切换运行时（系统提示词重建、agent_change 条目）
  上游没有等价物，`switch_agent` 保持显式 not implemented。
- MCP：上游扩展 API 看不到连接状态，`get_mcp_servers` 从已注册工具
  （`mcp__<server>__<tool>`）+ 设置的 mcp.servers 配置合成（status/scope/
  disabled 近似）；toggle/restart 无上游入口，保持 not implemented。

对账工具：`scripts/pi-contract/probe-host-rpc.mjs`（fork / upstream+`__host`
两个运行时各跑一次，输出形状摘要并逐命令对比；夹具
`test/fixtures/extensions/host/fork-shapes.json`）。真实 CLI 集成测试：
`test/integration/extensions/host/upstream-host-live.test.ts`。

## 插件 UI 面板（`_compat/ui-panels.ts` + 保留 channel `__panels`，2026-12-02 第 4 期 PR-H）

扩展声明一个面板（HTML），app 在工作区「+」菜单里列出来、画成一个页签，面板在
`sandbox="allow-scripts allow-forms"`（**没有** allow-same-origin）的 iframe 里跑；面板里的脚本只能经
postMessage 调扩展注册的方法、收扩展推的事件。写法见 `.pi/skills/pi-extension-authoring/SKILL.md`，
模板 `extensions/_template/`。

- **声明**：`registerUiPanel({ extension, id, title, icon?, html }, handlers)` → `{ emit(data), unregister() }`。
  同名（`extension:id`）替换 = reload / 会话切换重跑工厂时想要的语义。注册表挂 globalThis（jiti 副本不共享模块状态）。
- **仓库外的扩展**：模块一加载就把 `registerUiPanel` 装到 `globalThis.__piAgentChat`（`_host` 每个进程都
  import `_compat/index`，且 `-e` 的扩展先于上游发现的用户扩展加载，所以用户扩展的工厂跑的时候它一定在）。
  app 还给本地 CLI 传 `PI_AGENT_CHAT_EXTENSIONS_DIR`（`_compat` 所在目录），要 import 别的也能 `await import(...)`。
- **保留 channel `__panels`**（不进能力表；app 侧常量 `PANELS_BRIDGE_CHANNEL`，方法清单 `channel-methods.ts`）：
  - app → 扩展 `{ __call:"list" }` → `{ panels:[{ extension,id,title,icon?,html }], invokeId }`
  - app → 扩展 `{ __call:"call", panelId, method, params, sessionId }` → `{ ok:true, result }` | `{ ok:false, error }`
    （**一定回包**：处理器抛错也是 ok:false——面板在等回包，沉默就是一直转圈；这和 `ServerChannel` 的"抛错只打日志"不同）
  - 扩展 → app `{ type:"event", panelId, data }`（push 帧）→ app 广播 `ui-panels.event`
- **app 侧**：RPC `ui-panels.list` / `ui-panels.call`（`src/shared/handlers/ui-panels.ts`：agent 没起 = 没面板；
  调用 5 s 超时、最长 30 s）、事件 `ui-panels.event`、前端 `stores/use-ui-panels-store.ts`、
  `components/workspace/PluginPanelFrame.tsx`、运行时注入 `lib/plugin-panel-runtime.ts`（`window.piPanel`：
  `call` / `onEvent` / `onReady` / `context`）。
- **安全边界**：面板拿不到页面的 DOM / localStorage / token（沙箱 + 父窗口只认 `event.source` 是这个 iframe、
  带 `pi-panel:1` 标记的消息）；它能做的 = handlers 里有的方法。**别把危险能力原样暴露成方法**。
- 测试：`test/unit/extensions/ui-panels.test.ts`（内存桥上的 list / call / event / 替换 / globalThis）、
  `test/unit/lib/plugin-panel-runtime.test.ts`、`test/unit/components/workspace-plugin-panels.test.tsx`、
  验收 `e2e/acceptance/plugin-panels.spec.ts`（用户扩展形态：隔离 agent 目录 `extensions/` 下、上游发现、
  经 `globalThis.__piAgentChat` 声明；断言面板碰不到父窗口 / localStorage）。

## 文件快照存储（`_compat/file-store/`，2026-11-28 起有保留策略）

`internal-git.ts` / `file-snapshot-manager.ts` / `registry.ts` 是 fork 核心逐字节搬来的
内容寻址对象库 + 快照管理器；存储格式（fnv1a-32 哈希、`path\0hash` 树序列化、
`objects/` + `metadata/` 布局）没有变，fork 写下的对象照样能读。有三处有意偏离：

1. **`gc / pruneOldObjects / enforceLimit` 是真正的标记-清除**：只有活跃集合能到达的
   对象受保护（外加 `minKeepMs` 之内刚写入的）。fork 的实现把所有树都当成受保护，
   等于什么都清不掉。**所以活跃集合必须由 `retention.ts` 从全部会话文件里按策略算**
   ——同一个项目 store 被多个 worktree 的会话桶共用，拿"当前会话的树"或"某个会话
   目录里出现过的哈希"去调 gc 会误删别的会话的快照。
2. **压缩**：不小于 `compressMinBytes` 的新对象以 gzip 落盘（`<hash>.gz`），读取时
   明文 / `.gz` 都认；`compressExistingObjects()` 把存量明文就地压一遍。fork 时代的
   运行时只认不带后缀的明文对象，看不到 `.gz`（读不到，不会读出乱码）。
3. **fork 在创建 manager 时的 `enforceLimit(100MB, activeTreeHashes)` 不再接**（理由同 1）。

`retention.ts` 是保留策略：全局 `settings.json` 的 `fileStore` 键（缺省值、每个键的
含义、什么快照会留见 `AGENTS.md`「file-store 体积控制」）。入口：
`runFileStoreMaintenance({ agentDir, projectHashes?, protect?, policy?, dryRun?, force? })`
——扫会话 → 目录层面（空壳 / 项目目录已不在 / 久未使用 / 总量上限；目录层面优先，
久未使用的项目即使会话还引用着旧快照也整个删）→ 项目级 gc + 上限淘汰 + 压缩。
`extensions/file-snapshot` 在 `session_start` 后台调用（节流）；离线入口是
`scripts/file-store-maintain.mjs`。
