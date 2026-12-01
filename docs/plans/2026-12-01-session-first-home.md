# 会话优先首页 · 实施计划（2026-12-01）

设计稿：`docs/ui/prototypes/session-first-home/index.html`（v7，artifact 同一地址）；逐项现状：`INVENTORY.md`。本文件只写**怎么分期落地到真代码**，每期写清"你要验收什么"。规矩来自 `AGENTS.md` 和记忆里的铁律：一问一答、右上角只留「+」、页签可关可恢复、列表一行看清状态、会话地址可直达、移动端 SideNav 不砍、消息窗口有上限、图标只用 Lucide。

## 已定的事实（开工前查清）

- **选智能体**：上游 RPC 没有 switch / 选 agent。**第 0 期已在 `extensions/_host/agent-select.ts` 做出来**：`agent.switchAgent` → `__host set_session_agent`，`before_agent_start` 换系统提示、`api.setActiveTools` 按 `tools` 收窄、写 `agent_selected` 条目；重开按最后一条恢复。
- **默认空间**：`~/pi-space/YYYY-MM-DD/`（`config.json` 新键 `defaultSpaceDir`，可改）；`session.create` 不传 `projectPath` 时落这里（目录由它建）。**第 0 期已做。**
- **自动化** = 现有 loop-scheduler（`extensions/loop-scheduler`，`use-loop-store`），只是没有独立入口。
- **会话索引**：现在只有 `recentProjects` / `openTabs` 和按项目的 `project.scanSessions`。先做"最近"= 扫最近 N 个项目按最近活动合并（不动持久化结构），全量索引放第 1 期。
- **预览域名**：shanbox 502 → 不可用；CF / frp 没接。

## 分期

每期 = 分支 → PR → CI 六项绿 → 合并；验收默认我自己自动化做掉再报（Playwright `e2e/acceptance/` + 集成测试），你只看结果和截图。

### 第 0 期 · 底座：默认空间 + 会话级智能体（✅ 已合并，2026-12-01）

- `session.create` 的 `projectPath` 可省（→ 默认空间 `<defaultSpaceDir>/<日期>/`，目录由 `session.create` 建）；`project.getDefaultSpaceDir` / `project.setDefaultSpaceDir` 读写根目录。
- `agent.switchAgent`（复用原有 RPC，界面 Agent 面板本来就在调）→ `__host set_session_agent`；`agent.start` 新增可选 `agent`，建会话时选。
- 顺手修的：`project-config.ts` 的 `parseConfig` 白名单漏读新键（写得进去、读不回来，还不报错）；智能体 frontmatter 的 `tools` 容忍逗号写法。
- 测试：单测 `agent-select`（7）、`agents-frontmatter`（3）、`default-space`（3）；集成 `default-space-agent-live`（4，真 CLI + 假模型：默认空间落位 / 提示进了系统提示 + 工具收窄 / 重开恢复 / 回默认 / 未知名字）。
- 没做、挪到第 1 期（界面要用的时候一起做）：`isolated` / `permissionMode` / `thinkingLevel` / `model` 四个建会话参数、`#/s/<id>` 深链接、首页去掉"先开项目"的门。

### 第 1 期 · 打开就能聊：首页 + 参数胶囊 + 新侧栏（2~3 个 PR）

**PR-A 已合并（2026-12-01）**：首页（`HomeLayout` = 侧栏 + `HomeView` 输入框 + 胶囊）、按下发送才建会话（`lib/home-start.ts`）、默认空间 / 沿用当前会话 / 选项目三种入口、`#/s/<id>` 会话地址（含刷新 / 推送打开）、跨项目「最近」列表（最近 / 分组 / 筛选三段）、左栏「+」改为回首页、WelcomePage 删除。

**PR-B 已合并（2026-12-01）**：首页和聊天视图共用**同一个会话优先侧栏**（`components/session-first/`，老的 `LeftSidebar` / `SessionSidebar` / `HomeSidebar` 删掉）；列表 = 服务端最近 200 ∪ 已打开项目的完整列表；四段 最近 / 分组 / 筛选（全部 · 运行中 · 待处理 · 置顶 · 未读 · 今天 · 子任务）/ 自动化（loop-scheduler 一览 + 暂停 / 启用 / 删除，新建仍跳状态面板）；搜索；行操作「⋯」（置顶 / 改名 / 复制 id / 重新加载 / 删除）；子任务行挂父行下面、DelegationBadge 定位高亮保留；折叠成 56px 图标栏；未读点（状态迁移记账，上限 300）；每行分支名（按目录问 `git.status`，有缓存）；别处起的新会话靠状态推送即时出现；renderer 禁 `process` 的 ESLint 护栏。Playwright 9 条 + 渲染冒烟 11 条 + 纯逻辑 17 条。

