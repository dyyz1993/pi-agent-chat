# SSH Remote Runtime

> 状态（2026-11-29 更新）：两种 SSH 运行时都只存在于**上游后端**——`remote-agent-child`（Standard SSH）与
> `ssh-command`（Quick Sandbox）。fork 时代的沙箱子系统（`SANDBOX_ENABLED` / `SANDBOX_PROVIDER=ssh|sandbox-box|cloudflare|local`、
> `RemoteSshProvider` + 远端 `sandbox-agent.js` 桥、`SandboxRpcClient`、`scripts/remote-bootstrap.sh`、单文件二进制
> remote child）已于 2026-11-29 整体移除，它们从未在上游后端上接通过。
>
> **真实主机验收（2026-11-29，`remote-agent-child`，Intel Mac `ssh xyz-mac`，macOS 13.7.8 / node 22.23.1）：通过。**
> 隔离的本机 app server + `REMOTE_CHILD_ENABLED=true`：首次 `agent.start` 57 s（bootstrap 上传约 50 s，机器负载 50+），
> 之后 2.6~2.7 s；桥 hello 全部到达、通道能力表可用、23 个扩展、12 条命令（含 `/mcp`）。这一轮修掉四个只有真实
> 主机才暴露的问题：① 启动命令被 ssh 拼接后由远端登录 shell 截断（`zsh: command not found: node`）→ 整条命令
> 合成一个按 POSIX 转义的参数（`buildRemoteSshCommandArgs`）；② bootstrap 只带上游包自己的依赖闭包，扩展 import 的
> npm 包没上传（`Cannot find module 'strip-ansi'`）→ 以 `packaging/web-deps.package.json` 为额外的闭包起点；③ 桥连接
> 先到、`data` 监听后挂，hello 帧被丢（通道全部"未加载"）→ 监听侧从连入起缓冲、消费者挂上时回放；④ 远端扩展清单
> 漏了 `_host` / `_multi-compaction`（`__host` 通道不存在）→ 与本地发现共用放行名单。未验证：真实模型回合
> （远端用的是用户自己的 auth，没有替用户花 token）、`ssh-command` 运行时仍只有模拟传输的测试。
>
> **模型回合 + 界面（2026-12-01，同样 xyz-mac，从首页「机器」胶囊发起）：通过。** `e2e/acceptance/session-first-ssh.spec.ts`
> （env 门控，CI 跳过）：远端用专门的 `PI_CODING_AGENT_DIR`（只放一份指向本机假模型的 models.json，假模型绑 LAN），
> 不碰远端用户自己的 auth、零 token。第一次 `agent.start` 48 s（bootstrap）、之后 4 s，远端 CLI 打到假模型、
> 会话镜像回影子目录、状态面板「Connected to xyz-mac」。同时修掉：bootstrap 并发上传没去重（半个包 "Damaged tar
> archive"）、`resolveUpstreamPackageDir` 不认 `.bin/pi` 符号链接、SSH 机器 `agent.start` 撞前端 30 秒超时、
> **每个 Standard SSH 会话都显示「Remote connection lost」且输入框被锁**（`remoteSshGetStatus` 问了远端的 remote-ssh
> 扩展，它只认 ssh-command 配置；现在 remote-agent-child 的状态 / 连接测试由本进程回答）。详见 `AGENTS.md`「会话优先首页」PR-C 一条。

## Runtime Selection

`resolveActiveRuntimeSelection(cwd)`（`src/shared/agent/remote-runtime-selection.ts`）按顺序决定：

1. `REMOTE_CHILD_ENABLED=true` → `remote-agent-child`（来源 env；必须同时有 `REMOTE_SSH_TARGET` 和
   `REMOTE_CHILD_PROJECT_PATH` 或 `REMOTE_PROJECT_PATH`，否则启动即抛错）。
2. cwd 不是已登记的 SSH 远程项目 → `local`。
3. 远程项目的 `sshRuntimeKind === "ssh-command"` → `ssh-command`：CLI 在本机，read / write / edit / ls / find
   经 `extensions/remote-ssh` 同名覆盖代理到远端，`PI_RUNTIME_KIND=ssh-command` 让本机资源加载全关。
