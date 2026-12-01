# 会话优先首页 · 第二轮问题清单（2026-12-01）

用户原话要点：「整体非常不错，但还是没看到背后对应的信息」——每一项要讲清楚：**现在有没有 / 在哪 / 怎么用 / 缺什么**。状态标签：**代码实锤** = 我在仓库里 grep 到了；**实测** = 这两天跑过；**推断** = 没验证；**没有** = 仓库里不存在。

原型 v4 把能画出来的都画了：[index.html](index.html)（本机 artifact 同一地址，version 4）。

## 1. 长会话折叠 · 多轮对话示例 · 折叠后能否展开

| 问题 | 现状 | 在哪 |
| --- | --- | --- |
| 单张工具卡能折叠吗 | **有，代码实锤**：`ToolExecutionCard` 有 `collapsed` 状态，设置项 `collapseToolCards`（桌面默认 true、移动默认 false） | `src/mainview/components/chat/ToolExecutionCard.tsx:48`、`use-settings-store.ts` |
| 单条消息能折叠吗 | **有，代码实锤**：消息级 `collapsedMessageIdsBySession + toggleCollapse`（卡片右上角箭头） | `src/mainview/stores/use-turn-store.ts` |
| 像你说的 ZCode 那样「一轮里的多个工具调用折成一行」「更早的轮次整段折起来」 | **没有**（只有上面两种按张/按条的折叠）；以前画过一份 `turn-folding-prototype.html`，没落地 | `docs/ui/prototypes/turn-folding-prototype.html` |
| 多轮对话的长示例 | 原型里原来只有单轮长会话；**v4 加了 6 轮的示例**（每轮 = 用户 + 助手 + 工具组，更早的轮次默认折起，点开即展开） | 原型 v4 会话「给录像页加进度条拖动」 |
| 只渲染最近一段（性能） | 真实 app：消息窗口 300 条封顶 + virtua 虚拟滚动（既有规矩）；工具输出不折叠时全量渲染 | `docs/performance-optimization-plan.md` |

**建议做**：① 工具调用按「同一轮里连续的」成组折叠（默认收起，显示 个数·工具·耗时）；② 更早的轮次默认折成一条「前 N 轮」，一键展开；③ 折叠状态进会话索引（刷新后记得）。

## 2. 会话里快速打开目录文件 / 代码审查 / 全屏 / 手机

| 问题 | 现状 | 在哪 |
| --- | --- | --- |
| 文件浏览器 | **有，代码实锤**：`ExplorerSidebar`（树、右键菜单、重命名），按会话的项目目录列文件；SSH 项目走 gateway 经 SSH 读 | `src/mainview/components/explorer/`、`AGENTS.md`「Preview / File Rendering 边界」 |
| 点开文件看代码 | **有，代码实锤**：`FileOverlay` + `VirtualizedCodeView`（虚拟滚动）+ 双指缩放；聊天区的 chat-scoped 预览面（`ContentSurface`） | `src/mainview/components/file-preview/` |
| 代码审查（diff） | **有，代码实锤**：`ChangeReviewPanel`（按轮审查改动、批准 / 驳回）+ `DiffOverlay`（单文件 diff）；file-review 扩展在会话 JSONL 里记 `file-review-turn` | `src/mainview/components/change-review/`、`diff/` |
| 全屏 | **有**：审查 / 编辑是「工作区全屏面」（隐藏输入框），单文件预览是「聊天内预览面」（输入框留着）。AGENTS.md 把这两种面写成了规矩 | `AGENTS.md`「Chat Content Surfaces」 |
| 入口在哪 | 右侧栏的「文件」「审核」页签（现在要先开项目才看得到——这正是要改的：**会话优先后，这两页签挂在会话上**，会话在哪台机器、哪个目录，它就列哪里的文件） | 右侧图标栏 |
| 手机 | 文件预览 / 审查面在手机上是整屏覆盖 + 安全区 + 44px 触控（规矩里有）；文件树在手机上没专门设计 | `AGENTS.md`「Safe-Area Rules」 |

**v4 原型**：会话标题栏多了「文件」「审查」两个按钮 → 右侧浮出文件树 → 点文件在聊天区看代码，右上角「全屏」切成工作区全屏；「审查」直接进本轮改动的 diff；手机宽度下是整屏 + 返回。**建议做**：会话标题栏常驻「文件」「审查」；文件树记住展开状态；审查面默认只显示本轮（file-review-turn）的改动。

## 3. 会话里的图文插槽