**PR-C 已合并（2026-12-01）**：**机器胶囊**真可选了——本机 + 已配置的 SSH 机器 + 「其它机器…」（打开 SSH 向导）；选 SSH 机器后空间胶囊只列那台机器上打开过的远程项目 + 「浏览远端目录…」，没选远程项目前发送键灰掉并有提示；向导选好的项目直接写回胶囊。远程会话的启动路径一行没改（影子目录 → `agent.start` → 服务端起 `remote-agent-child`）。**隔离环境**胶囊：在本机的 git 项目里可点，会话落在新 worktree（`~/.pi/worktrees/<仓库>-chat-<时间>/`），主目录不动；默认空间 / SSH 机器上不给选。单测 `home-start` 15 + `home-view` 5，Playwright 场景 10（git 仓库 + 隔离）。**SSH 那条已在 xyz-mac 真机验收通过（2026-12-01 晚）**：`e2e/acceptance/session-first-ssh.spec.ts`（env 门控，CI 跳过）——首页机器胶囊选 xyz-mac → 远程项目 → 发送 → 远端运行时起来 → 假模型收到这一轮；第一次 48 s、之后 4 s。顺手修掉四个只有真机才暴露的问题（bootstrap 并发上传、`.bin/pi` 符号链接、30 秒 RPC 超时、**每个远程会话都误报「Remote connection lost」并锁输入框**），细节在 `AGENTS.md`。

第 1 期收尾还剩：

- 智能体 / 模型列表在首页用的是上次拉到的缓存（没有会话时只有内置智能体）。
- 会话头部：图标胶囊 + 链接按钮 + 置顶；右上角只留「+」（和第 2 期页签栏一起做）。
- 启动行为没动：有保存的 tab 就回上次的聊天，没有才落首页（原计划"没有 hash = 首页"还没定——现在聊天视图的侧栏已经是会话优先，直接落首页也说得通，等用户拍板）。
- 老侧栏有、新侧栏没搬的：按智能体筛选的下拉、时间分桶（今天 / 昨天 / 本周 / 更早）；委派 / 分叉行改成平铺 + 小标签（不再嵌套在父行下）。

原计划（留作对照）：

- 首页 = 输入框 + 胶囊（机器 · 空间 · 隔离 · 智能体 · 模型 · 更多：权限 / 思考），悬停说明；新会话沿用当前会话参数；没选中 → 默认空间。
- 建会话参数落到后端：`session.create` 新增 `isolated`（建 worktree）、`permissionMode`、`thinkingLevel`、`model`；`thinkingLevel` 走现有 `set_thinking_level`，权限走现有档位，模型走现有切模型 RPC。（实际：权限 / 思考 / 档位 / 模型在 `agent.start` 之后用现有 RPC 套上，没加 `session.create` 参数。）
- 路由：`#/s/<id>` 进会话并滚到最新；没有 hash = 首页。`App.tsx` 的 `hasToken` 门之后不再要求先开项目。
- 侧栏 244px、可折叠成图标栏；四段：最近 / 分组 / 筛选 / 自动化；每行 = 状态图标 + 未读点 + 距今 + 项目 · 分支 / 目录 · 隔离 · 机器 + 悬停详情；"最近"跨项目合并。
- 会话头部：图标胶囊 + 链接按钮 + 置顶；右上角只留「+」。
- 测试：Playwright `e2e/acceptance/session-first-home.spec.ts`（三条入口、继承、胶囊、深链接、窄窗口）、单测（行渲染、分组筛选、索引合并）。
- **你验收**：打开 app 不用选项目就能聊；胶囊能选齐 7 样；左栏窄了能收；点一个会话地址栏变、刷新回来还在。

### 第 2 期 · 一问一答 + 折叠 + 页签（2~3 个 PR）

**PR-D 已合并（2026-12-01）**：一轮 = 用户 + **一个**助手容器（默认开，设置里「一问一答」可关）；中间步骤折进「过程 · N 步 · 工具 ×M」（点开才渲染那些行）；最终一条只露末尾那段文本 / 图片 / 交互卡；容器头部状态标签 运行中 / 待审批 / 待选择 / 已中断 · 可继续 / 出错 · 可继续；更早的轮（最近 2 轮之外）默认整轮折起、一个按钮打开。只改列表层的"哪行 / 哪块渲染"，渲染器一行没改；单测 `turn-grouping`（18）+ `MessageListView-turns`（5）+ Playwright `turn-containers.spec.ts`。**没做**：容器头部视觉重做（每张助手卡还带自己的头）、「全部展开」、按轮折叠。