4. 否则 → `remote-agent-child`（来源远程项目记录：host / sshArgs / remotePath / shell）。

## remote-agent-child

```text
pi-agent-chat local server
  -> UpstreamRpcClient（remoteSsh 传输）
  -> ssh <target> '<shell> -c <launch>'        # 一个参数；启动命令模板：upstream-remote-launch.ts
  -> 远端 node <cli> --mode rpc -e <extensions>...   # 不传 -ne：远端 runtime 自己发现它的用户扩展 / 包 / 项目级扩展
  <- ssh -R 反向转发把远端桥接回本机 TCP 桥监听（upstream-bridge-listener.ts）
```

启动前的远端 bootstrap（`src/sandbox/upstream-remote-bootstrap.ts`）：把上游 CLI 包 + 依赖闭包 + 本仓 `extensions/`
打包上传到 `<REMOTE_CHILD_REMOTE_RUNTIME_DIR>/children/upstream-<sha>/`，并校验远端 node >= 22.19。
远端不需要全局 `pi` 命令。上游后端没有 fork 的 model-proxy 反代认证：远端 agent dir 要自配 auth / models。

| 环境变量                                                   | 作用                                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `REMOTE_CHILD_ENABLED`                                     | `true` 时所有会话走 remote-agent-child（来源 env）                             |
| `REMOTE_SSH_TARGET` / `REMOTE_SSH_PORT` / `REMOTE_SSH_KEY` | SSH 目标（支持 `~/.ssh/config` Host）                                          |
| `REMOTE_CHILD_PROJECT_PATH`                                | 远端项目目录；缺省回落 `REMOTE_PROJECT_PATH`                                   |
| `REMOTE_CHILD_SHELL`                                       | 远端 shell 包装；缺省回落 `REMOTE_SHELL`，再缺省 `sh -lc`                      |
| `REMOTE_AGENT_DIR`                                         | 远端 runtime 根的父目录；`REMOTE_CHILD_REMOTE_RUNTIME_DIR` 缺省为 `<它>/child` |
| `REMOTE_PI_AGENT_DIR`                                      | 远端 `PI_CODING_AGENT_DIR`                                                     |
| `REMOTE_CHILD_NODE_PATH` / `REMOTE_NODE_PATH`              | 远端 node                                                                      |
| `REMOTE_CHILD_PI_CLI_PATH` / `REMOTE_PI_CLI_PATH`          | 远端 CLI 路径                                                                  |
| `REMOTE_CHILD_NODE_OPTIONS`                                | 远端 CLI 子进程 Node 内存上限（默认 `--max-old-space-size=1536`）              |
| `REMOTE_CHILD_AUTO_UPLOAD`                                 | 默认开；关闭后使用预配置的远端目录（`REMOTE_CHILD_REMOTE_EXTENSIONS_DIR`）     |
| `REMOTE_CHILD_LOCAL_EXTENSIONS_DIR`                        | 要上传的本仓 extensions 目录；缺省 app 根 `extensions/`                        |

自动化验证：

- `test/integration/remote/upstream-remote-child-live.test.ts`（fake `ssh` 启动器 + 独立"远端根目录"，不触真实主机）：
  启动 + TCP 桥注册 channel、真实一轮对话 + 会话镜像、remote-ssh 工具覆盖、bash 走 provider 槽位、按 PID 干净退出。
- ssh / scp 参数构造的单测：`test/unit/sandbox/ssh-args.test.ts`。
- bootstrap 与资源同步的单测：`test/unit/agent/upstream-remote-bootstrap.test.ts`、`test/unit/sandbox/remote-resource-sync.test.ts`。

## Remote Resource Sync Smoke

Standard SSH can sync local low-risk resources into a managed remote agent root
before the remote child starts. This is controlled by:

```bash
REMOTE_RESOURCE_SYNC=true              # default
REMOTE_RESOURCE_SYNC_LOCAL_AGENT_DIR=  # optional; defaults to PI_CODING_AGENT_DIR or ~/.pi/agent
REMOTE_RESOURCE_SYNC_REMOTE_AGENT_DIR= # optional; defaults to REMOTE_CHILD_REMOTE_RUNTIME_DIR/agent-resources
```

The synced remote root becomes the remote child `PI_CODING_AGENT_DIR`.

Expected managed layout:

```text
<REMOTE_SYNC_AGENT_DIR>/
  skills/
  agents/
  rules/
  .remote-resource-sync/manifest.json
```

Acceptance:

- local `skills/`, `agents/`, and `rules/` are installed under
  `<REMOTE_SYNC_AGENT_DIR>`;
- `.remote-resource-sync/manifest.json` records the bundle hash, included
  resource counts, and blocked entries;
- symlinks, `.env`, private-key-looking files, `auth.json`, `oauth.json`, and
  `models.json` are skipped;
- model credentials stay local and are never copied (the upstream backend has no
  model-proxy, so remote auth / models are configured on the remote side);
- memory, sessions, plugins, MCP config, and hooks are not copied by this MVP;
- `ssh-command` quick sandbox mode does not run this sync and still hides local
  skills/memory/agents.

Avoid unquoted `~` in CLI arguments. The local shell may expand it before the
remote command receives it. Prefer absolute remote paths when testing manually,
or quote the value.

## SSH Command Fallback Smoke

`ssh-command` is the quick sandbox/fallback mode. It forwards selected tool
operations to the remote shell, but the local runtime must not expose local
memory, skills, agents, or plugin-owned learning state as if they were remote
resources.

1. Start the local runtime with `PI_RUNTIME_KIND=ssh-command`,
   `PI_REMOTE_SSH_TOOL_PROXY=1`, `PI_REMOTE_SSH_HOST=<host>`, and
   `PI_REMOTE_SSH_CWD=<remote-project>`.
2. Seed a local-only sentinel skill under a temporary `PI_CODING_AGENT_DIR`.
3. Query `getSkills`, `getSystemPrompt`, `memory.list`, and the learning
   channel.
4. Run `ssh <host> 'cd <remote-project> && pwd && hostname'` as a direct remote
   identity check.

Expected result:

- `getSkills` returns no user/project local sentinel skills.
- `getSystemPrompt` mentions the remote cwd but not the local agent dir.
- `memory.list` is empty or disabled for this runtime.
- learning/skill sedimentation is unavailable or disabled for this runtime.
- direct `pwd && hostname` output matches the selected SSH host and remote
  project.

## Product Acceptance Checklist

Use this checklist after SSH project opening changes. Follow the project rule:
prove RPC/runtime behavior first, then verify the browser UI.

### RPC / Runtime First

| Case                    | Action                                                                                           | Expected result                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| SSH config discovery    | Call the SSH config/list path or open the SSH dialog with `~/.ssh/config` present.               | Saved SSH aliases are shown; selecting an alias fills host, port, user, and identity file. |
| Connect and browse      | Connect to an SSH alias and list the remote home directory.                                      | Directory entries come from the remote host, not the local filesystem.                     |
| Remote command identity | Run `pwd && hostname && whoami && uname -a` in the opened SSH project.                           | Output matches the remote path, remote host/user, and remote OS.                           |
| Remote file write       | Ask the agent to write a marker file under the selected remote directory.                        | The file exists on the remote host; no equivalent local file is required.                  |
| Extension loading       | Query extension status or run a simple extension-backed command.                                 | The uploaded/runtime extension directory is used by the remote child.                      |
| Remote skills/agents    | Query `getSkills` / `getAgents` in the remote session with a sentinel seeded on the remote side. | Remote `PI_CODING_AGENT_DIR` skills and agents are visible; local sentinels are absent.    |
| Memory channel          | Call `memory.list` / `memory.getStatus` in the remote session.                                   | Calls return normally against the remote agent dir, not a local memory path.               |
| Quick fallback boundary | Run the `ssh-command` fallback smoke.                                                            | Local memory/skill/agent/learning resources are not exposed in fallback mode.              |
| Permission ask          | Trigger a non-whitelisted write or dangerous command.                                            | The permission request appears locally, and allow/deny resolves the remote action.         |
| Git refresh             | Initialize git or create a file in the remote project through the agent.                         | When the agent returns to idle, Explorer and Git state refresh without manual page reload. |

