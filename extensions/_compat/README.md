# pi-agent-chat 扩展兼容层（`_compat`）

让写在 pi fork（`@dyyz1993/pi-coding-agent` 0.78）里的扩展尽量原样跑在上游原装
pi（`@earendil-works/pi-coding-agent` 1.6.1）上。本目录**不是扩展**：app 的扩展
发现跳过 `_` 开头的目录（`scanExtensionDir` 的 `isPrivateEntry` 规则），它只作为
普通 TS 模块被扩展 import；app 以 `-ne -e extensions/<name>/index.ts` 显式加载
扩展（`-ne` 关闭默认发现），jiti 直接加载 `.ts`，`_compat` 里的相对导入随之生效。

```
extensions/
  _compat/            ← 本目录（不被加载为扩展）
    bridge.ts         扩展侧 fd3 桥传输（模块级单例）+ 原始 Channel
    channel.ts        fork 的 ServerChannel/ClientChannel/createTypedChannel（原样搬运）
    storage.ts        fork 的扩展数据目录函数（与 fork 逐字节兼容）
    compat.ts         createCompatApi：上游 ExtensionAPI + fork 私有成员
    index.ts          导出（无默认导出，避免被当成扩展）
  <name>/index.ts     迁移后的扩展
```

## 桥协议（fd 3，JSONL）

app spawn 上游 CLI 时多开一根双工管道：`stdio: ["pipe","pipe","pipe","pipe"]`，
子进程侧是 fd 3。桥帧与 RPC stdout 上的上游协议帧完全独立（上游对 fd 3 无感知）。

传输细节：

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
- 同名重复注册：按"替换处理器"处理（上游在 `switch_session` / reload 时可能重新
  执行扩展工厂）——旧 onReceive 处理器清除、pending invoke 拒绝，然后重发 `hello`。
- 处理器抛错：只打日志、不回包 —— 宿主 `call` 按超时结束（fork server-channel
  行为，单测钉住）。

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

| fork 事件名                     | 上游 1.6.1                      | 说明                                                                                                                           |
| ------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `session_start`                 | 同名透传                        |                                                                                                                                |
| `context`                       | 同名透传                        | fork 的 `preparation` 形状与上游不同，按上游形状消费                                                                           |
| `session_shutdown`              | 同名透传                        |                                                                                                                                |
| `agent_start` / `agent_end`     | 同名透传                        | fork `agent_end` 带 `messages`/`willRetry`；上游没有，按上游形状消费                                                           |
| `tool_result`                   | 同名透传                        | 结果形状有漂移（上游 structuredContent 等），按上游形状消费                                                                    |
| `turn_start` / `turn_end`       | 同名透传                        |                                                                                                                                |
| `session_compact`               | 同名透传                        |                                                                                                                                |
| `session_before_compact`        | 同名透传                        | 上游也有 `preparation`；字段细节有漂移                                                                                         |
| `session_tree`                  | 同名透传                        | **上游 1.6.1 原生有 `session_tree`**（没有叫 `tree` 的事件）；fork 的 `skipFiles`/`preview` 字段上游没有，读到的会是 undefined |
| `tool_call`                     | 同名透传                        |                                                                                                                                |
| `before_agent_start`            | 同名透传                        |                                                                                                                                |
| `tool_execution_start`          | 同名透传                        | 上游没有 `timestamp` 字段                                                                                                      |
| `tool_execution_end`            | 同名透传                        | 上游 `durationMs` 可选                                                                                                         |
| `resources_discover`            | 同名透传                        |                                                                                                                                |
| `message_start` / `message_end` | 同名透传                        |                                                                                                                                |
| `input`                         | 同名透传                        |                                                                                                                                |
| `after_provider_response`       | 同名透传                        |                                                                                                                                |
| `entries_invalidated`           | **无等价物 → no-op + 告警一次** | fork 删除/分段摘要后的上下文失效通知；上游没有                                                                                 |
| `permission_request`            | **无等价物 → no-op + 告警一次** | fork 权限运行时的请求回调；上游没有                                                                                            |
| `ui`                            | **无等价物 → no-op + 告警一次** | fork 远程 UI 事件（远程回包 askUserQuestion 等）；上游没有                                                                     |

（fork 的 `test_event` 只出现在 fork 自己的测试代码里，不在映射表内；未知事件名
一律 no-op + 告警一次。）

## 与 fork 的其它差异（迁移时核对）

| fork API                                                                                                                | 上游 1.6.1 状况                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `pi.appendEntry(customType, data)`                                                                                      | 签名一致，直接转发                                                                        |
| `pi.sendMessage(message, options?)`                                                                                     | 上游多 `triggerTurn`/`deliverAs` 选项；fork 调用形态兼容                                  |
| `pi.registerTool(tool)`                                                                                                 | 上游要求 `tool.parameters` 是对象 schema（typebox `Type.Object`）；fork 的注册形态需核对  |
| `ctx.ui.*`（notify/select/confirm…）                                                                                    | 上游有 `ctx.ui`，方法集有差异；`ctx.ui.custom` 是上游新增                                 |
| `ctx.fs` / `ctx.respondUI` / `ctx.fileSnapshotManager` / `ctx.permissions` / `ctx.permissionMode` / `ctx.sessionSignal` | 上游没有；迁移时需要替身或剔除                                                            |
| `ctx.getSettings()`                                                                                                     | 上游在 `pi.getSettings()`（ExtensionAPI 成员），不在 ctx 上                               |
| `ctx.extensionName` / `ctx.projectRoot`                                                                                 | 上游没有；用 `createCompatApi` 的 `extensionName` 参数与 `storage.resolveProjectIdentity` |
| `@dyyz1993/pi-tui` 的 `Text`                                                                                            | 改 import `@earendil-works/pi-tui`（上游同名字段，组件 API 有版本漂移需逐个核对）         |
| `typebox` 的 `Type`                                                                                                     | 上游官方支持 `import { Type } from "typebox"`（也经 `@earendil-works/pi-ai` 转口）        |
| `defineTool` / `wrapRegisteredTool` 等                                                                                  | 上游 `@earendil-works/pi-coding-agent` 根入口同名导出                                     |

## 进程清理注意（app 侧）

- 上游 CLI 启动后把进程名改成 `pi`：`pgrep -f cli.js` 找不到。清理只能用 spawn 时
  记下的 PID（`UpstreamRpcClient.getProcessSnapshot().pid`）。
- 卡死的扩展进程会忽略 SIGTERM：`stop()` 已有 SIGTERM → 2s → SIGKILL 兜底；
  自写驱动脚本必须结尾 `process.exit`，并按 PID + SIGKILL 兜底清理。

## 类型检查 / lint

`bunx tsc -p tsconfig.extensions.json`（`npm run typecheck:extensions`）；
`extensions/**` 已在 `eslint.config.mjs` 的 files glob 内，允许直接 import 上游
包根入口（app `src/**` 的"只能经协议模块 import"规则不适用于扩展）。