**PR-E 已合并（2026-12-01）**：聊天内容区顶上**浏览器式页签**——「对话」+ 从「+」加的面板页签（文件 / 审查 / 审批 / Bash / Git / 自动化 / 插件 / 状态，"更多"里还有智能体 / 资源 / Goal / 规则 / Hooks / 快照 / Learning / RPC / 权限），面板占满内容区，页签可关、关了从「+」恢复；右侧「待处理 N」直达审批页签。**右上角只留「+」**（加项目），设置挪到会话侧栏表头；老右栏缺省隐藏（聊天头部的开关还能开）。聊天区切到面板时只是被盖住（`inert`），滚动 / 流式 / 草稿不丢。Playwright `workspace-tabs.spec.ts`（加 5 种页签能切能关能恢复、文件页签里点文件在右边看、待处理 N、手机宽度）。**没做**：页签拖动排序、插件独立面板、全项目审批列表、页签持久化。

**PR-D2 已合并（2026-12-01）**：一轮只有一个 π——轮里的助手卡不再各带自己的"Assistant ▾ 时间"头，头在轮容器上（π 头像 + 状态标签 + 「过程」开关 + 时间 / 模型）；批量模式开着时选择框仍在。同时修了 PR-E 带进来的回归：聊天区缩成半截、下面一片空（包 ChatPanel 的那层少了 `flex flex-col`），验收加了「输入框贴底」的断言。**没做**：「全部展开」、按轮折叠。

- 消息列表改成"一轮 = 用户 + 一个助手容器"：中间步骤折进「过程」（可全部展开），只露最后一步；运行中 / 待审批 / 待选择 / 可继续 / 出错 的容器头部标签；审批卡徽标；页签栏「待处理 N」。
- 工具调用成组折叠、行尾「输出 ▸」、长输出按需加载；早期轮次折叠；只渲染最近一段（沿用 virtua + 300 条封顶）。
- 页签栏：「对话」+「+」加 文件 / 审查 / 审批 / Bash / Git / 自动化 / 插件 / 状态；面板占满内容区；关了从「+」恢复。文件面板接现有 `ExplorerSidebar` + `FileOverlay`，审查接 `ChangeReviewPanel` / `DiffOverlay`，Bash 接 `BashPanel`，Git 接现有 git 面板。
- 测试：单测（分轮、折叠状态、状态标签、页签增删）+ Playwright（一问一答只有头像 ×1、过程展开、待审批标识、页签开关恢复）。
- **你验收**：你截图那个会话只剩一个 π；点「过程」→ 组 → 行 → 输出都能展开；右上角只剩「+」；加 5 种页签能开关能恢复；审批有黄标。

### 第 3 期 · 自动化面板 + 设置面（1~2 个 PR）

**PR-F 已合并（2026-12-02）**：「自动化」页签现在是一个完整面板——每个任务一行（状态 / 周期 / 跑过几次 / 下次 / 上次 / 投递方式），行尾 打开会话 / 暂停·启用 / 编辑 / 删除；面板里直接新建 / 编辑（名称 · 周期 + 预设 · 提示词 · 排队 / 插话）。**同时修了一个老 bug：新建的任务根本不落盘、一刷新就没**（迁移后扩展的持久化变成空操作，前端拿创建前的旧列表写盘）——现在新建 → 刷新还在。验收 `e2e/acceptance/automations.spec.ts`（新建 → 刷新 → 暂停 → 刷新 → 改名 → 删除 → 刷新，核对 settings.json）。**没做**：每个任务绑智能体 / 模型 / 权限（任务就是把 prompt 发进当前会话）、"立即运行一次"。

**PR-G 已合并（2026-12-02）**：设置里补了三块——**机器**（SSH 机器的添加 / 编辑 / 测试连接 / 删除，以前只有首页胶囊只读列表）、**扩展与资源**（配置分层 / 插件 / MCP / 预览域名 / 自动化 / 外部 Agent 六条"它在哪、怎么生效"的说明 + 一键跳过去）、**外部 Agent**（MCP / 命令行配置片段 + 复制，token 只给占位符）；「项目」里多了**默认空间根目录**（手填 / 选择，显示今天落到的目录）；通知里加了一行 Drel 渠道说明；档位标签补了文案。**同时修了一个服务端老 bug：删掉唯一一台机器后刷新它又回来**（配置读取把"没有用户数据"当成损坏、拿删之前的备份盖回去）。验收 `e2e/acceptance/settings-surfaces.spec.ts`（走真实 RPC 核对落盘；真 token 不出现在页面上）。**没做**：机器的"远端运行时是否就绪"检查、`docs/ui` 组件表。

