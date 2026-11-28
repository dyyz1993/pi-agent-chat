# remote-ssh 迁移说明（fork → 上游原装 pi 1.6.1）

- fork：`pi-momo-fork` 标签 `fork-final-0.78.14` 的 `extensions/remote-ssh/`
- 上游：`@earendil-works/pi-coding-agent` 1.6.1（本仓 `extensions/remote-ssh/`）
- 运行时背景：这个扩展只在 `ssh-command` 运行时起作用（CLI 跑在本机、工具执行走 SSH）；
  `remote-agent-child` 运行时（CLI 跑在远端）不需要它。两种运行时在 app 侧的接法见
  `AGENTS.md`「Remote runtime 架构参考」与 `docs/workflows/ssh-remote-runtime.md`。

## 入口改动

| fork 写法                                                           | 上游化写法                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `createTypedChannel` / `ToolOperationsProvider` 来自 fork 包        | `createTypedChannel` 来自 `_compat`；`ToolOperationsProvider` 类型在本目录声明 |
| `pi.registerChannel("remote-ssh")`                                  | `api.registerChannel("remote-ssh")`（fd 3 桥，经 `createCompatApi`）           |
| `pi.getToolOperationsProvider()` / `pi.setToolOperationsProvider()` | `_compat` 的 globalThis 槽（bash-ext 的 provider 分支读同一个槽）              |
| `pi.setName("remote-ssh")`                                          | 移除（上游 `ExtensionAPI` 没有该成员）                                         |

`operations.ts`（SSH 执行、配置读写、smokeTest）与 `contract.ts` 的方法面逐段搬运：
channel `remote-ssh` 的 `getStatus` / `configure` / `disable` / `testConnection` /
`smokeTest` 与事件 `status` 的形状和 fork 契约一致（契约捕获里
`remote-ssh.getStatus` 的 `dataShape {configured:boolean,enabled:boolean}` 双方相同）。

## 非机械改动（为什么）

1. **文件类工具的远端路由换了机制**。fork 由核心在沙箱 / 远程运行时里
   `setToolOperationsProvider(...)`，核心的 read / write / edit / grep / find / bash 都走
   它。上游核心没有这个机制，所以：
   - `read` / `write` / `edit` / `ls` / `find`：用上游**官方工具工厂**
     （`createReadToolDefinition` 等）注入 remote operations 后**同名覆盖**注册——
     上游 `_refreshToolRegistry` 里扩展的同名注册排在内置之后、天然覆盖；schema 与
     返回形状和内置工具逐字节一致，app 的工具卡片无差别。
   - `grep`：上游内置走本机 ripgrep，operations 只留了 `isDirectory`，所以是自定义
     execute（schema 照抄上游 `grepSchema`）。近似点：没有 `.gitignore` 语义、glob 只
     按 basename 尽力匹配、`limit` 是全量读取后裁剪——工具描述里如实声明。
   - `bash`：不改。`bash-ext` 本来就有 provider 分支，扩展启用 / 停用时 set / clear
     兼容层的 provider 槽即可。
   - 停用（disable）：上游 `registerTool` 没有注销，只能再次同名注册**不带 operations
     的官方工厂**（= 内置行为）作为回退。
   - 放弃的方案：上游 SDK 的 `baseToolsOverride`——CLI 子进程边界传不进去。
2. **`PI_RUNTIME_KIND=ssh-command`**：让 `_compat/runtime-policy.ts` 把本机资源加载
   全关（与 fork 的 runtime-policy 同义），app 侧起 ssh-command 运行时只带 app 自带
   扩展。

## 与 fork 行为的差异

- model-proxy（把本机模型认证反向代理给远端）是 fork 核心私有协议，上游没有：
  ssh-command 下远端命令不涉及模型；`remote-agent-child` 的远端 CLI 需要自配
  auth / models（待产品决策，见 `docs/workflows/ssh-remote-runtime.md`）。
- fork 的 `remoteSsh` 单二进制上传不再使用，远端运行时改用
  `src/sandbox/upstream-remote-bootstrap.ts` 的包 bootstrap。

## 测试

- 单测：`test/unit/extensions/remote-ssh/`（index 236 行：channel 方法与形状；
  operations 226 行：SSH 参数拼装、路径映射、smokeTest）。
- 集成：`test/integration/remote/upstream-remote-child-live.test.ts` 用假的 `ssh`
  启动器（`test/integration/remote/fixtures/fake-ssh.cjs`）在本机模拟远端环境，
  真实 CLI + TCP 桥 + 假模型下验证 `configure` 后 read / bash 确实路由到了"远端"。
- **未验证**：真实 SSH 主机（认证、远端 node / OS 差异、网络）。验收步骤见
  `docs/workflows/ssh-remote-runtime.md`。
