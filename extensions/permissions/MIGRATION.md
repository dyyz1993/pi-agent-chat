# permissions 扩展迁移说明（fork → 上游 pi）

来源：pi-momo-fork `packages/coding-agent`，以 git 标签 `fork-final-0.78.14` 为准。
fork 的权限运行时在 core（`src/core/permissions/`、`src/core/ask-permission.ts`、
`src/core/agent-session.ts` 的权限段）；上游原装 pi 没有权限 API，本扩展用官方
`tool_call` 事件拦截还原其行为。纯逻辑搬运在 `extensions/_compat/permissions/`
（逐文件来源标注见各文件头），本目录只保留装配（`engine.ts` / `index.ts` /
`mode-state.ts`）。

## 上游化改动清单

| fork 位置                                                     | 去向 / 改动                                                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beforeToolCall` → `_evaluateToolPermission`（两阶段）        | `api.on("tool_call", ...)` → `engine.evaluateToolCall`（同一两阶段语义；上游对处理器返回 `{block:true, reason}` 拦截、异步处理器会 await、`event.input` 就地改写被真实执行采纳——集成测试有探针实证）                                              |
| `beforeToolCall` → `_checkPathBoundary`                       | `_compat/permissions/path-boundary.ts`（参数化移植），权限放行后跑                                                                                                                                                                                |
| `_applyPermissionDecision`                                    | `engine.applyPermissionDecision`（deny→block / ask→询问后递归 / mutate→`replaceInputInPlace` / allow/pass→放行）                                                                                                                                  |
| `_askPermission`                                              | `askPermission`（搬运）+ 兼容层 UI hub（`ctx.ui.askUserQuestion`，fork 形状 `permissionMeta`；无桥时 undefined → fail-closed deny，与 fork 无 UI 环境一致）                                                                                       |
| `_createToolPermissionProvider`                               | `engine.createToolPermissionProvider`（builtin 同款 switch；`auto-approver`/`pi-hooks` 改从跨扩展注册表取，未注册时环节跳过；`file-time-guard` 同 fork 不装配——它是扩展级 tool_call 拦截，`extensions/file-time-guard` 已迁移，无双重处理）       |
| `_permissionMode`（进程内存、默认 normal）                    | `mode-state.ts`（globalThis 共享，跨 jiti 副本/扩展工厂重执行）；fork 的 `approval_mode_changed` JSONL 审计条目不写（上游 appendEntry 是 custom 条目，会冒 `custom_entry` 事件到前端）                                                            |
| RPC `set_permission_mode` / `get_state.permissionMode`        | 保留控制 channel `__app`（`get/set_permission_mode`）；app 侧 `UpstreamRpcClient.setPermissionMode` / `getState().permissionMode` 消费                                                                                                            |
| runner `hasUI()` → UIContext                                  | 兼容层 UI hub（桥不可用 = 无 UI 环境，同 fork noOpUIContext 的 fail-closed 行为）                                                                                                                                                                 |
| `ctx.isProjectTrusted`（settingsManager）                     | 上游 `ctx.isProjectTrusted()`（合成 ctx 无该成员时按不可信处理，保守方向）                                                                                                                                                                        |
| PermissionStore 宿主（SettingsManager）                       | `_compat/permissions/project-settings-host.ts`：直读/直写 `<cwd>/.pi/settings.json` 的 `permissions.rules`（保留其它键；untrusted 拒写并降级 session 规则，fork 同文案同语义）。上游 SettingsManager 没有开放任意字段写入，且其设置加载容忍未知键 |
| `emitPermissionRequest`（fork `permission_request` 事件回调） | 不提供（上游无等价事件、当前无消费者；fork 无处理器时同样不提供）                                                                                                                                                                                 |

## 与 fork 的行为差异（安全相关，逐条）

1. **auto-approver 的禁用语义**：fork 的 builtin case 恒装配内置
   auto-approver（扩展注册是死入口，禁用扩展不影响链）；本实现注册表驱动，
   扩展禁用时 autopilot 链里没有 auto-approver。这是按迁移要求做的行为修正
   （fork 的禁用行为事实上是坏的）。
2. **Agent 声明缺失**：`ctx.agent`（Agent frontmatter 的
   tools/disallowedTools/paths）上游后端没有 Agent 能力，不填充——tool-gate /
   path-access 对未声明恒 pass（fork 在没有 Agent 声明时同样 pass，但 fork 的
   Agent 能力存在；上游后端补 Agent 切换时需要把声明接回 engine 的 context）。
3. **审计条目**：fork 每次切档位写 `approval_mode_changed` system_event；本
   实现不写（见上表）。档位状态以 `__app` 查询为准。
4. **并行审批**：fork 逐个 preflight；上游并行 preflight 时同一批工具各自走
   链、各自弹审批卡（单元测试有并发用例）。

## 测试

- 单元：`test/unit/extensions/permissions/`（fork 用例移植 + engine/接线/mode
  /注册表）。
- 真实 CLI：`test/integration/extensions/permissions/upstream-permissions-live.test.ts`
  （拒绝→拦截→同意→执行、记住→settings 规则→不再询问、yolo/readonly、
  `setPermissionMode`/`getState`、输入改写探针、fail-safe 探针、能力表、进程
  清理）。关键断言做过坏样本验证（把 deny→block 映射改坏 → deny 与 readonly
  用例变红，改回后全绿）。