| 问题 | 现状 | 在哪 |
| --- | --- | --- |
| 图片 | **有**：`ImageCard`（缩略）→ `ImageViewerOverlay` 全屏（body 级传送，不在消息行里） | `src/mainview/components/chat/preview/ImageCard.tsx`、`primitives/ImageViewerOverlay.tsx` |
| HTML / 网页 | **有**：`HtmlCard`（沙箱 iframe：`allow-scripts allow-same-origin allow-forms`）、`UrlCard`、`IframeFullscreenOverlay` 全屏 | `preview/HtmlCard.tsx:77` |
| 其它 | **有**：`PdfCard` `VideoCard` `AudioCard` `MarkdownCard` `TextCard` `FallbackCard`、mermaid、`FileAttachment`；`ContentBlockRenderer` 认 `imageBlock` / `uiInteraction` / `custom` / `compactionSummary` | `src/mainview/components/chat/ContentBlockRenderer.tsx:128-181` |
| 「插槽」怎么定义 | 就是内容块：一条消息的 `content[]` 里每个块一个卡；Composer 侧的引用（@file、选中文字、截图）按 AGENTS.md 规矩走 `use-composer-placeholder-store` 的结构化占位块 | `AGENTS.md`「Composer Placeholder」 |

**v4 原型**：加了一条带「示例图片（点击全屏）+ HTML 制品（内嵌可交互，全屏 / 新窗口）+ 网页卡」的助手消息。**没有的**：制品库（一个会话产出多份 HTML / 图片的列表）、图片批注。

## 4. 插件怎么写 · 有没有 Skill