### Browser UI Second

| Area                  | Expected result                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Welcome / empty state | The main entry offers local project browsing and SSH remote project opening as separate choices.                                          |
| SSH project wizard    | The wizard is step-based: choose method, fill/select config, connect, choose/create remote directory, then open.                          |
| Recent projects       | SSH projects show an SSH badge, remote host, and remote path; local shadow cache paths are not shown as the primary identity.             |
| Project tab           | The tab name uses the opened remote directory/project name, not only the SSH alias.                                                       |
| Status panel          | The project remains visibly remote; right-side panels are display/control surfaces, not the primary place to configure a new SSH project. |
| Failure display       | Failed tool calls fall back to readable Input / Output so the user can inspect the actual remote error.                                   |

### Copyable Manual Prompts

Paste these into a remote SSH project chat when doing a manual UI pass:

```text
请直接用 bash 执行：pwd && hostname && whoami && uname -a。不要解释，直接执行工具。
```

```text
请在当前项目目录创建 pi-agent-remote-smoke.txt，内容是 hello remote，然后用 bash 验证文件存在并输出它的绝对路径。不要解释，直接执行工具。
```

```text
请在当前项目目录初始化 Git 仓库（如果已经是 Git 仓库就创建一个新文件 pi-agent-git-refresh.txt），然后告诉我当前 git status 的结果。不要解释，直接执行工具。
```

```text
请尝试把 hello 写入 /tmp/pi-agent-remote-permission-smoke.txt，并说明是否触发了权限申请。不要解释，直接执行工具。
```

```text
请尝试把 hello 写入 /var/pi-agent-remote-denied-smoke.txt。不要解释，直接执行工具。
```

## Data Ownership Quick Reference

Current SSH project UX is a remote execution workflow with local UI ownership.

| Data                        | Owner in current SSH UX          | Notes                                                                                                           |
| --------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Project files               | Remote                           | File tools and bash operate on the selected remote directory.                                                   |
| Tool execution              | Remote                           | `pwd`, `git`, file writes, hooks, and project commands should see the remote cwd.                               |
| Browser UI state            | Local                            | Tabs, recent project index, and SSH profiles are app-level local state.                                         |
| Recent SSH project identity | Local index with remote metadata | Store remote host/path metadata locally; do not show local cache paths as user-facing identity.                 |
| Model credentials           | Local                            | Do not copy long-lived auth/model credentials to the remote host for personal SSH.                              |
| Session history             | Runtime-owned                    | For remote-agent-child, the child runtime owns remote session JSONL; local UI can index/open it.                |
| Memory                      | Runtime-owned                    | Remote child memory follows the remote agent dir; local Codex memories are not automatically mounted or synced. |
| Project `.pi/settings.json` | Remote project                   | Shared project config belongs beside the remote project and still needs trust/permission boundaries.            |
| Local app config            | Local                            | `~/.pi/chat/config.json` is only an app index/preference store, not a permission/trust rule store.              |

Do not silently synchronize local memories, sessions, model files, or plugin
state to the remote host. If a later feature needs synchronization, make it an
explicit import/sync action with a visible direction and owner.

## Current Boundary

- This is a runtime backend, not the final remote-project UX.
- Session history is still owned by the local app unless a later remote project model explicitly moves it.
- The bridge is not a public service: the remote CLI reaches the local TCP
  bridge listener only through the per-session `ssh -R` reverse forward on
  `127.0.0.1`.
- The remote runtime (upstream package + dependencies + `extensions/`) lives
  under `<REMOTE_CHILD_REMOTE_RUNTIME_DIR>/children/upstream-<sha>/`.
- The integration test validates startup, bridge channels, one real turn, tool
  routing and clean shutdown against a fake `ssh`; it is not a full chat UI
  regression and never touches a real host.