- 自动化面板（接 `use-loop-store`）：周期 / 下次 / 上次 / 智能体，暂停 / 启用 / 打开会话。
- 设置面分区补齐：档位、MCP、机器、默认空间、通知（Drel 开关 + Bark 说明）、配置层级、插件、预览域名、外部 Agent（MCP / CLI 配置片段）。
- **你验收**：左栏「自动化」能看到在跑的任务；设置里能找到档位 / MCP / 预览域名 / 外部 Agent 的入口和说明。

### 第 4 期 · 缺口能力（各 1 个 PR，按价值排序）

1. **插件 UI 插槽**：扩展声明 `ui.panels` → app 在「+」里列出、沙箱 iframe 承载、postMessage 接回 channel；配套 `pi-extension-authoring` Skill + `extensions/_template`。
   **PR-H 已合并（2026-12-02）**：扩展 `registerUiPanel(...)` 声明面板（仓库外用 `globalThis.__piAgentChat.registerUiPanel`）→ 工作区「+」菜单多一组「插件面板」→ 加成页签，面板在沙箱 iframe（没有 allow-same-origin）里跑，`window.piPanel.call / onEvent` 经保留通道 `__panels` 接回扩展；模板 `extensions/_template/` + Skill `.pi/skills/pi-extension-authoring/`。验收 `e2e/acceptance/plugin-panels.spec.ts` 用"用户扩展"形态（隔离 agent 目录 `extensions/` 下、上游发现）跑通：菜单 → 页签 → 面板调方法 / 被拒 → agent 跑完收事件 → 父窗口 / localStorage 都碰不到。顺手修了「+」弹层在矮窗口里超出视口点不到的问题。**没做**：聊天里的消息内嵌件。
2. **配置工具面**：MCP 工具加 `settings_get / settings_set / tier_set`；推送链接换成会话地址。
3. **预览域名提供商化**：`PROXY_PROVIDER` = shanbox | cloudflare-quick | cloudflare | frp | none；先在你机器上实测 cloudflared 到 CF 边缘通不通（装一个二进制、跑一条命令，可撤回）再决定默认值。
4. **CLI / MCP 同步**：`session.create` 新参数透出；`sessions_list` 按最近活动跨项目。

### 用户纠正（2026-12-02）：顶部以会话为单位 → PR-I

用户看了 PR-H 的截图：「整个架构不太对啊，为什么还是以项目在最顶部？……之前给我参考的那个没有形成 PRD 吗？」——这份计划的 PR-E 条把原型 v7 顶部的「＋ 新会话」读成了「＋ 加项目」，项目页签栏（`TabBar`）被整个保留了，之后每期都按这份计划做、没有逐屏对照原型。补了一份 PRD：[`2026-12-02-session-first-top-bar-prd.md`](./2026-12-02-session-first-top-bar-prd.md)，并按它做了 **PR-I**：删掉项目页签栏，顶部换成原型那行会话头（＋ 新会话 / 标题 / 空间·隔离·机器·智能体·模型·权限·思考 / 复制链接 / 置顶）；项目只在空间胶囊、侧栏 Groups、首页项目胶囊里出现；验收时桌面 + 手机截图和原型并排给用户看。**教训**：原型 → 计划这一步要对照原型的渲染函数逐屏核对，大的 UI 改动前先出 PRD。 **PR-J（原型对照尾巴）**：侧栏会话行 / 会话头的「机器」标签对 SSH 会话显示机器名（之前一律「本机」）——`use-remote-projects-store`，xyz-mac 真机验收 `session-first-ssh.spec.ts` 加了两条断言。

## 风险

- 第 2 期动消息列表是最大的改动：现有 tool-renderers、memory 卡、审批卡都挂在 `ContentBlockRenderer` 上，改容器层不能动这些渲染器（只改它们的外层归组）。先在不改渲染器的前提下做"归组 + 折叠"，再调样式。
- 第 0 期的 agent-select 依赖 `before_agent_start`（上游 1.7.0 有）；升级运行时时要复核。
- 移动端：侧栏 / 页签 / 面板在 390px 下都要能用手够到（44px），每期的 Playwright 都跑手机宽度。