| 问题 | 现状 | 在哪 |
| --- | --- | --- |
| 写插件的资料 | **有，但散**：兼容层协议 `_compat/README.md`（桥协议、`__ui`、`createCompatApi`、事件对照表、测试工具包）；每个扩展目录一份 `MIGRATION.md`；上游 API 在 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts`（`registerTool` / `registerCommand` / `registerToolRenderer`…） | `extensions/_compat/README.md`、`extensions/*/MIGRATION.md` |
| Skill | **部分**：`.pi/skills/` 有 pi-agent-authoring（写 Agent）、pi-hooks-authoring、pi-rule-authoring、pi-goal-writing、pi-asset-preview、pi-session-context、pi-validation-packet、pi-worktree-dev；全局有 pi-agent-integration（嵌 SDK / 接 MCP）、pi-project-dev、pi-rpc-module-dev、pi-cli-reference。**没有一份「从零写一个扩展：工具 + channel + UI」的 Skill 和模板** | `.pi/skills/`、`~/.agents/skills/` |
| 扩展能用的 UI 面 | **部分**：① 工具卡：app 侧 `tool-renderers/` 按 toolName 注册自定义渲染（coordinator / subagent 等，**是 app 写的，不是插件声明的**）；② 聊天里的 HTML / 图片 / URL 卡；③ `__ui` 的提问 / 确认（askUserQuestion、confirm）；④ 上游 TUI 的 `ctx.ui.setStatus / setWidget / setTitle` 是**终端专用**，app 没有展示位，到了也忽略 | `AGENTS.md`「Channel 通信机制」、`src/mainview/lib/agent-event-handler.ts:1272` |
| **插件占用 UI 插槽（像 ZCode 那样 iframe 面板）** | **没有**。现在插件不能申请一个面板 / 侧栏位 / 消息内嵌件 | — |

**建议做（v4 原型里画了）**：扩展工厂里声明 `ui: { panels: [{ id, title, icon, src }] , slots: ["chat-widget"] }` → 桥上通告 → app 在右侧栏给一个「插件」页签 / 消息里给一个插槽，用 `<iframe sandbox="allow-scripts allow-same-origin">` 承载（和 HtmlCard 同一套沙箱），postMessage ↔ fd 3 channel 打通；手机上面板变整屏。配套出一个 `pi-extension-authoring` Skill + `extensions/_template/`。

## 5. 对外的 MCP / CLI（让另一个 Agent 来配置、来用）

**有，实测（2026-11-30 自动化验收过）**：

- `node cli/mcp-server.mjs`：stdio MCP，16 个工具——会话 `sessions_list / session_create / messages / status`，对话 `send / steer / abort / compact / models / set_model / resume`，审批 `respond_ui / review_pending / review_approve / review_reject / snapshot_rollback`。外部 Agent 写自己 MCP 配置：`{ "command": "node", "args": ["/…/cli/mcp-server.mjs"], "env": { "PI_CHAT_URL": "ws://127.0.0.1:3100", "PI_CHAT_TOKEN": "…" } }`。`AGENTS.md`「MCP 服务端」
- `node cli/pi-chat.mjs`（`bun run chat`）：一次性 `-p` / `--json` 和 REPL。`AGENTS.md`「终端客户端」
- WS RPC：`coordinator.delegate / delegate_send / delegate_status / delegate_list` 让外部 Agent 建委派。`AGENTS.md`「无头委派 RPC」
- **没有的**：这些工具能「用」会话，**不能「改配置」**——没有 `settings_get / settings_set / tier_set / mcp_add` 这类配置工具（要加很直接：handler 都在，MCP 工具面加几个薄封装）。

## 6. 配置项有没有等级

**有，两层意思**（代码实锤）：

- **按作用域**：全局 `<PI_AGENT_DIR>/settings.json`（`agent.getSettings/setSettings scope=global`）→ 项目 `<cwd>/.pi/settings.json`（`scope=project`，要项目 trust）→ 上级目录的上下文文件（`scope=ancestor`，AGENTS.md / CLAUDE.md 向上找）→ 会话覆盖（档位 `sessionTierConfigs`、权限档位）→ app 自己的 `~/.pi/chat/config.json`（最近项目、打开的标签、偏好）→ 环境变量 `.env`（PORT、AUTH_TOKEN、PROXY_*…）。界面上：设置面板 + 状态面板 + Agent 面板。
- **按模型档位**：Fast / Pro / Max 三档，只有「全局默认 + 会话覆盖」两层，没有项目级（AGENTS.md 明文）。
- 现在的设置面板分区：显示 / 重试 / 通知 / 模型 / 战绩 / 项目 / 网络。**v4 加**：档位、MCP、机器、默认空间、配置层级（一页看全每个键在哪一层、被谁覆盖）、插件、预览域名、外部 Agent。

## 7. 推送：Bark / Drel 的配置

| 项 | 现状 |
| --- | --- |
| Drel | **有，实测**（记忆 `drel-bark-replacement-plan`：阶段 1 Bridge Bark→Drel、阶段 2 agent_end 直推、审批推送、UA presence 全部真机验证过）。app 里只有三个开关：`notification.setAgentEndPushEnabled / setAgentEndPushImmersive / setAgentEndPresenceSuppress`（`src/shared/modules/notification.ts`），在设置 › 通知 |
| 设备 key | **不在 app 里配**：device key 是 secret、不落盘，在 Bridge / Drel skill 那边（`~/.agents/docs/drel-push.md`） |
| Bark | **部分**：Bark 真身在 Bridge server（multi-service-container 的 message-bridge），app 的 message-bridge 扩展只是渠道无关转发；app 里**没有 Bark 的配置界面** |
| 链接 | 推送里的深链接带 token（记忆里「会话鉴权 slice 替换 URL token」是待办）→ 这次的会话地址 `#/s/<id>` 正好接上：**推 = 会话地址，点开直接到最新消息** |

**v4 原型**：设置 › 通知 写明了 Drel（开关 + 设备 key 去哪配）、Bark（走 Bridge，app 只转发）、链接 = 会话地址。

## 8. 预览域名：服务器怎么写 · 能不能用 CF · 没有 CF 用什么

| 项 | 现状 |
| --- | --- |
| 预览代理（本机） | **有，代码实锤**：gateway 路由 `/__proxy__/{host:port/path}`、`/api/proxy-status`、`/api/proxy-check`；前端把 localhost / LAN 地址改写成 `/__proxy__/…`；环境变量 `PROXY_API_URL`（注册接口）、`PROXY_PUBLIC_DOMAIN`（公网域名） | `src/gateway/proxy-routes.ts`、`src/mainview/lib/proxy.ts`、`src/server-config.ts:189` |
| 公网域名 | **有，但现在不通**：shanbox（局域网 NAS 的 nginx）一键注册 `ssh shanbox "/root/scripts/manage-route.sh register <host:port> [name]"` → `https://<子域>.shanbox.19930810.xyz:8443`；app 已接它的 `/__api__/register`。**shanbox 从 10-20 起 502，用户拍板先不救** → 现在预览域名实际不可用 | `~/.agents/docs/deploy-shanbox.md`、记忆 `shanbox-domain-proxy` |
| Cloudflare | **没接**（记忆里「CF Tunnel 方案暂缓」）。**能做到**：① Quick Tunnel——`cloudflared tunnel --url http://localhost:PORT` 一条命令给一个 `*.trycloudflare.com` 临时地址，不用账号；Cloudflare 文档写明它只供测试、不保证可用性、有限流。② 正式 Tunnel——要 CF 账号 + 自己的域名 + `cloudflared` 常驻，地址固定。**国内到 CF 边缘的连通性要实测**，这是暂缓的原因之一 | 推断（按 Cloudflare 公开文档） |
| 开源替代 | 都**没接**，都能接：**frp**（Apache-2.0，要一台公网 VPS 跑 frps）、**rathole**（MIT，同上，更省资源）、**bore**（MIT，极简）、**Tailscale Funnel**（免 VPS，但要装 Tailscale 且地址是 `*.ts.net`）、**localtunnel**（走公共服务器，不稳）。你现在的公网出口只有家宽（shanbox 那条 8443），没有 VPS 的话只有 CF 或 Tailscale 这两条免服务器的路 | 推断 |

**建议**：预览域名做成「提供商」设置（shanbox / Cloudflare Quick Tunnel / Cloudflare Tunnel / frp / 不开），每个会话起的预览端口自动注册、会话结束自动 `prune`； Shanbox 恢复了就优先用它；CF Quick Tunnel 当免运维兜底，接之前先实测连通。

## 9. 还没做的（按重要性）

1. 插件 UI 插槽（面板 / 消息内嵌件）+ 写插件的 Skill 和模板。
2. 工具调用成组折叠 + 早期轮次折叠。
3. 会话标题栏常驻「文件」「审查」，手机上的文件树。
4. 配置工具面（MCP / CLI 改配置）、推送链接换成会话地址。
5. 预览域名提供商化（含 CF Quick Tunnel 实测）。
