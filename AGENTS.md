# Project: pi-agent-chat

AI-powered coding agent with chat interface. Runs on macOS (Electrobun), web, and mobile browsers. Built with React 18 + TypeScript + Vite + Tailwind CSS + Zustand.

## Runtime Dependency (upstream pi)

Agent runtime 是**上游原装 npm 依赖** `@earendil-works/pi-coding-agent`（连同 `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`），锁定精确版本 **1.7.0**（2026-11-29 从 1.6.1 升上来，RPC 契约逐条对比无变化，夹具 `test/fixtures/pi-contract/diff-upstream-161-vs-170.md`），随 app 的 `bun install` 一起安装。没有 yalc、没有本地 fork、没有 `file:` 链接；禁止 import fork 包（`@dyyz1993/pi-*`）和上游包的 `dist/` 深层路径（ESLint `no-restricted-imports` + `test/unit/utils/no-fork-dependency.test.ts` 双护栏）。

- **升级运行时**：改 `package.json` 里三个 `@earendil-works/pi-*` 的精确版本 → `bun install --registry https://registry.npmjs.org` → 重跑 `scripts/pi-contract/` 的契约捕获做 diff（`capture-rpc.mjs` 对上游 CLI 以 `--mode rpc` 回放，`diff-captures.mjs` 对比新旧 summary），确认 RPC 形状变化后再改适配层。
- **引用边界**：app 代码只能通过 `src/shared/agent/protocol/**` 引用上游类型；运行时适配在 `src/shared/agent/upstream-backend/`（详见下方 "Upstream backend" 一节）。
- **CLI 路径**：`PI_CLI_PATH` 环境变量优先，缺省解析为 app 根 `node_modules/@earendil-works/pi-coding-agent/dist/cli.js`（`server-config.resolvePiCliPath`）；部署/安装脚本把它当作可选覆盖，不再是必填项。app 根由 `src/shared/lib/app-root.ts` 的 `getAppRoot()` 给出（= 工作目录；桌面包由入口 `setAppRoot()` 声明为仓库根）。
- **扩展**：fork 的全部扩展——21 个产品扩展目录（含 `auto-approver` 提供方入口、`remote-ssh`，以及 2026-11-30 新增的 `run-resume`——fork 没有对应物，见下方「中断后续跑」）+ 内置压缩扩展 `_multi-compaction`——加上重做成扩展的权限运行时（`permissions`）都已迁到仓库根 `extensions/`（每个扩展目录带一份 `MIGRATION.md`：入口改动 / 非机械改动 / 与 fork 的行为差异 / 放弃的测试及原因），app 以 `-e extensions/<name>/index.ts` 显式加载自带扩展，**从不传 `-ne`**（`-ne` = 上游"关闭扩展发现 + 内置扩展"的开关，2026-11-29 之前一直传，代价见下方 Upstream backend 一节）；用户自己的扩展由上游 CLI 自己发现：`<PI_AGENT_DIR>/extensions/`、`pi install` 的包（settings `packages`）、项目级 `<cwd>/.pi/extensions/`（需项目信任）、settings `extensions` 的 `+`/`-` 路径。下划线目录是内部模块：`_compat/` 是扩展共享的兼容层（不是扩展，不能当扩展加载），`_multi-compaction` 和 `_host` 是内置扩展、经 `agent-runtime-config.ts` 的 `BUILTIN_INTERNAL_EXTENSION_NAMES` 放行。app 与扩展之间的三样东西——**fd 3 桥**（宿主↔扩展带返回值的调用）、**保留 channel**（`__ui` / `__app` / `__host`，不进能力表）、**兼容层**（fork 私有 API 的等价物）——的协议与规则见 `extensions/_compat/README.md`。不要往 `node_modules` 里写任何东西。
- **扩展开发的运行时事实**（上游 1.6.1 起如此，1.7.0 复核过，踩过的坑）：每个 `-e` 入口由独立的 jiti 实例加载，`_compat` 模块会被复制多份——跨扩展必须唯一的状态挂 `globalThis`；扩展工厂会在 reload / 会话切换时重跑，"只能装一次"的处理器按工厂运行计数而不是进程级 once；回合结束后做事挂 `agent_settled` 而不是 `agent_end`（后者发出时会话仍算活跃）；桥上 `registerChannel` 是"同名替换"，多个扩展共享一个 channel 用 `extensions/coordinator/shared-channel.ts`。

### Session Context / Compaction Flow

- 正常聊天、手动 `/compact`、自动压缩、multi-compaction extension、memory/rules 注入、rollback/delete/leaf pointer 相关改动，先读 `docs/architecture/session-context-and-compaction-flow.md`。注意：该文档描述的 `materializeSessionContextEntries()` / `buildSessionContext()` 语义属于已移除的 fork 运行时。**当前事实（2026-11-29 核对）**：上游 1.7.0 自带 `session_before_compact` / `session_compact` / `context` / `turn_end` / `after_provider_response` 事件，`_multi-compaction` 已按它迁好（钩子对账见该扩展的 `MIGRATION.md`）；`fork` / `compact` / `navigateTree` / `getTree` 在上游后端已实现（`upstream-backend/upstream-rpc-client.ts`）。仍缺的只有上游确实做不到的那几条——`setCwd` / `deleteEntries` / `summarizeEntries` / 单条队列操作 / `toggleMcpServer` / `restartMcpServer` / `sendRemoteToolResult`，调用即抛 `not implemented`，原因写在 `upstream-rpc-client.ts` 的"明确保持 not implemented"注释处；界面上对应入口由能力表隐藏，别伪造假成功。（`continue` 自 2026-11-30 起由 `extensions/run-resume` 提供，见下方「中断后续跑」；`switchAgent` 自 2026-12-01 起由 `extensions/_host` 提供，见下方「会话优先首页」。）
- `session_before_compact` 扩展要优先使用 `preparation` 里的有效历史；`branchEntries` 只作为审计/诊断/raw 数据使用，除非扩展明确重新应用同样的 materialization 规则。（fork-era 规则，随扩展迁移恢复生效。）
- 改到压缩准备、历史投影、provider payload 转换或 context diagnostics 时，必须同步更新该文档和对应测试。

### 性能观测与快速排查

- 聊天消息、流式输出、session restore、Gateway/RPC、JSONL 读取或上游 pi runtime 性能工作，先读 `docs/performance-observability.md`；已有的优化清单见 `docs/performance-optimization-plan.md`。
- 性能排查固定按"前端 renderer → Gateway/RPC → Agent runtime（upstream CLI 子进程）→ JSONL I/O"分层，先直接测 RPC/runtime，再使用 Chrome Performance 和 React Profiler 判断 UI 成本。
- 关键操作应记录 `traceId`、`sessionId`、operation、duration、status、数据规模和 cache hit；不得记录完整 prompt、消息正文、token、auth 或未经脱敏的绝对路径。
- `get_full_messages`、会话创建和 session restore 必须区分 branch traversal、context materialization、message projection、tree projection、JSONL I/O 和 RPC serialization 的耗时，不能只记录总耗时。
- 性能优化验收必须覆盖长会话、重型 tool output、refresh/reconnect、并行 tool event，并保留 p50/p95、内存和 payload 证据；不得通过隐藏移动端 SideNav、削弱恢复状态或复用错误的 RPC client 换取性能指标。

### Model Tier Scope

- Fast / Pro / Max 模型档位配置先读 `docs/architecture/model-tier-scope-contract.md`。
- 产品语义只有两层：全局默认和会话覆盖。不要新增或恢复 project-level tier mapping；新会话/分叉可复制来源会话配置，但仍然是目标会话自己的覆盖配置。
- 存储位置按后端分流（唯一分流点在 `process-manager.useAppTierStore`）：upstream 后端（默认）由 app 层持有，全局默认在 `<PI_APP_CONFIG_DIR>/config.json` 的 `tierModels`、会话覆盖在同文件 `sessionTierConfigs[sessionId]`，经 `src/shared/agent/tier-model-store.ts` + `project-config.ts` 串行队列读写，fork 时代的 `<agentDir>/settings.json` 与会话 JSONL 条目只做一次性导入；ion 后端仍归 ion 运行时（`get_tier_models` / `set_tier_models`）。
- 改到 `use-tier-store`、模型设置面板、侧边栏 Tier 选择、session/fork 创建继承、Agent switch tier 或 `agent.setTierModels` hydration 时，必须同步更新该文档和对应测试。

### Desktop dev 启动方式

- Web/HMR 与 App Server 默认分开看：`bun run dev:web` 会同时启动 Vite `http://localhost:5173` 和 server `http://localhost:3100`；若它们已经在跑，不要重复启动一组新进程。
- 桌面 dev app 的主流程优先使用 Vite HMR：`src/bun/desktop-main.ts` 在 dev channel 下会先探测 `http://localhost:5173`，可访问时桌面窗口直接加载该地址；因此只改 renderer/React/CSS 时，保持 5173 运行后直接打开 dev app 即可看到最新 UI。
- 桌面入口是两个文件：`src/bun/index.ts` 只做引导——从 bundle 所在目录向上找仓库根（`shared/lib/desktop-working-dir.ts`），`setAppRoot()` 声明它，再动态 import `src/bun/desktop-main.ts`（注册 handler、建窗口、启动预热）。上游 CLI 的缺省路径（`server-config.resolvePiCliPath`）和自带扩展目录（`agent-runtime-config.getAppExtensionsDir`）都以 `shared/lib/app-root.ts` 的 `getAppRoot()` 为基准，不再按工作目录——`.app` 的工作目录是 `Contents/MacOS`，那里既没有 `node_modules/` 也没有 `extensions/`。
- **桌面主进程禁止 `process.chdir()`**：electrobun 的更新器按工作目录读 `../Resources/version.json`，读不到直接抛错，窗口都出不来（2026-11-29 实测）。护栏：`test/unit/utils/desktop-working-dir.test.ts` 扫入口源码。按工作目录解析的新路径，改成走 `getAppRoot()` 或显式绝对路径。
- `npx electrobun build` 打出来的 dev 包只能在仓库里跑：`.app` 被拷到仓库外时 `resolveDesktopWorkingDir` 返回 null，会话起不来。要拷到仓库外（分发 / 给别的机器用）必须用**自包含包**。
- **自包含桌面包**：`bun run build:desktop:bundle`（= `bash scripts/build-desktop.sh --env=dev --smoke`）。它把 node 运行时（`PI_DESKTOP_NODE_BIN` 指定，缺省取 `~/.nvm` 里最新的 v22）、按 `packaging/web-deps.package.json` 隔离安装的 `node_modules/`（上游 CLI 依赖闭包 + 扩展 import 的 npm 包，与 web 发版包同一份清单）和仓库根 `extensions/` 打进 `Contents/Resources/app/runtime/`；入口在找不到仓库根时回退到它（`resolveBundledRuntimeDir`），并通过 `PI_NODE_PATH` 让 CLI 子进程用包里的 node。`--smoke` 把 .app 拷到仓库外的临时目录、PATH 里不放 node 起一遍会话（`scripts/release/smoke-desktop-bundle.mjs`，10 项断言；对普通 dev 包必红）。实测 2026-11-29：完整包 666 MB（含 CEF），其中运行时 289 MB。运行时依赖清单变了（新扩展 import 了新的 npm 包）时重跑即可，`PI_DESKTOP_SKIP_DEPS=1` 可复用已装的 `build/desktop-runtime/node_modules`。
- **签名 / 公证的发行包**：`bash scripts/build-desktop.sh --env=stable --sign --notarize --smoke`。要点：① electrobun 的 dev 渠道不签名，canary / stable 会把完整 .app 打成"自解压包"（`Contents/MacOS` 只剩 launcher，完整包在 `Contents/Resources/<hash>.tar.zst` 里）；构建脚本用 `scripts/release/unpack-desktop-bundle.mjs`（node 自带 zstd）把完整包取到 `build/<env>-<os>-<arch>/full/`，签名、公证、冒烟都针对它，旁边的同名自解压包保持 electrobun 的原样（未签名）。② 签名由 `scripts/release/sign-desktop-bundle.sh` 做，不用 electrobun 自带的（不覆盖运行时里的 Mach-O、dev 渠道不签、公证要 Apple ID 密码）：按 electrobun 的顺序由内向外签（CEF 库 → framework → helper → MacOS → 运行时里的 node / .node → .app），hardened runtime；身份固定为 `~/.agents/config/signing-profiles.json` 的 `pi-agent-chat-macos`（Developer ID Application，SHA-1 `296D6285…`），构建前后各跑一次 `~/.agents/tools/verify-signing.sh pi-agent-chat-macos --identity`（不带 `--identity` 只会打印用法）；公证走 `notarytool` + App Store Connect API 密钥（凭证读 `~/.asc/config.json`，只引用路径），再 `stapler staple` + `spctl -a -vv`。③ **electrobun 只能打宿主机同架构的包**：Intel 版在 Intel 机器上不带 `--sign` 打（`git ls-files -z | tar --null -T - -cf - | ssh <intel> 'tar -x'` 导出源码 → `bun install` → `build-desktop.sh --env=stable`），把自解压包（约 155 MB）拷回本机，`unpack-desktop-bundle.mjs` 解包后在本机签名 / 公证（私钥不离开这台 Mac 的钥匙串）。xyz-mac 从 GitHub release 下载只有 ~13 KB/s：electrobun 的 x64 依赖（`electrobun-core-darwin-x64.tar.gz` 25 MB + `electrobun-cef-darwin-x64.tar.gz` 128 MB，v1.13.1）在本机经代理下载后 scp 过去、解到那边的 `node_modules/electrobun/dist-macos-x64/` 即可（electrobun 看到目录存在就不再下载）。④ 版本号跟 `package.json`（`CFBundleVersion`，解包脚本再补 `CFBundleShortVersionString`），Bundle ID 沿用 `piagentchat.electrobun.dev`。2026-11-29 实测：Apple Silicon 版与 Intel 版各签名 26 项、公证各一次过（提交 c15f9544… / b4fb9f59…），对公证后的包冒烟 10/10（Intel 版在 xyz-mac 原生跑）；产物在 `~/Downloads/pi-agent-chat-desktop-1.1.1/`。⑤ **不要在 bash 脚本运行期间改它**：bash 边读边执行，改完的文件会让后面的步骤被跳过（这次冒烟那一步就这么被吞过一次，提交前又手动补跑了）。⑥ **拷回来的 Intel 包签之前先核对**（2026-11-29 晚重打 1.1.2 时踩的）：拷贝命令带了本机 rsync（2.6.9）不认的 `--info=stats1`，静默失败，`build/stable-macos-x64/` 里留着的是上午的 1.1.1；解包后一看版本号是 1.1.1、没有 LSEnvironment 才发现。现在 `sign-desktop-bundle.sh` 有版本闸（包的 `CFBundleVersion` ≠ `package.json` 就拒签，`PI_DESKTOP_ALLOW_VERSION_MISMATCH=1` 放行），但拷贝仍要核对退出码和目标目录里的 payload 文件名 / 时间戳。那次重打的实测：1.1.2 两架构各签名 26 项、公证各一次过（b8822d21… / ac3a6b24…），对公证后的包冒烟 13/13（新增 GC 开关、回环 socket 两项断言）；arm64 包从交付目录经 `open --env …`（LaunchServices，不经 shell）启动核对过 LSEnvironment 到了 bun、会话起来、页面挂上 socket；产物在 `~/Downloads/pi-agent-chat-desktop-1.1.2/`（旁边的 1.1.1 是会崩的旧版）。Intel 版签名后要用 rsync 送回 xyz-mac 对最终产物冒烟（677 MB 约 50 秒），那边 `~/local/node/bin/node` 是打包用的 node（`PI_DESKTOP_NODE_BIN`）。
- **`dom-ready` 之前不能往桌面 webview 注入 JS**：CEF 的 browser 还没建好时 `executeJavascript` 会命中 `scoped_refptr<CefBrowser>` 的 CHECK，整个主进程 SIGTRAP（不是能 catch 的异常）。窗口一创建系统可能立刻发 `resize`（Intel 13" 上默认 1200x800 的窗口放不下），而 resize 的处理要同步视口尺寸——Apple Silicon 那台屏幕大、从没在启动期触发过，2026-11-29 Intel 版第一次冒烟就崩在这里。`desktop-main.ts` 里所有注入都走 `createWebviewJsQueue`（`shared/lib/webview-js-queue.ts`，就绪前排队、`dom-ready` 后补发），护栏在 `test/unit/utils/desktop-working-dir.test.ts`。
- **桌面启动崩溃（arm64）：触发器是 Electrobun 原生桥上的突发回调，崩在 bun 的 GC 里；修复是 IPC 改走回环 socket，`BUN_JSC_numberOfGCMarkers=1` 是兜底**（2026-11-29 晚 A/B 实锤，见下）。现象：这台 12 线程的 Apple Silicon 上启动后 1~8 秒内主进程段错误，下午 26 份崩溃报告全在这条路径上；2 核的 Intel 测试机 0/32。崩溃点两类：JSC 的 Heap Helper Thread 在并行标记时踩空（`bun+0x2046110`，对应 oven-sh/bun#27312 / #37231 那类跨线程句柄竞态，1.3.9 ~ 1.3.14 都没修），以及 CEF 主线程在 `OnProcessMessageReceived` 里把帧交给线程安全 FFI 回调的那一刻（`bun+0x1358e24`）。也就是说：页面的 RPC 帧经 `__electrobunBunBridge.postMessage` 一串打进来，CEF 线程连续回调 bun，和 GC 撞车。证据（同机、窗口可见、后台启动、负载 5~100）：修复前的构建（旧桥、无 GC 开关）10 次崩 2 次，两个签名各一次；现在的构建（IPC 走回环 socket）16 次 0 崩，其中 8 次带 GC 开关、8 次不带——**开关本身量不出差别，别再把它当唯一依赖**。两个坑：① 窗口不可见（仅后台 / 隐藏）时基线 10 次 0 崩，A/B 必须窗口可见；② 我曾凭"改完 socket 照样崩"的那一次冒烟断言与 IPC 无关，是错的——那次构建 socket 根本没接上（读错了事件字段，页面回退到了旧桥）。规矩：① **别把高频流量放回 Electrobun 的桥**（postMessage / 线程安全回调），旧桥只做兜底；② `BUN_JSC_numberOfGCMarkers=1` 照旧经 `electrobun.config.ts` 的 `postBuild` / `postWrap` hook（`scripts/release/desktop-launch-env.mjs`）写进 Info.plist 的 `LSEnvironment`，直接跑 `Contents/MacOS/bun ../Resources/main.js` 时要自己带上（冒烟脚本带了并断言日志里有 `Bun GC markers limited to 1`）；③ 拿到 `bun-*.ips` 先看故障线程和地址对不对得上这两处，再看主进程日志有没有那一行；④ 再给主进程加 JSC 选项只改 `DESKTOP_LAUNCH_ENV`。
- 5173 没开时桌面端回退到 bundled views：`npx electrobun build --env=dev` 只是把现有 `dist/` 拷进包，`dist/` 过期就会加载旧界面，先 `bunx vite build`。桌面本地模式（经 IPC 连自己进程里的引擎）不需要 Auth Token，`App.tsx` 的 `hasToken` 门对它直接放行（`api-client.ts` 的 `isDesktopLocalMode()`）；浏览器端和"桌面连远程网关"模式（`rpc-websocket-url`）照旧要 token。
- **桌面 IPC 走本机回环 socket，Electrobun 的桥只做兜底**（2026-11-29）：渲染层 ↔ 主进程的 RPC 帧走 `ws://127.0.0.1:<随机端口>/ipc?token=<每次启动随机>`（bun 侧 `src/gateway/desktop-ipc-socket.ts`，页面侧 `src/mainview/lib/desktop-ipc-socket.ts`，`api-client.ts` 的 `setupElectrobunBridge` 接线）。原因：electrobun 1.13.1 的 `OnProcessMessageReceived` 把帧交给线程安全 FFI 回调后**固定 1 秒就释放缓冲**，不等 JS 线程读完（上游 issue #174），负载高时读到已释放内存；上游自家的 RPC 因此走 WebSocket，只把 postMessage 当兜底。要点：① 端口和 token 在 `dom-ready` 时经一次 `executeJavascript`（`window.__piAgentIPCConnect`）交给页面，且只交给内部 URL；② 页面最多等 socket 3 秒，等不到或 socket 断开就走旧桥（`__electrobunBunBridge.postMessage` / `__piAgentIPC`），bun 按当时哪条路通就回哪条；③ bundled 页（`views:`）默认等 socket，dev 页只在 bun 给 URL 打了 `piDesktopIpc=1` 标记时才等——页面来自工作区、bun 来自上次构建，旧 bun 永远不会送端口；④ 排查用 `PI_DESKTOP_IPC=legacy` 关掉 socket；⑤ electrobun 交给 `webview.on` 监听器的是 `ElectrobunEvent`（`{ name, data }`），payload 在 `event.data.detail`，读 `event.detail` 只会拿到 undefined；⑥ `node scripts/release/smoke-desktop-bundle.mjs <app> --in-place` 对仓库里的 dev 包冒烟，断言 socket 挂上且双向有帧（`--in-place` 不查自包含那几条）；⑦ 外部链接（页面里的 target=\_blank / `window.open`）走 `new-window-open`：原生侧已经拦下弹窗，主进程按 `shared/lib/desktop-external-links.ts` 决定要不要交给系统浏览器。**顶层 `will-navigate` 不要拿来拦截外链**：它对 iframe 里的导航一样触发、事件里分不出主框架，聊天里的 HTML / URL / PDF 预览都是 iframe，一拦就是每个预览都弹系统浏览器并重载主视图。这一条改动就是 arm64 启动崩溃的修复（见上面那条）。
- 桌面主进程与 server 一样在启动时预热（`preforkWarmPoolAtBoot`）：实测 dev 包首个会话 350 ms（收养待命进程），冷起 0.9~1.3 s。
- 桌面主进程日志在 `<PI_APP_CONFIG_DIR>/logs/<日期>.log`（`~/.pi/chat/logs`；`LOG_DIR` 可覆盖；`shared/lib/desktop-log-dir.ts`）。**不能写进包里**：工作目录是 `.app/Contents/MacOS`，没签名的 dev 包往里写能写进去（破坏签名封印、重建即清），公证过的包系统禁止改动包内容，`mkdir logs` 直接 EPERM、启动即崩——2026-11-29 首个公证通过的包就是这样冒烟失败的，所以**冒烟必须跑在最终签名 / 公证后的产物上**，不能只跑在中间产物上。排查时想看实时输出就从前台直接跑 `BUN_JSC_numberOfGCMarkers=1 Contents/MacOS/bun ../Resources/main.js`（变量别漏，见上面的 GC 那条）。
- Vite HMR 只覆盖 renderer 页面，不会刷新桌面主进程 bundle。凡是改到 `src/bun/**`、`src/shared/handlers/**`、`src/shared/modules/**`、`src/shared/register-all-handlers.ts`、`src/gateway/**`、`electrobun.config.ts`，或新增/修改桌面 IPC/RPC handler，都必须重建并重启桌面 app。
- 稳定启动桌面端：
  1. 确认端口：`lsof -nP -iTCP:5173 -sTCP:LISTEN` 与 `lsof -nP -iTCP:3100 -sTCP:LISTEN`。
  2. 若 `build/dev-macos-arm64/PiAgentChat-dev.app` 不存在，或改过任何桌面主进程/IPC/RPC 相关文件，先执行 `npx electrobun build --env=dev`（先 `bunx vite build`）。依赖重装后 electrobun 缓存的 CEF 会跟着没，它会去 GitHub 直连下 122 MB（本机极慢）：用代理 `curl -x http://192.168.0.4:7890` 下 `electrobun-cef-darwin-arm64.tar.gz`，解到 `node_modules/electrobun/dist-macos-arm64/`，它看到 `cef/` 就不再下。
  3. 打开桌面端：`open -na /<绝对路径>/build/dev-macos-arm64/PiAgentChat-dev.app --env PATH="$PATH"`。两个坑（2026-11-30 实测）：`open -a` 只认绝对路径，相对路径报 "Unable to find application" 却返回 0；LaunchServices 起的 app 拿不到 shell 的 PATH（`launchctl getenv PATH` 为空），node 装在 nvm 里时 dev 包的 CLI 子进程起不来——所以要把 PATH 传进去（自包含包带 node，不需要）。
  4. 主 checkout 的 `.env` 里有 `LOG_DIR=logs`（相对路径）：桌面 dev 包会按工作目录把日志写进 `Contents/MacOS/logs/<日期>.log`，排查桌面日志先看这里。
- 如果桌面端黑屏、窗口不出现、菜单/剪贴板/窗口 resize 逻辑仍是旧的，先退出旧的 `PiAgentChat-dev` 进程，再重新执行 `npx electrobun build --env=dev && open -na build/dev-macos-arm64/PiAgentChat-dev.app`。
- `npm run dev` / `electrobun dev --watch` 适合调 Electrobun 壳本身，但日常验证 renderer 最新效果时优先用上面的 “5173 + dev app” 流程，避免 watch 进程和现有 web/server 进程互相混淆。
- 桌面 renderer 可通过 `PI_ELECTROBUN_RENDERER` 切换；默认 `cef`，用 `PI_ELECTROBUN_RENDERER=native` 显式回退。语音输入、第三方输入法或文本服务兼容性排查时，可用默认桌面构建验证 `cef` 行为，再用 `npm run build:desktop:native` 或 `npm run dev:desktop:native` 做 native 对照。

### Desktop main-process freshness checks

- 典型症状：Web 端正常，但桌面端仍报旧错误；新 RPC 在桌面端返回 `Method not found: <method>`；菜单、剪贴板、窗口 resize、桌面预览读文件等行为不更新；历史 preview 卡片在桌面端显示旧 fallback（例如 `No path available for preview`）。
- 先判断变更归属：
  - 只改 `src/mainview/**`、CSS、locale、前端 store/component：刷新 5173 或重开 dev app 通常足够。
  - 改 `src/shared/handlers/**`、`src/shared/modules/**`、`src/bun/**`、`src/gateway/**`、`src/shared/register-all-handlers.ts`：必须重建桌面 bundle。
- 标准刷新流程：
  1. `pkill -f '/Users/xuyingzhou/Project/temporary/pi-agent-chat/build/dev-macos-arm64/PiAgentChat-dev.app' || true`
  2. `npx electrobun build --env=dev`
  3. `open -na build/dev-macos-arm64/PiAgentChat-dev.app`
  4. `pgrep -fl 'PiAgentChat-dev|Resources/main.js|bun/index.js'` 确认新进程已启动。
- 若怀疑 bundle 仍旧，检查生成时间和 bundle 内容：`stat -f '%Sm %N' -t '%Y-%m-%d %H:%M:%S' build/dev-macos-arm64/PiAgentChat-dev.app/Contents/Resources/app/bun/index.js`，再用 `rg '<method-or-symbol>' build/dev-macos-arm64/PiAgentChat-dev.app/Contents/Resources/app/bun/index.js` 确认新 handler 已打进桌面包。
- 调桌面专属 RPC 时，必须直接在桌面页验证，而不是只看 Web。CEF devtools 默认端口是 `9223`，可以用 Playwright CDP 连接后在页面里调用 `apiClient.call(...)`，确认运行中的桌面进程真的注册了该 method。
- 这类问题不要先改 preview/card/UI fallback。先证明：session JSONL 是否有数据、前端 store 是否有数据、文件是否存在、桌面 RPC 是否存在。若前三者都正常而桌面 RPC `Method not found`，根因就是桌面主进程 bundle 未刷新。

### Local worktree dev stack

- Worktree 能力归属和目录命名先读 `docs/architecture/worktree-capability-boundary.md`。当前 worktree dev stack 是项目级 orchestration（`scripts/worktree-*.sh`），不是插件能力；运行时是上游 npm 依赖，**没有 paired fork worktree，也没有 yalc**，不要把 fork 配对规则塞进 `pi --worktree`。
- 如果任务需要 app worktree 隔离运行，先读 `docs/workflows/local-paired-worktree-stack.md`（文件名保留历史，内容已更新为 app-only stack）。
- 这类任务需要显式处理：依赖安装策略（`--link` 软链主仓 `node_modules` / `--install` / `--skip-deps`）、`.env`、`PI_APP_CONFIG_DIR`、端口 registry、build/dist、logs/pid、敏感配置和验证流程。`PI_CLI_PATH` 是可选覆盖，缺省解析到 app 自带的上游 CLI。
- 本机 Web dev 默认使用 `scripts/worktree-create.sh` / `scripts/worktree-dev.sh` / `scripts/worktree-common.sh` 管理 stack；端口记录在 `~/.pi/chat/worktrees/registry/`，结构化 stack 视图记录在 `~/.pi/chat/worktrees/<worktree-id>/manifest.json`。
- 旧 `.env` 里的 `PI_BACKEND=pi` 是已删除的 fork 后端、现在是非法值：worktree 脚本重新生成 `.env` 时会自动丢弃它并留注释；手工维护的 `.env` 需要自己删掉或改成 `upstream`/`ion`。
- `docs/workflows/apple-container-paired-worktree-sandbox.md` 是历史容器隔离方案（fork 配对时代），本机多端口、多 worktree 启动以 `local-paired-worktree-stack.md` 为准。

### Remote runtime 架构参考

- 远程 Agent/SSH/server attach 相关设计先读 `docs/architecture/remote-runtime-architecture-comparison.md`。
- 该文档明确区分 `ssh-command`、`remote-agent-child`、`remote-server` 三种 runtime 边界，并对比 Claude Code `ssh` 与 OpenCode `serve/attach` 的配置、密钥、会话、记忆归属。
- **当前状态（上游后端）**：两种 SSH 运行时都在上游原装 pi 上重建了。`remote-agent-child`（Standard SSH）**已于 2026-11-29 在真实主机上验收通过**（Intel Mac `ssh xyz-mac`：bootstrap 上传后 `agent.start` 2.6~2.7 s，23 个扩展、桥通道全部可用；那一轮修掉四个只有真实 ssh 才暴露的问题——启动命令被远端登录 shell 截断、bootstrap 漏传扩展的 npm 依赖、桥 hello 帧在挂监听前被丢、远端扩展清单漏了 `_host`；详见 `docs/workflows/ssh-remote-runtime.md` 的状态横幅）。`ssh-command` 仍只在本机用模拟传输验证过。假 ssh 的集成测试（`test/integration/remote/fixtures/fake-ssh.cjs`）现在按真实 ssh 的行为解析远端命令（target 之后拼成一条字符串交给 shell 切词），别再改回"四段分开"的形状。
  - `remote-agent-child`：app 在本机监听一个 TCP 端口，`ssh -R` 反向转发给远端 CLI，扩展侧桥经 `PI_AGENT_CHAT_BRIDGE=tcp://…` 改走 TCP（本机仍是 fd 3，行为不变）；启动命令模板在 `upstream-remote-launch.ts`，bootstrap 把**上游 npm 包 + 依赖闭包 + 仓库 `extensions/`** 打包上传到 `<REMOTE_CHILD_REMOTE_RUNTIME_DIR>/children/upstream-<sha>/`（`src/sandbox/upstream-remote-bootstrap.ts`），启动前校验远端 node ≥ 22.19；Remote Resource Sync 策略照旧。集成测试：`test/integration/remote/upstream-remote-child-live.test.ts`（假 `ssh` 启动器 + 独立"远端根目录"）。
  - `ssh-command`：`extensions/remote-ssh/`（channel `remote-ssh`：getStatus / configure / disable / testConnection / smokeTest，与 fork 契约一致）；启用时用上游官方工具工厂注入 remote operations **同名覆盖** read / write / edit / ls / find（schema 与返回形状同内置），grep 是自定义 execute，bash 走 bash-ext 既有的 provider 分支；`PI_RUNTIME_KIND=ssh-command` 让本机资源加载全关。
  - **仍不可用**：fork 的 model-proxy 反代认证（fork 核心私有协议，上游没有）——远端 agent dir 要自配 auth / models。
  - **已删除（2026-11-29）**：fork 时代的沙箱子系统——`SANDBOX_ENABLED` / `SANDBOX_PROVIDER=sandbox-box|ssh|cloudflare|local`、`SandboxManager` / `SandboxBoxProvider` / `RemoteSshProvider` / `SandboxRpcClient`、远端 `sandbox-agent.js` 桥（发版包和 Dockerfile 不再带它）、`/root/workspace/sessions` 的沙箱会话读取、gateway 的沙箱文件预览代理、`scripts/remote-bootstrap.sh`。它从未在上游后端上接通过，SSH 场景由上面两种运行时覆盖。`src/sandbox/` 现在只剩 `ssh-args.ts`（ssh / scp 参数构造）、`upstream-remote-bootstrap.ts`、`remote-resource-sync.ts`。**后果**：多用户（`TOKEN_USERS`）部署没有任何进程级隔离，server 启动时会打 SECURITY 警告；要对外多用户必须靠容器 / VM 级隔离。进程池的 key 回到纯 `projectPath`（fork 时代是 `<projectPath>::<userId>`）。
  - 预览 / 文件读取边界不变：远程路径走 gateway 的 `/file` / `/fs` 映射到 SSH 读取，不给浏览器 `file://`。
- 涉及会话历史、memory、plugins、auth proxy 的归属时，以架构对比文档为准。

### Remote runtime 产品语义

- Claude Code `ssh` 类场景的产品语义是“临时远程执行”：把 agent binary/runtime assets 临时部署到远程主机，通过 SSH stdin/stdout 或 tunnel 工作，并把 API auth 反向代理回本机；目标是不用用户先在远程完整安装，也不默认携带本机长期状态。
- `ssh` 主要用于快速在远程项目目录跑任务：远程构建、测试、部署、看日志、临时验证 Linux/GPU/内网环境，或在远程 git checkout 上做短期修改。它不是把本机 memory/skills/rules/MCP/session 全量搬到远程的同步模式。
- Claude/OpenCode `server` / `serve` / `attach` 类场景的产品语义是“远程常驻服务”：远程机器起一个可复用 agent server，session、memory、tools、hooks、MCP、项目配置自然归远程 runtime；本地 UI/client 只是连接和控制。
- pi 的 SSH 默认边界应靠近 Claude-style `ssh`：本地保留 UI、账号认证、最近项目索引和同步管理入口；远程负责项目文件、tool execution、runtime-owned session/memory/skills/plugins。
- 不要把本机扫描到的 skill/memory/rule/plugin 物理路径注入给远程 Agent。若远程需要使用本机资源，必须通过显式 install/import/sync 把经过过滤的 bundle 安装到远程 runtime，再由远程 registry 暴露为可用资源。
- Standard SSH 的本地资源同步入口是 Remote Resource Sync，不是路径透传。MVP 只同步低风险资源：`<PI_AGENT_DIR>/skills/`、`<PI_AGENT_DIR>/agents/`、`<PI_AGENT_DIR>/rules/`；不同步 `auth.json`、`oauth.json`、`models.json`、memory、plugins、MCP、hooks、sessions 或任意本机绝对路径引用。
- Remote Resource Sync 必须写入远端 managed agent root（默认 `<REMOTE_SYNC_AGENT_DIR>`），然后通过远端 child 的 `PI_CODING_AGENT_DIR=<REMOTE_SYNC_AGENT_DIR>` 加载。不要覆盖远端用户自己的 `~/.pi/agent`，除非用户显式配置同步目录并接受其管理语义。
- Remote Resource Sync 必须维护 manifest/hash（当前为 `.remote-resource-sync/manifest.json`），用来判断已同步、缺失、变更和 blocked 项；同步过程要跳过软链、`.env`、密钥文件、`auth.json`、`oauth.json`、`models.json` 等敏感文件。
- 新增 SSH 相关功能时先判断它属于“临时远程执行”还是“远程常驻服务”。如果需求需要自动双向同步、长期远程状态、多客户端共享或团队访问，优先归入 server/attach 语义，不要偷偷塞进 `ssh` fallback。

### Preview / File Rendering 边界

- 预览文件时不要把远程项目路径直接交给浏览器 `file://`。`file://` 只适合本机真实文件，SSH shadow path 或远端绝对路径都会导致桌面端/Web 端出现 `No path available for preview`、broken image 或 renderer load error。
- Web/mobile 的文件预览应统一走 gateway `/file/<encoded-path>` 或 `/fs/<path>`，gateway 负责把 remote project 的本地 shadow path / 远端 absolute path 映射到 SSH 读取。
- 桌面 IPC 没有 HTTP `baseUrl` 时，媒体类预览（image/video/audio/pdf/html）应通过 `file.readBinaryFile` / `file.readFile` RPC 读取，再生成 data URL 或直接渲染内容；不要在 desktop IPC 中新增裸 `file://` 预览路径。
- Explorer 图片预览同样走 RPC：SVG 使用 `file.readFile`，栅格图片使用 `file.readBinaryFile`，这样本地与 SSH 远程项目共享同一套 path resolver。
- 新增 preview 类型时至少覆盖两类测试：gateway remote shadow path → SSH 读取；desktop/RPC path → data URL 或 content 渲染。

### Coordinator 委派索引规则

- `coordinator` 的委派任务索引是父会话感知子任务的持久化入口，存储在父会话目录的 `coordinator-tasks.json`。
- 不要对 stopped/completed/idle 委派任务做时间驱动的静默自动清理；JSONL 会话文件永久保留时，委派索引也应保留到用户或 Agent 明确调用 `session_delegate_remove` / `session_delegate_clear_stopped`。
- `buildPrompt()` 应展示当前 store 中的委派任务，不要按年龄过滤，否则父 Agent 刷新、重连或长时间运行后会失去委派历史。
- 如果将来必须新增清理机制，必须是显式、可配置、可观测的行为，并向前端/父会话发出状态变化事件，不能静默删除。

### Asset Store / 视觉输入规则

- 涉及图片、二进制文件、OCR、视频帧、模型视觉输入、OSS/signed URL 或文件预览的改动，先读 `docs/architecture/asset-store-and-vision-inputs.md`。
- 内部优先沉淀 `AssetRef`；provider adapter 作为最后一层再决定传 base64、data URL、remote URL 或调用视觉 fallback。
- 能插件化的文件处理必须走 `FileResolver` / `AssetStore` / vision provider，不要把 pdf/csv/video/docx/OCR/OSS 等类型逻辑继续硬编码进 `read` 或 CLI `@file`。
- `read` 工具和 CLI `@file` 可以保留 base64 兼容，但文件类型处理应由 resolver 接管，并尽量附带 asset metadata，方便 UI 预览、重放、远程上传和后续视觉工具调用。
- 大文本、CSV、log、JSONL 等非二进制文件也必须走文本 resolver 的共享预算；`@file` 不允许绕过截断把整文件直接注入模型上下文。默认上限与 `read` 对齐：2000 行或 50KB，超出后用 offset/search/parser/resolver 继续读取。
- 项目私有 asset 状态写入 `<PROJECT_USER_STATE_DIR>/assets/...`；不要写进 `~/.pi/chat/config.json`，也不要默认写进仓库。
- 接 OSS/S3/UCloud 等对象存储时必须作为 `AssetStore` backend 接入，默认 signed URL，不能把公网 URL 作为唯一来源；保留本地 fallback 以支持重放和 URL 过期恢复。
- 视觉识别入口必须作为 provider/router 配置处理，不要硬编码进 `read` 或 `@file`。目标路由顺序是 native model vision、OCR、MCP vision、xBrowser/Doubao、Bash CLI provider/fallback；当前如果还没有统一开关，必须在文档和 `pi-expert` 中明确“未实现统一开关”和临时调用方式。
- Bash 可以调用配置好的 CLI 解析图片/视频，但必须使用 allowlisted argv 模板、超时、输出预算和结构化结果；不能把用户路径或 prompt 拼成 shell 字符串，也不能把普通元数据工具伪装成语义视觉能力。

### 配置在哪、界面上怎么看（资源面板）

用户 2026-11-29 问"有没有全局 AGENTS.md 配置、配置界面在哪、Agent 配置在界面上看得到吗"。事实（上游 1.6.1，`dist/core/resource-loader.js`；1.7.0 未变）：

- **上下文文件（AGENTS.md）**：全局 `<PI_AGENT_DIR>/AGENTS.md` + 从 cwd 向上到根的每一级目录（每个目录取第一个存在的：`AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`），按"根方向在前"的顺序生效，内容拼进系统提示词；`-nc` 关掉。所以家目录下的 `~/AGENTS.md` 会对它下面的所有项目生效。改文件后要对运行时 reload 才生效。
- **Agents**：全局 `<PI_AGENT_DIR>/agents/*.md`（source `user`）、项目 `<cwd>/.pi/agents/*.md`（从 cwd 向上找最近的一层，source `project`）、内置（build / explore / plan）。看配置：右侧边栏 **Agent 面板**（来源、文件路径、系统提示词、钩子）。
- **Skills / 提示词 / 主题**：`<PI_AGENT_DIR>/{skills,prompts,themes}/` 与 `<cwd>/.pi/{skills,prompts,themes}/`，外加 settings.json 里 `skills` / `extensions` 的 `+`/`-` 路径。
- **MCP server**：`<PI_AGENT_DIR>/mcp.json`（用户级）与 `<cwd>/.pi/mcp.json`（项目级，要项目 trust 之后才读），键是 `mcpServers`；连接它们的是上游内置的 MCP 扩展（app 不传 `-ne`，内置扩展由上游默认加载；用户可用 settings 的 `-builtin:mcp` 关掉）。工具名 `mcp__<server>__<tool>`；默认 `exposure` 是 `codemode`（经脚本间接调用，不直接进工具表），要直接出现在工具表里就在 server 条目上写 `"exposure": "direct"`。
- **界面入口**：右侧边栏的 **「资源」tab**（`src/mainview/components/resources-panel/`）把上面这些按分区列全——每一项带归属徽标（全局 / 项目 / 上级目录 / 内置）和来源文件路径，点一行看文件内容。数据全是运行时的真实加载结果，不是按目录猜的：
  - `agent.getContextFiles({ sessionId })` → `__host get_agents_files`（上游 `loadProjectContextFiles()`）+ app 侧标注归属（`src/shared/agent/context-file-scope.ts`），并带回 `agentDir` / `projectPath`；
  - `agent.readResourceFile({ sessionId, path })` → `__host read_resource_file`（`extensions/_host/resource-files.ts`）：**只放行运行时当作资源加载过的文件**——上下文文件、Agent 定义、技能 baseDir 之下、全局 / 项目 settings.json；按 realpath 比较，`auth.json` / `oauth.json` / `models.json` / `models-store.json` / `.env` 在任何目录下一律拒绝。扩展入口文件、斜杠命令、MCP 这些"没有可看的文件"的条目只列不读。
  - 不走 `file.readFile` 的原因：网关的路径白名单不覆盖 `<PI_AGENT_DIR>` 下的资源目录（那一层有 auth.json），而放宽白名单等于把机密暴露给浏览器。
- Agents / Skills / 扩展 / MCP 的开关仍在状态面板和 Agent 面板；规则在 Rules 面板、钩子在 Hooks 面板，资源面板底部有跳转。

### Pi Expert 角色同步规则

- 项目级核心 skill/rule 清单见 `docs/workflows/pi-core-skills-and-rules.md`。当前 `.pi/skills` 覆盖目标编写、hooks、Agent 定义、规则编写、验收包、worktree、session context、asset preview；`.pi/rules` 覆盖源码边界、验证顺序、git 安全、移动端 SideNav、session context、远程资源同步、项目状态路径和 UI 验收。
- 这些 `.pi` 资源是本仓项目级默认资源，当前不是底层 runtime 打包的不可删除 built-in；若要升级为真正内置能力，必须迁移到 runtime resource packaging 层并补 loader/parser 测试。
- 全局 Pi 专家角色是 `~/.pi/agent/agents/pi-expert.md`；它必须掌握当前 Pi 框架的配置、模型、代理、preview、hooks、Agent 定义、委派/子任务、插件、worktree 开发流程，以及"运行时是上游 npm 依赖、无 fork/yalc"的现状。
- 维护大纲见 `docs/architecture/pi-expert-knowledge-map.md`。任何改动如果涉及以下内容，必须同步更新该文档和 `~/.pi/agent/agents/pi-expert.md`：OSS/AssetStore/FileResolver、`@file`/`read` 文件处理、视觉 provider/OCR/MCP/xBrowser 路由、模型/auth/settings 配置、Bridge/Preview/Proxy URL、hooks 配置来源、Agent frontmatter 字段、session/委派/subagent/fork 语义、worktree/端口流程、持久化路径。
- 如果新增“使用型 Agent”和“开发型 Agent”，开发型 Agent 必须引用或继承 pi-expert 的知识入口；使用型 Agent 可以只引用必要的运行/配置说明，不需要包含底层构建细节。
- 不要把 OpenCode 风格的 `permission: "*": allow` 当作 Pi Agent 文件格式；Pi Agent 以 `permissionMode` / `permissionProfile` 和 `packages/coding-agent/src/core/agent-types.ts` 的字段解析为准。

### Project Issue Orchestration Agents

- 当前项目级 Agent 放在 `.pi/agents/`，只服务本仓库，不应提升为全局 Agent，除非角色已经抽象成通用能力。
- 项目级 issue 处理 workflow 见 `docs/workflows/project-issue-orchestration.md`；角色提示词只保留入口和职责，流程细节以该文档为准。
- `.pi/agents/pi-issue-leader.md` 是项目 Issue 协调者：负责拉取/理解 issue、拆分并行任务、指定执行 Agent、追踪 delegate、组织 Review、规划合并和 worktree 清理；它不直接写代码、不运行 bash。
- `.pi/agents/pi-worktree-dev.md` 是项目开发执行者：负责单个 issue 的隔离 worktree 开发、端口 registry、依赖/构建、验证和 PR 风格收口。
- `pi-issue-leader` 委派开发任务时默认指定 `agent: "pi-worktree-dev"`；涉及底层框架、Agent 格式、AssetStore/FileResolver、Preview/Proxy、hooks、配置或 worktree 流程时，任务说明必须要求执行者阅读 `AGENTS.md`、`docs/workflows/local-paired-worktree-stack.md` 和 `~/.pi/agent/agents/pi-expert.md` 的相关章节（Pi 专家角色的维护源文件是仓库内 `docs/architecture/pi-expert.md`，全局 `~/.pi/agent/agents/pi-expert.md` 从它安装，不要直接手改全局文件）。
- `pi-issue-leader` 和 `pi-worktree-dev` 默认给完整工具权限；不要通过工具白名单隐藏能力。行为边界写在 workflow/prompt 中，权限层保持足够完整，避免端口诊断、构建、测试、issue 拉取或收口时被卡住。
- 在当前 Agent parser 中，省略 `tools` 表示不限制工具、可使用全部已注册工具；写 `tools` 会变成白名单。项目编排/开发 Agent 不要为了消除 recommended-field 提示而写窄工具列表。
- 每个 issue/PR-style change set 必须有 validation packet：自动测试 case、人工验收 case、证据、negative/edge case 和未测风险。没有 validation packet 不能进入合并；用户可以显式 waive，但不能静默跳过。
- 默认生命周期是 issue/local ledger → branch/PR-style change set → Review → User Acceptance → merge/close issue。merge 后不默认再开 issue；只有遗留、回归、用户新要求或 acceptance 失败时才创建 follow-up issue。
- UI/产品行为变更必须提供可执行的人工验收 case：Setup、Steps、Expected、Evidence、Status。截图或浏览器自动识别只能作为辅助证据，除非用户明确授权代验收，否则人工验收状态仍为 pending。
- 开发结果默认面向本仓库的分支/PR-style change set，不要写成 upstream PR，除非用户明确要求。
- 并行开发必须用 worktree：一个 issue/slice 对应一个 app worktree。改运行时行为的方式是改 app 侧适配层（`src/shared/agent/**`）或仓库根 `extensions/` 下的扩展，而不是改 fork 源码——fork 已经不存在。
- 端口从 `./scripts/worktree-dev.sh list`、`~/.pi/chat/worktrees/<worktree-id>/manifest.json`、`~/.pi/chat/worktrees/registry/*.env`、worktree `.env`、`logs/dev.log` 和 `lsof` 查询；不要让 Agent 猜端口。
- Quick Create 生成项目后的首轮开发必须遵循 `docs/workflows/quick-create-delivery-workflow.md`：生成项目内的 `QUICK_CREATE_DELIVERY.md` 是交付契约；Developer 不能用递归删除作为安装失败的默认恢复手段；没有 validation packet、浏览器验收和临时预览端口说明，不能自称 ready。
- 启动项目 stack 时不要手工复制 env 或猜端口。新建并启动用 `scripts/worktree-create.sh <slug> --dev --start`；启动/修复已有 worktree 用 `scripts/worktree-dev.sh <app-worktree>`；只准备 env/registry 用 `--no-start`。
- 启动脚本会从主仓 `.env` 派生 worktree `.env` 并重写 `PORT`、`PI_CODING_AGENT_DIR`、`PI_APP_CONFIG_DIR`，启动时导出 `VITE_API_TARGET`、`VITE_PORT`、`VITE_AUTH_TOKEN`（旧的 `PI_BACKEND=pi` / 指向 fork 的 `PI_CLI_PATH` 会被丢弃并留注释）。worker 必须在回报里列出这些实际值。
- 默认依赖策略是 `--link`（软链主仓 `node_modules`）；改依赖、lockfile 或 native deps 时才用 `--install`。运行时包版本变化走 `package.json` + `bun install`，不需要任何 link/push 步骤。
- 新增或修改这类项目级 Agent 时，需要同步检查：frontmatter 是否只使用 `agent-types.ts` 支持的字段、是否声明当前项目拓扑、是否包含回报格式、是否避免直接合并/删除 worktree。

### Subagent 产出验证（trust-but-verify）

主 session 通过 `Agent` / `isolation:worktree` 委派任务后，**不得直接采纳 subagent 的报告**。在合并、push、写"Closes #N"之前，主 session 必须自己执行：

- **跑全套测试，不止单个 case**：subagent 经常用 `vitest -t "<name>"` 跑单个测试，会漏掉无关测试被误改的情况。验收前必须 `vitest run <file>` 跑整个文件。
- **逐行审查 diff**：`git diff main..HEAD` 必须由主 session 完整过一遍，确认改动范围匹配 issue、没有无关删除或意外修改。GitHub PR 的 file-changed 视图不能替代本地 `git show <commit>`。
- **验证 commit 真实存在**：subagent 报告"已 commit 到 worktree"时，主 session 用 `git -C <worktree> log main..HEAD --oneline` 确认 commit 哈希、message、stat 都对得上。
- **禁用 sed/awk 改代码或测试**：sed 全局替换会误伤其他代码块（这次 PR #60 误改了 2 个无关测试块，靠逐行 review 才发现）。改源码/测试一律用 Edit 工具的 `old_string`/`new_string`，sed 只允许用于纯文本提取。
- **force push 前必看 diff**：amend + `push --force-with-lease` 之前必须 `git show <commit>` 完整审查；amend 通常意味着前一个 commit 有问题，必须明确问题范围已修复且无新副作用。
- **PR 描述里 "Closes #N" 必须基于测试证据**：复现测试 green 才能写 `Closes`；只基于代码阅读判断的写 `Relates to`。`Closes #N` 会让 GitHub 自动关 issue，如果实际没修，重新打开 issue 比误导更糟。
- **base 落后时优先 rebase，不直接 merge**：分支基于老 main 时，PR diff 会显示大量"假删除"（实际是 main 后来的代码）。即使 GitHub 显示 Mergeable，主 session 也必须先 `git fetch origin && git merge-tree $(git merge-base HEAD origin/main) HEAD origin/main` 做 dry-run，或直接 rebase + force push 让 diff 干净。
- **defer 前必须自己写测试验证**：subagent 报告"issue 第 X 条 defer（设计限制/架构问题）"时，主 session 必须先写一个精确复现测试确认 bug 真实存在再同意 defer。这次 #151 clause 1 被 subagent 误判为"部分修"，实际已完整修复，靠测试定位才纠正。
- **新测试依赖的文件必须被 git 跟踪**：subagent 报告"工作树干净、测试全绿"时，它 worktree 里可能躺着被 `.gitignore` 吞掉的文件（`*.cjs` 规则吞过远程运行时测试的假 `ssh` 夹具），合并到别的检出就红。合入前对它新增的测试目录跑 `git ls-files <dir>` 与磁盘文件对比；`test/regression/agent/isolated-runtime-in-tests.test.ts` 会扫描测试里引用的 `test/…/fixtures/<file>` 是否被跟踪。
- **只在 subagent 自己的 worktree 里绿不算数**：rebase 到主分支后主 session 自己重跑它的全部测试文件 + 端到端（本机用模拟传输验证的能力，还要在主分支检出上再跑一次）。

### CI vs 本地环境差异（"本地绿、CI 红" 防护）

CI runner 是 ubuntu 全新 install，跟本地 macOS dev 环境有关键差异。本地绿不代表 CI 绿；commit/push 前必须逐条核对：

- **CI 安装就是普通 `bun install --frozen-lockfile`**：pi runtime（`@earendil-works/pi-*`）是锁精确版本的普通 npm 依赖，lockfile 提交在仓库里，CI 与本地装到完全相同的版本。历史上 fork 时代的 `scripts/ci-hydrate-yalc.mjs` npm fallback（`.yalc/` 不可达时补装 fork 包）已随 fork 卸载删除；如果再看到"CI 要单独 hydrate 某个本地包"的需求，先怀疑是 fork 依赖悄悄回来了（护栏：`test/unit/utils/no-fork-dependency.test.ts` 会拦 CI/脚本里的 fork 包名）。
- **`release.yml` 的 web-deps 隔离安装版本必须跟 app 对齐**：发布包的 CLI runtime deps 在 `/tmp/web-deps` 单独 `bun install`，里面的 `@earendil-works/pi-coding-agent` 是写死的精确版本；升级 app `package.json` 时必须同步改这个 workflow 里的版本。
- **跨仓库测试不能 hard-code 本地路径**：测试需要读本机其他 checkout 的文件时，必须用 `describe.skip` 在路径不可达时跳过，否则会让整个测试 suite 加载失败（一个 suite fail 会拖累 N 个无关测试的统计）。优先用环境变量提供路径覆盖入口。
- **push 前看一眼最近的 CI run 颜色**：`gh run list --branch master --limit 3`。如果上一个 run 已经红色，你的 commit 推上去也会被同样的红色覆盖；先 fix 红色再推新 commit。这次 merge PR #174 时我信任了 GitHub "Mergeable" 标记没看 CI run 颜色，结果把 fail 的代码 merge 到了 master。
- **CI 结构（2026-12-02 压缩，PR #250）**：`ci.yml` 只有 2 个 job——`Checks, Build & Release shape`（lint + lint:persistence + tsc + vite build + smoke-release-shape，约 1.8 min）与 `Test`（约 5.5 min），加 `e2e.yml` 的 `Playwright E2E` 共 3 个 job（全在 GitHub 云端 `ubuntu-*` 上跑，不占本机自托管 runner）。同 PR 修掉 `bun src/server.ts` 退出不清理 `pi` CLI 子进程的泄漏（`AgentProcessManager.shutdown()` + `SIGTERM`/`SIGINT`；`stopTestServer` 按进程树快照兜底 reap；测试 server 默认 `PI_WARM_POOL=off`），并补了冷起进程 `getActiveToolsOperation` 先 `waitForHostChannel(10s)` 的竞态修复。

## Theme & Design System

### Token Location

All design tokens are defined as CSS custom properties in `src/mainview/index.css` under `:root` (light) and `html.dark` (dark).

### Token Categories

| Category   | Prefix                               | Example                                          |
| ---------- | ------------------------------------ | ------------------------------------------------ |
| Background | `--color-bg-*`                       | `--color-bg-primary`, `--color-bg-elevated`      |
| Text       | `--color-text-*`                     | `--color-text-primary`, `--color-text-secondary` |
| Border     | `--color-border-*`                   | `--color-border-primary`, `--color-border-focus` |
| Accent     | `--color-accent*`                    | `--color-accent`, `--color-accent-muted`         |
| Status     | `--color-success/warning/error/info` | `--color-success`                                |
| Safe Area  | `--safe-area-*`                      | `--safe-area-top`, `--safe-area-bottom`          |
| Spacing    | `--spacing-*`                        | `--spacing-sm`, `--spacing-lg`                   |
| Radius     | `--radius-*`                         | `--radius-sm`, `--radius-xl`                     |
| Shadow     | `--shadow-*`                         | `--shadow-sm`, `--shadow-lg`                     |
| Z-index    | `--z-*`                              | `--z-overlay`, `--z-modal`                       |
| Touch      | `--touch-target-min`                 | `44px` (Apple HIG minimum)                       |
| Transition | `--transition-*`                     | `--transition-fast`, `--transition-normal`       |

### Theme Store

`src/mainview/stores/use-theme-store.ts` — Manages `light`/`dark`/`system` mode, toggles `dark`/`light` class on `<html>`, persisted to localStorage key `pi-theme`.

### Tailwind Integration

`tailwind.config.js` extends spacing with `safe-top`, `safe-bottom`, `safe-left`, `safe-right` using CSS variables. Use `p-safe-top`, `m-safe-bottom` etc. in Tailwind classes.

### Popover / Menu Rules

- Floating dropdowns, anchored menus, and cross-panel popovers should use `src/mainview/components/primitives/AnchoredPopover.tsx`.
- Use local `absolute bottom-full/top-full` positioning only when the trigger and popover share the same small, unclipped `relative` container.
- Do not wrap a `fixed` popover in an `absolute` parent and expect the parent to anchor it; fixed popovers must calculate against the trigger or use `AnchoredPopover`.
- Detailed rules and the current component map live in `docs/ui/popover-menus.md`. Any UI component change that adds, removes, or changes popover/menu behavior must update that document when the pattern changes.

### Button / Icon Density Rules

- Reusable command buttons should use `src/mainview/components/primitives/Button.tsx`, `IconButton.tsx`, or `CopyAction.tsx` before adding raw `<button>` styles.
- Do not use 44px `IconButton size="md"` as the default for every header action. It is for mobile/touch-sized controls and full-window close targets; dense desktop toolbars should prefer 28-32px visual buttons.
- Separate visual density from touch target requirements: card/tool rows can be visually compact, but mobile/touch surfaces still need at least a 44px target.
- Detailed density rules, current component map, and migration checklist live in `docs/ui/button-density.md`. Any UI change that adds or changes repeated button/icon-button patterns must update that document when the pattern changes.

## Responsive Design

### Breakpoints

| Name    | Width       | Store              |
| ------- | ----------- | ------------------ |
| mobile  | < 640px     | `use-layout-store` |
| tablet  | 640–1024px  | `use-layout-store` |
| desktop | 1024–1440px | `use-layout-store` |
| wide    | >= 1440px   | `use-layout-store` |

### Mobile Conventions

- Sidebars become 85% width overlays with `bg-black/50` backdrop
- Chat `SideNav` must render on mobile and tablet. The right-side icon rail is part of the mobile chat contract, not an optional desktop-only affordance.
- Never hide, remove, skip, breakpoint-gate, disable, or materially degrade mobile/tablet `SideNav` as a performance shortcut. This includes avoiding "mobile-only no SideNav" fallbacks, feature flags that silently suppress it, or replacing it with a non-equivalent placeholder.
- Mobile/tablet message history loading must keep `SideNav` behavior intact: as the message list loads older or newer history on demand, the right-side icons should update from the same effective message window and keep active/selection behavior coherent.
- When mobile/tablet `SideNav` feels slow or janky, focus only on performance fixes: virtualization, bounded windows, stable ids, memoization/cache, throttled/RAF scroll sync, scroll-motion tuning, and cheaper icon rendering. Do not solve SideNav performance by removing the rail or reducing its functional coverage.
- Pin/collapse buttons hidden (`max-sm:hidden`)
- QuickActionToolbar only renders on mobile/tablet
- Tab close buttons always visible on mobile (no hover needed)
- Touch targets minimum 44px on all interactive elements
- `viewport-fit=cover` is set, so `env(safe-area-inset-*)` works

### Chat Content Surfaces

Main chat area surfaces must be designed around stable regions, not ad-hoc modal decisions:

1. **Top Toolbar** — token usage, panel toggles, notifications, review/status entry icons. This region should stay stable for chat-scoped previews and only be covered by true workspace/fullscreen workflows. **Since 2026-12-02 (PR-I)** the chat column starts with the **session header** (`components/session-first/SessionHeader.tsx`: ＋ 新会话 / title (click to rename) / 空间·隔离·机器·智能体·模型▾·权限·思考 chips / copy link / pin — the unit at the top is the *session*, there is **no project tab bar any more**; `TabBar` is deleted, projects exist only as a session's space chip, the sidebar's Groups and the home composer's project chips), then the **workspace tab strip** (2026-12-01 PR-E; `components/workspace/WorkspaceTabs.tsx`: 「对话」+ closable panel tabs 文件 / 审查 / 审批 / Bash / Git / 自动化 / 插件 / 状态 … opened from a single「+」, plus a「待处理 N」chip when something waits); the active panel is drawn over the whole content area (`WorkspacePanel`, the chat underneath stays mounted but `inert`). Settings live in the session sidebar header (`settings-open-btn`); adding a project is the home composer's「其它项目…」chip. The legacy right sidebar (`RightSidebar`, 13 tabs) is **hidden by default** (`layout-status-panel-v2`) and still available from the chat header's panel toggle; `openStatusPanel(tab)` routes to the workspace tab when the chat layout is mounted (`useWorkspaceTabsStore.hostMounted`), so old entry points (ResourcePanel quick links, Loop section, ChangeReviewBell) land on tabs.
2. **Content Stage** — message list by default; image/text/markdown/code/file/single-diff previews should render here when they are part of the chat workflow.
3. **Composer Dock** — input/attachment/goal controls. Keep it visible when the user is likely to ask follow-up questions or append selected content; hide it for immersive edit/review workflows.

Surface types:

| Surface                      | Use for                                                                       | Host / current entry points                                                                                                                                                                                      | Composer default |
| ---------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Inline card                  | Lightweight recognition inside message flow                                   | `src/mainview/components/chat/preview/*.tsx`, `src/mainview/components/chat/FileAttachment.tsx`                                                                                                                  | visible          |
| Chat-scoped preview surface  | Image large view, markdown/text reading, read-only code, single-file diff     | Shared chrome: `src/mainview/components/primitives/ContentSurface.tsx`; target host: chat content stage in `src/mainview/layouts/MainLayout.tsx`; current state: `src/mainview/stores/use-chat-overlay-store.ts` | visible/compact  |
| Workspace fullscreen surface | Review, multi-file diff, file editor, running preview, settings/project flows | `src/mainview/components/change-review/ChangeReviewPanel.tsx`, `src/mainview/components/settings/SettingsPanel.tsx`, `src/mainview/components/welcome/SshProjectDialog.tsx`                                      | hidden           |
| Modal dialog                 | Short confirmation, small form, destructive action confirmation               | `src/mainview/components/primitives/ModalDialog.tsx`                                                                                                                                                             | blocked          |

Current scattered preview/editing entry points to check before adding a new one:

- `src/mainview/layouts/MainLayout.tsx` currently hosts `FileOverlay`, `DiffOverlay`, `CodeExpandOverlay`, and `MarkdownExpandOverlay` over the chat area.
- `src/mainview/stores/use-chat-overlay-store.ts` currently models `diff | file | expand | markdown`; new chat-scoped content surfaces should extend or replace this store instead of adding unrelated local state.
- `src/mainview/components/primitives/ImageViewerOverlay.tsx` is body-portaled because message-triggered fullscreen previews must not live inside message rows; it uses `ContentSurface` for shared header/chrome.
- `src/mainview/components/primitives/IframeFullscreenOverlay.tsx` is still body-portaled for embedded HTML/PDF/URL previews, but its chrome is `ContentSurface`; keep `position="fixed"` for this portal path.
- `src/mainview/components/file-preview/FileOverlay.tsx`, `src/mainview/components/diff/DiffOverlay.tsx`, `src/mainview/components/chat/MarkdownExpandOverlay.tsx`, `src/mainview/components/chat/primitives/CodeExpandOverlay.tsx`, and `src/mainview/components/chat/mermaid/MermaidFullscreen.tsx` are chat-area content surfaces and should use `ContentSurface`.
- `src/mainview/components/change-review/ChangeReviewPanel.tsx` is review workflow UI and should not be treated as a small modal or inline preview.

Decision rules:

- Do not create a new `fixed inset-0` surface from inside a message card, preview card, or virtualized row. Hoist it to the chat/layout host or portal to `document.body`.
- If the user is still in a conversational "look at this and ask/follow up" mode, prefer chat-scoped preview and keep the composer visible or compact.
- If the user is editing, approving, rejecting, comparing many files, or running an app preview, use a workspace fullscreen surface and hide the composer.
- If the operation can be answered with one sentence or one button, use `ModalDialog`; do not put rich file content, diff, code editor, or review UI in a modal dialog.
- Any UI change that adds or changes image/text/markdown/code/diff/file/review/preview surfaces must update this section and the current entry-point map above.

### Composer Placeholder / Context Block Rules

Composer-side references must be modeled as structured placeholder/context blocks, not as unrelated ad-hoc strings inserted into the textarea.

Use this rule for selected text quotes, `@file`, future `@agent` references, memory snippets, rules, skills, URL/page captures, screenshots, terminal excerpts, and any other context that should travel with the next user message.

Expected UX:

- Render placeholders in the composer input frame above the textarea: visually part of the input box, but technically outside the raw textarea.
- Render composer tools such as attach, image, goal, future Skill/Agent insertion, and slash helpers in the composer frame action row; avoid floating a separate vertical toolbar beside the input on desktop.
- Default to a compact/collapsed chip or row that shows type, title, source, and a small size/count hint.
- Let the user expand a placeholder to preview the full content inline, then collapse it again.
- Keep the raw textarea focused on the user's own message; do not dump long quoted context directly into the input when a structured placeholder is available.
- Pasting short plain text into the textarea should remain normal text input; pasting long, multiline, or fenced-code text should create a text quote placeholder in the composer frame.
- When a placeholder must serialize into the outbound prompt, use a deterministic renderer per type. Text selections should serialize as fenced code blocks, not blockquote spam.
- Reuse one renderer/store path for all placeholder types instead of creating one-off local state in individual buttons, cards, or message rows.
- Placeholder renderers must use the shared design tokens and dense composer style; avoid nested cards inside the composer.
- The canonical client state is `use-composer-placeholder-store`; selected text, future `@agent`, Skill, slash command, file/image, memory, rule, and diagnostic snippets should extend that store and renderer instead of adding separate composer-side state.

### Settings Surface

- `SettingsPanel` is a full-window overlay surface, not a centered desktop modal.
- Desktop/tablet settings should use the whole app window with a persistent two-level left navigation, full-height content area, and bottom action bar.
- Mobile may keep the compact full-screen overlay pattern with horizontal tab navigation, but it must still respect safe-area and 44px touch targets.

### Safe-Area Rules for Fullscreen Overlays

ALL `fixed inset-0` fullscreen components MUST:

1. Add `paddingTop: "calc(<base-padding>rem + env(safe-area-inset-top, 0px))"` on the header
2. Add `paddingBottom: "env(safe-area-inset-bottom, 0px)"` on the container or footer
3. Close buttons must be minimum 44px touch target (`p-2` + `w-4 h-4` icon = ~40px)
4. Every fullscreen page MUST have a visible close/exit button
5. Message-triggered fullscreen previews must be hoisted out of message DOM via `createPortal(document.body)` or a layout-level overlay host; never render `fixed inset-0` directly inside a message row or virtualized list item.

Files that implement this pattern:

- `src/mainview/components/session-first/SessionHeader.tsx` — 顶部会话头（第 4 期 PR-I 起代替项目页签栏；手机上 44px 触控）
- `src/mainview/components/chat/ChatPanel.tsx` — bottom safe-area
- `src/mainview/components/bash-panel/BashPanel.tsx` — both
- `src/mainview/components/chat/preview/UrlCard.tsx` — fullscreen header
- `src/mainview/components/chat/preview/HtmlCard.tsx` — fullscreen header
- `src/mainview/components/chat/preview/PdfCard.tsx` — fullscreen header
- `src/mainview/components/chat/mermaid/MermaidFullscreen.tsx` — fullscreen header
- `src/mainview/components/project-picker/ProjectPickerDialog.tsx` — mobile view

## Project Structure

```
src/
  gateway/                    # HTTP 路由、WebSocket 处理、IPC 传输、代理注册
  sandbox/                    # SSH 远程运行时辅助：ssh/scp 参数构造、上游 remote-child bootstrap、Remote Resource Sync（fork 时代的沙箱容器提供方已移除）
  server.ts                   # 服务启动入口
  server-config.ts            # 服务配置
  shared/                    # 前后端共享层（Electron main + renderer 共用）
    modules/
      agent.ts               # Agent RPC 类型（含所有 method 的 params/result）
      coordinator.ts         # Coordinator 委派类型
      session.ts             # Session 管理类型
      # ... (17 modules total: bash, change-review, file, git, hooks, lsp, memory, etc.)
    handlers/
      agent.ts               # Agent RPC handler（前端侧，调用 process-manager）
      session.ts             # Session handler
      coordinator.ts         # Coordinator handler
      # ... (17 handlers total: bash, change-review, file, git, hooks, lsp, etc.)
    agent/
      process-manager.ts         # CLI 进程池核心（spawn/kill/restart）+ 组合根
      agent-process-pool.ts      # LRU 进程池管理
      session-message-reader.ts  # JSONL 读取 + 消息缓存 + 消息检索
      event-handler.ts           # Agent 事件分发 + 7 个 Channel handler
      coordinator-handler.ts     # Coordinator 委派/子代理管理
      coordinator-delegate-operations.ts  # 委派操作的提取实现
      agent-start-operations.ts  # 启动流程操作
      agent-stop-operations.ts   # 停止流程操作
      # ... (37 files total: runtime client, channel system, adapters)
    lib/
      project-config.ts      # ~/.pi/chat/config.json 读写（串行队列 + 备份保护）
      session-scanner.ts     # 磁盘 session 扫描器（用于进程恢复）
      logger.ts              # createLogger 工厂
      with-timeout.ts        # Promise 超时包装
      # ... (20 files total: json-to-yaml, linked-projects-config, pi-agent-paths, etc.)
    rpc-schema.ts            # RPC Server/Client 创建工具（shared 根目录）
    register-all-handlers.ts # Handler 统一注册入口
  mainview/                  # 前端渲染层
    index.css                # Design tokens + global styles
    layouts/                 # MainLayout, breakpoint logic
    components/
      chat/                  # Chat UI, messages, previews
      session-first/         # 会话优先侧栏（首页和聊天视图共用）：SessionFirstSidebar / SessionRow / SubagentRow / SessionRail / AutomationsSegment；SessionHeader = 聊天视图顶部的会话头（第 4 期 PR-I，代替项目页签栏 tab-bar/——已删；智能体 / 档位 / 思考胶囊点开能换 = 老的 SidebarBottomControls，K1 删了）
      right-sidebar/         # Status panel (deprecated, merged into status-panel)
      status-panel/          # Agent/Model/Extension/Skill 状态面板
      agent-panel/           # Agent 选择面板
      resources-panel/       # 「资源」面板：一个入口看全会话实际加载的上下文文件 / Agents / Skills / 提示词 / 扩展 / MCP / 设置文件
      workspace/             # 工作区页签条（对话 + 面板页签 + 「+」+ 待处理 N）和面板宿主（第 2 期 PR-E）；PluginPanelFrame = 插件 UI 面板的沙箱 iframe（第 4 期 PR-H）
      automations/           # 自动化面板（loop-scheduler 任务一览 + 新建 / 编辑；第 3 期 PR-F）
      change-review/         # 变更审查面板
      model-picker/          # 模型选择器
      project-picker/        # Project selection dialog
      bash-panel/            # Terminal output
      settings/              # Settings modal（整窗覆盖层；tab id 在 settings-tabs.ts，分区内容在 sections/：机器 / 默认空间 / 扩展与资源 / 外部 Agent）
      diff/                  # Diff viewer
      file-preview/          # File preview overlay
      home/                  # 会话优先首页：HomeLayout / HomeView（输入框 + 参数胶囊 HomeChip）
      explorer/              # 文件浏览器侧栏
      git/                   # Git 面板（分支选择/提交）
      hooks-panel/           # Hooks 面板
      memory-panel/          # Memory 面板
      rules-panel/           # Rules 面板
      snapshot-panel/        # Snapshot 面板
      primitives/            # 基础 UI 组件
      debug/                 # 诊断面板
      rpc-panel/             # RPC 调试面板
      theme/                 # 主题切换
    stores/                  # Zustand stores (45 files: 27 stores + 18 helpers)
    hooks/                   # Custom hooks
    lib/                     # API client, i18n, logger
    utils/                   # 工具函数（clipboard, constants, file-utils 等）
    locales/                 # i18n 翻译文件（en/ + zh-CN/）
```

## RPC 架构

前端通过 WebSocket 与 CLI 子进程通信，分层如下（默认 upstream 后端）：

```
前端 UI (StatusPanel, ChatPanel, ...)
  │
  ├─ apiClient.call("agent.xxx", params)        # src/mainview/lib/api-client.ts
  │     │
  │     ▼
  ├─ RPC 类型检查                                # src/shared/modules/agent.ts (类型定义)
  │     │
  │     ▼
  ├─ Handler 处理                                # src/shared/handlers/agent.ts
  │     ├─ 前端逻辑（如 project-config 读写）
  │     └─ 转发到 CLI 进程
  │           │
  │           ▼
  └─ AgentProcessManager (组合根)               # src/shared/agent/process-manager.ts
        ├─ SessionMessageReader                  #   JSONL 读取 + 消息缓存
        ├─ AgentEventHandler                     #   事件分发
        ├─ CoordinatorHandler                    #   委派/子代理管理
        ├─ createRpcClient → UpstreamRpcClient   #   src/shared/agent/upstream-backend/（PI_BACKEND=ion 时走 ion-backend/）
        ├─ spawn CLI 进程（node <cli> --mode rpc [--no-mcp] [--approve|--no-approve] -e <app 自带 extensions>...；不传 -ne，用户扩展由上游发现）
        └─ 事件路由（handleEvent → agent-event-routing）
              │
              ▼
        upstream CLI (@earendil-works/pi-coding-agent)  # node_modules/.../dist/cli.js
          ├─ rpc 命令路由
          ├─ session 生命周期（标准 v3 JSONL）
          └─ extension/Skill 加载（-e 注入的 app 自带扩展 + 上游自己的发现：用户目录 / packages / 项目级 / 内置）
```

### Channel 通信机制（fd 3 桥）

App Server 通过 `callChannel()` 与 CLI 进程内的 extension 通信（`file-review` / `bash` / `hooks` / `lsp` / `coordinator` / `goal` / `learning` / `rules-engine` / `loop-scheduler` 等场景）。上游原装 pi 没有 channel 机制，这套能力由 app 自建：

```
App Server (handler)
  │
  ├─ manager.callChannel(sessionId, channelName, method, params)
  │     │
  │     ▼
  ├─ UpstreamBridge：写一行 JSON 到 CLI 子进程的 fd 3        # src/shared/agent/upstream-backend/upstream-bridge.ts
  │     │     帧：{ t:"call", id, channel, data:{ __call: method, invokeId, ...params } }
  │     ▼
  └─ CLI 进程内 extensions/_compat/bridge.ts（扩展侧桥，globalThis 单例）
        └─ 按 channel 名分发给扩展的 ServerChannel handler
              └─ 回包写回 fd 3：{ t:"reply", channel, data:{ ...result, invokeId } }；主动推送 { t:"push", channel, data }
```

**关键点**：

- spawn CLI 时 `stdio` 是 `["pipe","pipe","pipe","pipe"]`（第 4 根 = 子进程 fd 3，双工）；没有第 4 根管道时 channel 维持"不可用"桩。
- 扩展经 `api.registerChannel(name)`（兼容层）注册，桥向 app 发 `hello` 通告"已注册集合"；`agent.getChannelCapabilities` 以这个集合为准（有则 available、无则不可用），面板"有则显示、无则消失"。
- hello 在 CLI ready 之后陆续到达：能力表是异步长出来的，测试里要轮询（`wait-for-condition.ts`），不要在 `agent.start` 之后只读一次。
- 保留 channel（`__ui` / `__app` / `__host` / `__panels` / `__bridge`）是 app ↔ 扩展的内部通道，不是插件能力，不进能力表；名字的唯一来源是 `src/shared/agent/upstream-backend/bridge-channels.ts`（`__panels` = 插件 UI 面板，见下方「会话优先首页」PR-H 条和 `extensions/_compat/README.md`）。
- Channel 调用是同步的（fd 3 排队），Agent streaming 时 channel 调用会排队等待。
- Channel 名称与方法的静态清单在 `src/shared/constants/channel-methods.ts`（键是扩展真实注册的名字；`bash-ext` / `hooks-engine` 是 ion 后端自己的别名，不要加回这张表）。
- 桥上 `registerChannel` 是"同名替换"语义：两个扩展共用一个 channel 时用 `extensions/coordinator/shared-channel.ts`。
- 历史会话里的 `channel_data` 条目（fork 时代走 stdout）仍可被 JSONL fallback 读取；上游后端不再产生这种条目。

**Channel vs 直接 RPC 的选择**：

- 简单 CRUD（不依赖 CLI 状态）→ 直接 handler 处理
- 需要 CLI 内部数据（快照、文件树、extension 状态）→ channel 调用
- 上游没有的 fork-only RPC（设置、面板资源、树导航……）→ `extensions/_host` 的 `__host` 通道
- Agent 不在时可用 JSONL fallback（从 session 文件读取持久化记录）

### Session JSONL 数据格式

Session 文件（`<sessionPath>`）是 JSONL 格式，每行一个 JSON 条目。上游 CLI 写标准 v3 会话文件；下表含 fork 时代 core / extension 写入的历史条目类型（历史会话中仍存在；`leaf_pointer` / `step-snapshot` 由 fork core 写入，上游 core 不再产生）：

| 条目类型     | `type` 字段                                                              | 用途                                                                                                                                                        | 写入方                |
| ------------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| 消息         | `"message"`                                                              | 用户/助手消息                                                                                                                                               | CLI Agent             |
| 叶子指针     | `"leaf_pointer"`                                                         | 分支末端标记（fork-era core；上游用 fork 模型导航，历史文件中的旧指针只作兼容读取，切换到上游前用 `scripts/migrate-sessions.mjs` 处理）                     | fork CLI Agent        |
| 步骤快照     | `"step-snapshot"`                                                        | 每轮操作的文件树快照 hash（fork-era core）                                                                                                                  | fork CLI Agent        |
| 模型切换     | `"model_change"`                                                         | 模型切换记录（`previousProvider/previousModelId` 记来源模型；`source` 为 `set`/`cycle`/`init`，`init` 是新会话初始模型记录，UI 不渲染为切换通知）           | CLI Agent             |
| 文件变更记录 | `"custom"` + `customType: "file-review-turn"`                            | 一轮操作改了哪些文件                                                                                                                                        | file-review extension |
| 审批记录     | `"custom"` + `customType: "file-approval"`                               | 文件审批/驳回记录                                                                                                                                           | file-review extension |
| 续跑标记     | `"custom"` + `customType: "run_resume"`                                  | 界面上的「已继续」胶囊（data = trigger / kind / toolCalls）；给模型看的同名 `custom_message` 另有一条，不投影给界面                                         | run-resume extension  |
| 续跑簿记     | `"custom"` + `customType: "run_resume_started"` / `"run_resume_settled"` | 每轮开始 / 收尾的正证，判定上一轮怎么结束用；界面不显示                                                                                                     | run-resume extension  |
| 智能体选择   | `"custom"` + `customType: "agent_selected"`                              | 这个会话用的是哪个智能体（`data` = name / tools? / at；回默认也记一条）。重开时 `session_start` 按最后一条恢复系统提示和工具；`getLatestAgentChange` 也读它 | `_host` extension     |
| 通道数据     | `"channel_data"`                                                         | App Server ↔ CLI 通信（fork-era；上游后端走 fd 3 桥，不落这种条目）                                                                                         | fork CLI              |

**JSONL 读取工具**：

- `src/shared/agent/session-message-reader.ts` — 消息读取 + 缓存
- `src/shared/handlers/change-review.ts` 中的 `readPendingFromJsonl()` — 解析 file-review-turn + file-approval 计算待审查文件

### 新增 RPC 命令的步骤

1. **`src/shared/modules/agent.ts`** — 添加 RPC 类型定义（params + result）
2. **`src/shared/handlers/agent.ts`** — 注册 handler（前端侧逻辑）
3. 如果需要持久化 → **`src/shared/lib/project-config.ts`**（config.json 读写）
4. 如果需要 CLI 侧逻辑 → 上游 CLI 已支持的命令走 `src/shared/agent/upstream-backend/` 的映射；上游没有的命令在 `extensions/_host/index.ts` 加一个 `__host` 方法（返回形状照 fork 的 rpc-mode，错误文案也照搬），app 侧在 `upstream-rpc-client.ts` 经 `callHost` 调用，**没有 fork 源码可改**。上游确实做不到的（没有等价 API）保持显式 not implemented 并在方法注释里写清原因，不要伪造假成功。

### 终端客户端（`cli/`，2026-11-30 新增，P0）

`node cli/pi-chat.mjs`（= `bun run chat`）在终端跟**整套架构**对话：连的是 app server 的 WebSocket（和网页前端同一套 RPC，`ws://host:PORT/ws?token=`），不是上游 pi 的进程内 SDK，也不自己 spawn `pi --mode rpc`——扩展、权限、file-review、run-resume 都经 server 生效。施工图与分期在 `docs/plans/2026-11-30-cli-mcp-headless-surface.md`（P1 = MCP server + `coordinator.*` RPC，后者见下面「无头委派 RPC」）。

- **两种形态**：一次性 `-p "<任务>"`（跑完退出；stdout 不是终端时自动 `--json`：每行一个 JSON 事件，最后一行 `result` 带 `answer`（= 最终回答，和 MCP 的 `send` 同名；`text` 保留给老脚本）、`sessionId` / `sessionPath` 供脚本接 `--session`）和 REPL（`/help` 看命令：`/sessions /switch /new /model /compact /stop /status /review /approve /reject /resume /todo /quit`；流式中直接输入 = steer；Ctrl-C 停本轮、空闲时退出；Ctrl-D 退出）。连接：`PI_CHAT_URL`（默认 `ws://127.0.0.1:3100`）/ `--url`，`PI_CHAT_TOKEN`（只经 env，永不打印、不落盘）。退出码：0 完成 · 1 没正常收尾（中止 / 出错 / 截断）· 2 用法错误（含找不到 / 无权使用会话）· 3 连不上 / 鉴权失败 / 断线重连失败 · 4 等收尾超时（会话仍在跑）。
- **分层**（`cli/lib/*.mjs`，依赖只有现有的 `@dyyz1993/rpc-core` + Node ≥ 22 的全局 `WebSocket`）：`events.mjs`（事件 → 累积器 + 渲染动作）、`ui-request.mjs`（UI 请求的终端形态与应答 payload）、`args.mjs`、`client.mjs`（rpc-core 之上的一层：token、重连、订阅分发）、`session.mjs`（建会话 → 订阅 → 发送 → 等 `agent_settled`，UI 请求应答）、`commands.mjs`（`/` 命令 = RPC + 格式化）、`render.mjs`（人读：正文走 stdout、其余走 stderr；`--json`：全部 JSON 行）。
- **实测事实（2026-11-30，踩过的坑，改之前先看）**：① rpc-core 的 `EventHandler` 收到的是**整个事件帧** `{type:"event", eventType, payload, metadata}`（载荷在 `.payload`），且同一 eventType+filter 再次 `subscribe` 是**替换处理器**——所以 `client.mjs` 每个 key 只订阅一次、自己分发；② rpc-core 必须按**包名** `import("@dyyz1993/rpc-core")`（exports 的 `import` 条件落到 `dist/index.js`）；`createRequire().resolve()` 解析到 `src/index.ts`，Node 20~25 都拒绝给 node_modules 下的 .ts 做类型剥离；③ filter 只对 `metadata` 匹配（server 广播 `agent.event` 时 metadata = `{sessionId}`）；④ Node 自带 WebSocket 对 401 只报 "Received network error or non-101 status code"，看不出状态码——连接失败后再发一次 HTTP GET 区分"server 没起"和"token 不对"；⑤ `extension_ui_request` 的 id 字段就叫 `id`（`agent.respondUI` 的参数才叫 `requestId`）；应答形状按**上游解析器**：confirm → `{confirmed}`、select / input / editor → `{value}`（都不包 `action`），askUserQuestion → `{action:"responded", answers}`，取消 → `{cancelled:true}`；⑥ server 没有事件重放：重连后 `agent.getState()` 不在跑就按收尾处理（notes 记一笔），`pendingUIRequests` 里未答的重新问；⑦ 非 TTY 下答案从 stdin 读：没人等时行要攒进有界积压队列（驱动脚本会在 CLI 重新提问之前就写答案）；⑧ 终端模式 readline 回车自带 `\r\n`，入口不再补换行；⑨ app 的 `bash` 工具是 bash-ext 给的，`description` 必填——假模型发工具调用别漏；⑩ `TOKEN_USERS` 下 `project.scanSessions` 列的是项目里全部会话，归属检查在 `agent.start`（回 `Forbidden: session belongs to another user`），CLI 翻成"无权使用会话"、退出码 2；⑪ 权限审批（permissions 扩展经 `extensions/_compat/permissions/ask-permission.ts` 发出：`askUserQuestion` + `permissionMeta.type === "permission_runtime"`，单题 id `permission`，选项标签自带编号 "1. Allow once" / "3. Deny once"…，扩展按 selected 里的**完整标签**匹配）在终端按权限样式渲染：先亮出要放行的命令 / 路径（`permissionMeta.metadata.command`），选项按编号列出，`y` = 允许一次、`n` = 拒绝一次、数字 = 第几个选项（`cli/lib/ui-request.mjs` 的 `isPermissionAsk`）；应答仍是 `{action:"responded", answers:{permission:{selected:[完整标签]}}}`。
- **测试**：单测 `test/unit/cli/`（假连接 / 内存版 rpc-core）；集成 `test/integration/cli/`（spawn 真 CLI × `startTestServer` 隔离真 server × 假模型，零 token：全链路、`--session`、ask-user-question 应答、Ctrl-C、server 中途重启重连后接着聊、TOKEN_USERS 隔离；`json-jq.test.ts` 在 bash 里用**真 jq** 消费 `--json`，没有 jq 的机器跳过）；`test/helpers/integration-server.ts` 为此新增 `env`（TOKEN_USERS 等）和 `tmpDir`（同目录重启）两个选项；假模型与"把隔离 agent 目录指到假模型"（`startMockModel` / `pointAgentDirAtMock`：models.json 只剩 mock、删掉拷进来的 auth.json）在 `test/helpers/mock-model.ts`，CLI 侧和 server 侧的集成测试共用。跑法 `bunx vitest run test/unit/cli test/integration/cli`。REPL 的终端行为（流式、Ctrl-C、Ctrl-D、权限审批的 n / y、提问的 1a）用 `bun scripts/acceptance/run-repl-pty-smoke.ts [--out <dir>]` 做自动化验收（`expect` 驱动真 pty，`scripts/acceptance/repl-pty-smoke.exp`；断言放行的命令真的执行了、token 不进终端记录；产物是完整 pty 记录 + summary.json；需要 expect，macOS 自带，所以不进 CI）。
- **测试侧的坑**：假模型和测试跑在同一个进程里——用 `spawnSync` 跑被测的 CLI / bash 会堵住事件循环，假模型无法应答，表现为 CLI 等到超时、退出码 4。一律用异步 `spawn`。
- **改动同步**：改事件解析、应答形状、退出码、`--help` 或 `/` 命令时，同步 `test/unit/cli` 对应文件与本节。

### 无头委派 RPC（`coordinator.*`，2026-11-30 新增，P1 server 侧）

`coordinator.delegate` / `delegate_send` / `delegate_status` / `delegate_list` 让 CLI / MCP 这类无头客户端能像模型调 `session_delegate*` 工具一样创建和操作委派：`src/shared/handlers/coordinator.ts`（接线 + 超时）→ `src/shared/agent/coordinator-rpc.ts`（可测的转发 / 回包整理）→ channel `coordinator`（`extensions/coordinator/handler.ts`，现有 9 个方法一个没改）。这四个名字原先只在 `modules/coordinator.ts` 里有声明、既没进 `RPCMethods` 也没 handler。

- **参数约定**：四个方法的 `sessionId` 都是**发起委派的父会话**（与 agent.\* 一致；多用户部署的归属闸门 `isRequestAllowed` 按 `params.sessionId` 查，所以 bob 借 alice 的会话发委派是 403），子会话叫 `targetSessionId`。
- **行为**：扩展的 `session_delegate` 失败时不抛、回 `{sessionId:"error-…", error}`，RPC 把它翻成抛错（不把失败伪装成结果）；桥回包的 `invokeId` 剥掉再返回；父会话的 agent 没起时 `callChannel` 会经 `ensureManagedClient` 把它拉起来，委派照常成功；委派子会话 id 形如 `sess_coord_*`；工具的 `worktree` 没暴露（它在 CLI 进程的 `execute` 里建，channel handler 不经过那段）。其余五个声明（`delegate_stop / remove / clear_stopped / fork / sync`）仍只有声明没 handler——别当它们能用。死方法 `agent.replayHoldEvents` 已删。
- **测试**：`test/unit/server/coordinator-rpc.test.ts`（转发 / 回包整理）、`test/integration/server/coordinator-rpc.test.ts`（隔离真 server：创建 → `coordinator.session_created` → list / status / send、agent 未起时自动拉起、TOKEN_USERS 403）。改委派 RPC 的参数或回包形状时同步这两处和 `docs/architecture/pi-expert.md`（全局 pi-expert 从它安装）。

### 需求流水线（`extensions/requirements`，2026-12-10 新增，实验阶段）

用户 12-10 口述的节奏：三个需求入口 → 一个智能体协调判断排期进看板 → **总控 = 一个定时任务**（拉取与规划 → 梳理与转化 → 写文档移交并创建执行 Agent → 快速小模型验收，由它判断要不要打扰用户）→ 发布 → 闭环机器人（机器人不需要太强）。落地方式（详见 `extensions/requirements/README.md`）：

- **一条需求 = 一份 Markdown 文档（事实源）**：`<PROJECT_USER_STATE_DIR>/requirements/REQ-<n>.md`（`store.ts`），头部一行一个字段、值是 JSON（机器读），正文是渲染（人读）。原始反馈一字不改；机器人每一步、用户每个决定（原话）都进「全部记录」。同目录 `inbox.jsonl` = 三个入口的原始反馈。按 git 根目录识别项目（`_compat/storage.ts` 的 `resolveProjectIdentity` + `encodeProjectPath`），同一仓库的 worktree 共用一份。
- **确定性的事交给代码，判断交给模型**（`pipeline.ts` 的 `advance()`）：代码做拉取（时段 + 并行 / 会话 / 空间额度）、认领执行 / 验收会话（读总控会话里 coordinator 记的 `coordinator_delegate` 条目，按任务里的 `REQ-n` 对号；用过的会话记在 `sessions` 里，不会被认领两次）、读回报（子会话的 `<delegate-reply>`；子会话没回报时 app 的兜底回执也走这条通道 → 催它补，三次就卡住）、套用验收结论、`git merge --no-ff` 回主分支并回收 worktree、套用用户决定、超时兜底；模型做梳理（`requirement_sort`）、移交文档（`requirement_handover`）、验收判断（回报一个 JSON）、发版说明。**派活和发返工要求也在代码里**：`requirement_dispatch` / `requirement_rework` 经 coordinator 扩展的进程内入口（`globalThis.__piAgentChat.delegateTask` / `sendToSession`，`extensions/coordinator/types.ts` 的 `CoordinatorInProcessApi`；和 `session_delegate` 工具是同一段代码 `dispatchTask()`）把任务派出去，总控只要报需求编号——实测小模型自己调 `session_delegate` 会改写任务、把智能体名字写成不存在的；`replyMode: auto` → 子会话回报会把空闲的总控叫醒。coordinator 的进程内入口不在时退回到让模型自己调。
- **分流**：验收通过且小模型判 `needs_user` → `verify`（待定 · 等你验收）；不需要用户 → 直接合并、挂「已完成」；验收没过 → 返工（同一个执行会话，`maxRework` 次）；合并冲突 → 交回执行 Agent 在它的隔离空间里把主分支并进来再合（主检出不干净 / 没停在主分支时不合，标成卡住并在每次到点时自动重试）；用户点头 / 打回 / 取消走 `decide()`（原话进文档，`appliedAt` 保证只套用一次）。
- **按项目选择启用**：项目里有 `.pi/requirements.json` 才注册工具（`isRequirementsEnabled`），普通项目的会话里不多出这 12 个工具。配置：`mainBranch` / `limits` / `maxRework` / `agents` / `models`（`bot`、`executor`）/ `timeouts` / `autoMerge`。
- **机器人定义**在 `extensions/requirements/agents/`（需求录入机器人 / 总控 / 执行者 / 验收机器人 / 发版机器人），**靠 `tools` 白名单限制能力**（总控没有 read / bash，也没有 `session_delegate`，只梳理、写移交文档、报编号）；装进项目的 `.pi/agents/` 才能用（实验脚本代劳）。小模型靠 `agent.setModel` / `session_delegate` 的 `model` 参数指定——智能体文件里的 `model` / `tier` 字段目前不生效。
- **定时**：loop-scheduler 只能往当前会话发提示词、不能按任务绑智能体（见「会话优先首页」的没做），所以实验里由 `scripts/requirements/run.ts` 代替定时任务发那句话。
- **顺手修的底层 bug**：`src/shared/agent/coordinator-delegate-operations.ts` 的 `ensureAsyncDelegateReplyTools` 把 `switchAgent` 返回的**智能体白名单**当成子会话**当前激活的全集**——给没有白名单的智能体（比如 `pi-worktree-dev`）派活时，子会话的工具被收窄到只剩 `session_delegate_send`（2026-12-01 `switchAgent` 落地后就是这样；实测子会话里 `bash` 报 "Tool bash not found"）。现在空白名单 = 不限制，什么都不补。
- **测试**：`test/unit/extensions/requirements/`（文档读写、存储、推进逻辑：并行额度 / 拉取时段、返工、合并冲突、回报读不懂、没回报、用户打回 / 取消、发版）、`test/integration/coordinator/delegate-operations.test.ts`（多了"没有白名单时不改子会话工具"）、`test/integration/extensions/requirements/requirements-pipeline-live.test.ts`（零 token 全流程：隔离真 server + 真 CLI + 剧本假模型 `test/helpers/requirements-fake-model.ts`，约 45 秒）。实验脚本和真模型跑法见 `scripts/requirements/README.md`。**先用剧本假模型把接线跑通，再上真模型**：这次它免费抓出三个问题（角色识别、梳理后不写移交文档会从待办里消失、上面的工具收窄 bug），而且把真模型的行为（派完活就结束等回报）写回剧本之后，"认领时间"那个问题在零 token 测试里也能复现。真模型另外抓出的六个问题见下面「实测」。
- **没做**：界面和 RPC（看板只有工具 / 脚本能看）、社媒 / 需求收集 / 宣发机器人、GitHub / 邮箱 / 反馈表单的真实接入、经 ACP 接入的执行者、凭证只给机器人「可以用」、需求收集的 MCP、定时任务绑智能体。
- **实测（2026-12-10，xyz-mac 隔离环境，机器人 = 网关 `glm-5.3-flash`、执行 Agent = `glm-5.4`，证据在 `~/.agents/projects/pi-agent-chat/evidence/2026-12-10-requirements-pipeline/`）**：
  - **零 token 全流程**：约 50 秒、9~11 个会话、0 次工具失败、0 次问用户；剧本里 REQ-3 的执行 Agent 第一次只回报不提交，验收机器人看了分支判不通过，返工要求把它叫醒、真做之后再验收通过——返工这一段在测试里也真的走到了。
  - **主场景（6 条反馈）**：录入 2 分钟 → 3 条需求（GitHub 的「+1」并进免运费那条、X 上的吐槽并进价格格式那条、一个提问丢掉）；总控梳理时自己定了「满 99 含 99」并把理由写进文档；两条并行执行、第三条等额度空出来再拉；**3 条全部发版 `v1.0.0`**，每个分支上是执行 Agent 的真实提交（测试从 8 个加到 16 / 21 个），`--no-ff` 合回 main，隔离空间全回收。用时 **42 分钟**、11 个会话、158 次模型请求、输入 71 万 token（缓存读 275 万）+ 输出 16.8 万、179 次工具调用（2 次失败都是"没先读就改"，自己纠正了）；**中途向用户要批准 0 次，用户只做了 3 次"验收通过"**。慢的原因：网关忙时 glm-5.4 一轮要想 4~5 分钟（thinkingLevel=off 也照样输出 thinking），最慢的一条执行了 26 分钟。
  - **偷懒的执行者**（一行不改却回报"做完了、测试全过"）：小模型验收**两次都识破**——"所称的提交、文件、测试均不存在，req/1-1 与 main 指向同一 init 提交，运费逻辑完全未改"；返工一次还是假的 → 卡住等你处理，**什么都没合并**。6.7 分钟、45 次请求。
  - **合并冲突**（执行期间主分支被改了同一处）：验收通过 → 你点头 → 合并有冲突 → 主分支自动恢复原样 → 返工要求叫醒执行 Agent → 它把 main 并进自己的分支解决冲突 → 再验收（还发现移交文档里的"10 元"已被主分支改成 8 元）→ 你再点头 → 合并 → 发版 `v0.1.0`。14.4 分钟、81 次请求、你点了 2 次。
  - **真模型才暴露、已修的问题**（各有回归测试）：① 派完活就结束等回报的总控，被回报叫醒时才认领会话——认领时间要以派发为准；② 小模型自己调 `session_delegate` 会改写任务、把名字写成 `executor` → 派活收进代码；③ 给空闲的子会话发消息只入队、叫不醒它（steer / followUp 的语义）→ 新增 `mode: "prompt"`，`requirement_rework` 用它；④ 回报恰好落在总控忙碌的那几秒会被排队、事后不把它叫醒（主场景里一条验收结论因此等了 25 分钟）→ 实验脚本改成按点叫总控（产品里的定时任务就是这个兜底）；⑤ 小模型会猜 `mode: "auto"`（已当成"不覆盖"）；⑥ 执行 Agent 结束却没回报 → 用 app 的兜底回执催它。
  - **小模型的判断质量**：录入并重复并得对、会标"需要确认"；总控梳理会把默认决定和理由写进移交文档；验收每条标准都附自己重跑的证据（隔离空间里跑 `node -e` / `npm test` / DOM 桩），还会指出执行方如实说明的局限（"仓库里没有独立结账页"）。

### MCP 服务端（`cli/mcp-server.mjs`，2026-11-30 新增，P1）

`node cli/mcp-server.mjs`（= `bun run mcp`）把 app 当成外部 Agent（Claude Code / Codex / Cursor…）的工具：stdio 上的 MCP JSON-RPC，16 个工具（`cli/lib/mcp-tools.mjs`：会话 `sessions_list / session_create / messages / status`，对话 `send / steer / abort / compact / models / set_model / resume`，审批 `respond_ui / review_pending / review_approve / review_reject / snapshot_rollback`），每个都是 app server WS RPC 的薄封装（和网页 / CLI 同一套 RPC）。协议用 `@modelcontextprotocol/sdk` 的低层 `Server` + `StdioServerTransport`（唯一新增的 npm 依赖，devDependencies，钉在锁文件里本来就有的 1.29.0——它原本是别的包的间接依赖；别升，升了会连带重排 zod / ajv 的提升位置）。配置写在外部 Agent 自己的 MCP 配置里：

```json
{
  "mcpServers": {
    "pi-agent-chat": {
      "command": "node",
      "args": ["/abs/path/pi-agent-chat/cli/mcp-server.mjs"],
      "env": { "PI_CHAT_URL": "ws://127.0.0.1:3100", "PI_CHAT_TOKEN": "<AUTH_TOKEN>" }
    }
  }
}
```

- **语义**：`send` 默认阻塞到收尾（`{answer, toolCalls, usage}`；同会话的多个 `send` 串行排队），`waitForSettled=false` 立即返回 `queued`；超时**不中止**会话，返回 `status:"running"` 让外部 Agent 用 `status` / `messages` 轮询。权限 / 提问请求在 `send` 里**不自动应答也不自动取消**（`sendAndWait` 的 `deferUi`）：外部 Agent 用 `status` 的 `pendingUIRequests` 看到、用 `respond_ui` 回答，`send` 随之收尾。每个未决请求除了人读的 `question`（终端渲染的文字），还带**结构化的** `questions`（`id` / `question` / `multiSelect` / `options[{label, description}]`）和一份可直接当 `respond_ui` 的 `response` 用的 `responseExample`（askUserQuestion → 第一个选项；权限审批 → "1. Allow once"；confirm → `{confirmed:true}`；select → 第一个选项）——外部 Agent 靠这两样构造答案，别让它去解析渲染过的文字。结果 = `content[0].text`（JSON）+ 同内容的 `structuredContent`；错误 = `isError:true` + `structuredContent {ok:false, error, code}`（`ToolError` 的 code / 连接错误的 code / 403）。
- **连接**：惰性——第一个工具调用才连；连不上（含错 token）时 `tools/list` 照常、每个调用返回点名 `PI_CHAT_TOKEN` 的 isError。stdout 是协议通道，日志只写 stderr。
- **server 侧配套改动**：`agent.getState().pendingUIRequests` 现在包含**桥来源**（fork 机制）的交互式请求——上游 `get_state` 只报它自己的原生对话框，askUserQuestion / 权限确认走 `__ui` 桥原本不在里面（`src/shared/agent/upstream-backend/upstream-ui.ts` 的 `UpstreamUIRegistry` 留原文，`mergePendingUiRequests` 在两处 getState 组装里合并）。前端重连恢复和 CLI 的 `fetchPendingUiRequests` 也因此看得到它们了。
- **rpc-core 的坑**：它把 server 回的错误码丢了（只留 message）；`PiConnection.call` 按归属闸门的固定文案 `Forbidden:` 把 `code = 403` 补回去，MCP / CLI 才能区分"无权"和普通失败。
- **测试**：`test/unit/mcp/`（工具清单快照、必填校验、阻塞 / 排队 / 串行 / 超时、各工具映射、未决请求的结构化描述；stdio JSON-RPC 用注入的流 + 假连接）、`test/integration/mcp/mcp-server-live.test.ts`（spawn 真进程 × 隔离真 server × 假模型：initialize → tools/list 16 个 → session_create → send → status / messages；status + respond_ui 应答阻塞中的 send；错 token；TOKEN_USERS 403；token 不出现在 stderr / 结果里）、`test/integration/mcp/external-agent-live.test.ts`（**外部 Agent 验收**：上游 pi 的 print 模式当外部 Agent，经它自己的 MCP 客户端走"列会话 → 建会话 → 发任务 → 回报"和"status 看到权限请求 → respond_ui 放行 → 命令真的执行"；假模型按 `ACCEPT:M1` / `ACCEPT:M2` 场景脚本化，见 `test/helpers/mock-model.ts`）、`test/unit/agent/upstream-ui-pending.test.ts`（桥请求记账与合并）。改工具面时同步这几处和本节。
- **上游 pi 当 MCP 客户端时的事实（2026-11-30 实测）**：① 它给 MCP 工具起名会把 server 名和工具名里除字母 / 数字 / `_` 以外的字符换成 `_`（`pi-agent-chat` → `mcp__pi_agent_chat__sessions_list`），写成带连字符的就一直 "Tool not found"；② `--no-builtin-tools` 会把 MCP 工具一起关掉，只想留 MCP 工具别用它；③ print 模式下首个 prompt 不等 MCP server 连上（系统提示里可能还没声明这些工具），连接约 150ms 内完成，之后调用正常——遇到 "Tool … not found" 重试即可；④ server 条目要 `"exposure": "direct"` 工具才会声明给模型（默认 `codemode` 要经脚本间接调）；⑤ `pi mcp list --json` 是独立的连接诊断，能看到 `state` / `exposure` / 工具清单，MCP server 的日志记在 `<agentDir>/mcp.log`；⑥ 在外部 pi 里跑这些要用全新的 `HOME` / `PI_CODING_AGENT_DIR`（`isolatedCliEnv`），别借用真实的 `~/.pi/agent`。

### 中断后续跑（run-resume，2026-11-30 新增）

一轮运行没正常收尾时，会话上下文是完整的（之前跑过的工具结果都在），可以在它上面再拉起一轮而不用重发用户消息。三种中断：`crash`（CLI / app 进程中途死掉）、`aborted`（用户点停止）、`error`（模型请求重试用尽后失败）。它在上游后端补上了 fork 时代 `agent.continue()` 的缺口。

- **归属**：`extensions/run-resume/`（`contract.ts` 契约、`analyze.ts` 分支分析、`policy.ts` 自动续跑策略、`notice.ts` 给模型的说明、`index.ts` 接线）。channel `resume` 三个方法 `status` / `continue` / `autoResume`；RPC `agent.getResumeStatus` / `agent.continue` / `agent.autoResume`（`src/shared/handlers/agent.ts` 经 `callResumeChannel`，回包整理在 `src/shared/agent/run-resume-reply.ts`）；`RuntimeClientAPI.continue()` 在上游后端经同一 channel 实现。类型两侧各一份：`extensions/run-resume/contract.ts` 与 `src/shared/agent/run-resume-types.ts`，字段必须一致（扩展不 import app 源码）。
- **不落旁路状态**：「上一轮是怎么结束的」全靠会话文件——每轮 `agent_start` 写一条 `run_resume_started`、`agent_settled` 写一条 `run_resume_settled`（都是不进模型上下文、界面不显示的普通 custom 条目）。有开始条目、没有收尾条目的就是 crash（带 toolCall 没结果的助手消息 / 末尾是 toolResult / 用户消息 / 续跑标记）。**开始条目不能省**：app 整个被强杀（CLI 的 stdin 断开）时，上游的 `shutdown()` 会把正在跑的一轮**正常中止**、落一条 `stopReason:"aborted"` 的助手消息然后退出——收尾条目写不上，光看消息形状和用户点停止没有区别（2026-12-01 实测：强杀 app server 后重开，原来判成"被你停止"、不自动续跑）。所以"有开始、没收尾、末尾是 aborted"一律按 crash；用户点停止（`agent.abort`）和 app 主动 `agent.stop` 都会写收尾条目，仍是 aborted。老会话没有这两种条目时退回按助手消息的 `stopReason` 判定。
- **续跑 = `pi.sendMessage({ customType: "run_resume", … }, { triggerTurn: true })`**：标记进模型上下文（说明上次停在哪、哪些工具调用没有结果、有副作用的先查再重跑）。**界面上的「已继续」胶囊不读这条标记**——上游不把 `custom_message` 投影给界面（`getFullMessages` 的 `messages` / `customEntries` 里都没有它）——而是读 `resume()` 在发标记之前先写的一条**普通** custom 条目 `run_resume`（`RESUME_NOTICE_ENTRY_TYPE`，data = 标记的 `details`，`details.trigger` 区分手动 / 自动）：历史加载经 `getFullMessages.customEntries`（`use-chat-store.ts` 的 `renderableCustomEntriesToChatMessages`），实时经 `entry_appended`。给模型看的 `custom_message` 本身也会以 `message_start`（role=custom）实时到前端，fork 时代靠它画胶囊（随机 id、刷新后消失）——现在这条路径**跳过 `run_resume`**，只认带条目 id 的那条，否则一次续跑两条胶囊（2026-12-01 验收实测）。两条条目 customType 同名，靠 `entry.type` 区分。
- **前端把 `entry_appended` 归一化成 `custom_entry`**（`src/mainview/lib/agent-event-handler.ts` 开头）：上游把 fork 时代的 `custom_entry` 事件换成了 `entry_appended`（带整条会话条目），server 原样透传，而前端原来只认 `custom_entry`——结果靠这条路实时出现的东西（续跑胶囊、模型切换胶囊、后台进程卡、步骤快照、learning 的 `memory_*` 记忆条目）在上游运行时上都要等刷新才看得到（2026-12-01 验收实测）。现在 `entry.type === "custom"` 的一律换回 `custom_entry` 的形状走原逻辑；`custom_message` 和普通消息条目不接（各有各的事件流）。`MessageCard.tsx` 自己还有一份"custom 块是否全隐藏"的清单，新增可渲染的 customType 时**三处都要加**：`MessageListView.tsx`、`MessageCard.tsx`、`ContentBlockRenderer.tsx`（漏了 MessageCard 那份，数据到了前端胶囊也不显示）。
- **只能由 app 触发，不在 `session_start` 里自动拉起**：实测在 `session_start` 里 `triggerTurn`，那一轮在 `switch_session` 应答的同一毫秒就开始，app 还没恢复权限档位、也赶不上之后的 `set_model`。前端在会话就绪且 `restoreRememberedPermissionProfile` 之后再调 `agent.autoResume`（每次进会话至多一次）。
- **自动续跑策略**在全局 settings.json 的 `runResume`：`{ auto: true, windowHours: 24, maxAutoResume: 3 }`——只有 crash 才自动；aborted / error 永远只留「继续」按钮；超时间窗或超过次数上限也只留按钮。
- **坑**：兼容层的 `api.on` 只认 fork 事件名，`agent_settled` / `agent_before_settle` 会被当未知事件静默丢弃——这个扩展的事件一律走上游原生 `pi.on`；桥的 channel 回包带 `invokeId`，断言 / 透传前要整理；CLI 被 `kill -9` 后它起的工具进程会变成孤儿继续跑（app 侧已清理，见下方「CLI 异常死亡后的孤儿清理」）。
- **测试**：`test/unit/extensions/run-resume/`（判定 / 策略 / 扥展事件侧写条目）、`test/unit/agent/run-resume-reply.test.ts`、前端 `test/unit/chat/agent-event-entry-appended.test.ts`（`entry_appended` 归一化）、`test/unit/components/MessageCard-run-resume.test.tsx`（胶囊渲染）、`test/unit/stores/chat.test.ts`（刷新后从 customEntries 重建胶囊）；真进程 `test/integration/extensions/run-resume/run-resume-live.test.ts`（上游 CLI + 本地假模型：kill -9 重开自动续跑 / 主动停止后 continue / 模型 500 后 continue / 正常会话不触发 / 扩展未加载明确拒绝）；**验收级** `test/integration/acceptance/interrupted-runs-live.test.ts`（隔离真 server + 假模型，走前端同款 RPC：停止 → continue / 模型失败 → continue / **强杀整个 app server** → 重开判 crash 自动续跑 / 超时间窗只留按钮 / app 主动 stop 不杀后台进程）和 Playwright `e2e/acceptance/run-resume.spec.ts`（project `acceptance`：流式中点停止 → 播放键 → 胶囊 + 接着答 → 刷新后胶囊还在；自己起隔离 API + 假模型 + vite，零 token；`PI_ACCEPTANCE_EVIDENCE_DIR` 截图、`PI_ACCEPTANCE_DEBUG=1` 打印卡片 id 和会话条目）。改到续跑判定、策略或标记文案时同步更新这些测试和本节。

### CLI 异常死亡后的孤儿清理（2026-11-30 新增）

上游给每条命令 `detached: true`（自己的进程组 + 会话），CLI 被 `kill -9` 后命令继续跑；事后按进程组 / 会话都够不着（它们不在 CLI 的组里，CLI 死后父子关系也没了），macOS 上还读不到别的进程的环境（环境变量标记那条路只适用于 Linux）。所以趁 CLI 活着的时候记：

- **记录**：`upstream-rpc-client.ts` 只对本地 CLI 做——工具开跑后的 50 / 400 / 1500 ms（1 秒内至多一批，连续的短工具调用合并掉）和一轮运行期间每 5 秒，各拍一张进程树快照（`cli-session.ts`：Linux 读 `/proc/<pid>/stat`，macOS 用 `ps -axo pid=,ppid=,lstart=`），记下它的全部后代 `{ pid → 启动时间 }`；启动后 1.5 s 也拍一张（MCP / LSP 服务不是工具起的）。
- **清理**：CLI **异常**退出（被信号杀死 / 非零退出，且不是 app 自己 `stop()` 的）后，逐个核对启动时间——PID 已被别的进程复用就跳过——再按进程组 SIGKILL，组杀不动的单杀。只按 PID 杀，不看进程名。
- **边界**：app 自己停掉的（正常停止、闲置回收）不清理，后台进程照旧保留；异常死亡时该 CLI 起的所有东西（跑到一半的命令、后台进程、MCP / LSP 服务）一并清掉——管理它们的登记表随进程没了，留着也管不了。远程（remote-agent-child）与其它平台不清理。
- **局限**：工具开始后约 50 ms 内就崩、或快照之后才自己另起会话的孙进程，可能漏掉。
- **测试**：`test/unit/agent/cli-session.test.ts`、真进程 `test/integration/agent/cli-session-cleanup-live.test.ts`（真实上游 CLI + 假模型：命令跑到一半 SIGKILL CLI → 命令被清掉；graceful `stop()` → 上游自己收掉）。

### 启动 CLI 前的校验与主进程兜底（2026-11-30 新增）

- **cwd 不存在时不能交给 spawn**：bun 的 `spawn` 在这种情况下抛的是"抓不住"的异常——不进调用方的 `try/catch`、请求永远不回包（`spawn node ENOENT` 这条文案分不清"可执行文件找不到"和"工作目录不存在"）。会话目录被删后重开 app 就会走到这里：web server 有 `uncaughtException` 兜底，只是那个请求挂死；桌面主进程没有兜底，整个 app 直接退出。所以 `UpstreamRpcClient.start()` 在本地分支先校验目录存在，按普通错误拒绝；并给子进程挂了 `error` 监听（Node 下 spawn 失败是异步事件，没监听器就是未捕获异常）。回归：`test/integration/agent/start-missing-project-dir.test.ts`（隔离的真实 server：回错误 + 进程还在）。
- **桌面主进程现在也有进程级兜底**（`src/bun/desktop-main.ts`，与 `server.ts` 一致）：未捕获异常 / 未处理的 rejection 只记日志，不退出。

### 会话优先首页（session-first，2026-12-01 起）

方向（用户定）：打开就能聊、不用先选项目；按会话组织而不是按项目；一问一答；右上角只留「+」。设计稿 `docs/ui/prototypes/session-first-home/index.html`（artifact 同一地址，当前 v7），逐项现状 `INVENTORY.md`，分期计划 `docs/plans/2026-12-01-session-first-home.md`。进度：**第 0 期（底座）已合并**；**第 1 期 PR-A（首页 + 参数胶囊 + 会话地址）已合并**；**第 1 期 PR-B（一个会话优先侧栏 everywhere + 自动化段 + 折叠图标栏 + 未读 / 分支）已合并**；**第 1 期 PR-C（机器 SSH · 隔离 worktree）已合并**（SSH 那条 xyz-mac 真机验收通过，#234）；**第 2 期 PR-D（一问一答 + 折叠）已合并**；**第 2 期 PR-E（工作区页签 + 右上角只留「+」）已合并**；**第 2 期 PR-D2（一轮一个 π + 聊天区撑满的回归修复）已合并**；**第 3 期 PR-F（自动化面板 + 新建任务不落盘的修复）已合并**；**第 3 期 PR-G（设置面补齐 + 删最后一台机器又复活的修复）已合并**；**第 4 期 PR-H（插件 UI 插槽）已合并**；**PR-I（顶部以会话为单位：删项目页签栏、会话头）已合并**——这是用户看了 PR-H 截图后的纠正（「为什么还是以项目在最顶部」），PRD 在 `docs/plans/2026-12-02-session-first-top-bar-prd.md`；第 4 期其余（配置工具面 / 预览域名提供商化 / CLI·MCP 同步）未开始。

- **机器 / 隔离环境（第 1 期 PR-C）**：`HomeSessionParams` 多了 `machine`（`{kind:"local"} | {kind:"ssh", host, name}`）和 `isolated`。**机器胶囊**列 本机 + `project.listSshProfiles` 的 SSH 机器 + 「其它机器…」（打开 `SshProjectDialog`）；选了 SSH 机器后空间胶囊只列那台机器上打开过的远程项目（`project.listRecent` 里 `remote.host` 相同的）+ 「浏览远端目录…」（也开 `SshProjectDialog`）；向导 `onOpened(tab)` 在首页时只把 `machine` / `space{path=影子目录, runtime, remote}` 写回参数（`App.tsx handleRemoteProjectOpened`），不切聊天视图；没选远程项目时发送键灰掉 + 提示（`needsRemotePick`），`resolveHomeStart` 也会以 `PICK_REMOTE_PROJECT_ERROR` 拒绝。**远程会话的启动一行没改**：`session.create{projectPath: 影子目录}` → `openProjectTab(path, name, {runtime, remote})`（`addProjectTab` 按 path 合并进已有的 `remote-…` tab）→ `agent.start{projectPath: 影子目录}`，服务端按 `getRemoteProjectByLocalPath` 识别并起 `remote-agent-child`。**隔离环境**：`resolveHomeStart.isolated` 只在本机 + 真项目里生效（默认空间没仓库；远程建的 worktree 没有本地影子目录）→ `createWorktree(repoPath, "chat-YYYYMMDD-HHMMSS")`（`git.worktreeAdd`，落在 `~/.pi/worktrees/<仓库>-<分支>/`）→ 会话的 projectPath 换成 worktree 路径，tab 叫「仓库 · 隔离」（文案 `tab.isolated`；**别用「仓库 · 分支」**——分支是 `chat-YYYYMMDD-HHMMSS`，tab 栏 32 字就截成 `repo-iso***191459`，2026-12-01 Playwright 抓到；分支在侧栏行的 `session-branch` 和会话头部看得到）。进首页时来源会话在 SSH 项目上 → 机器 / 空间跟着它（`HomeView` 的 context 初始化）。单测：`home-start`（15）、`home-view`（5，胶囊交互）；Playwright 场景 10（git 仓库 + 隔离 → 会话在 `.pi/worktrees/` 下、主目录不动）。**SSH 那条已在 xyz-mac 真机验收通过（2026-12-01）**：`e2e/acceptance/session-first-ssh.spec.ts`（env 门控 `PI_ACCEPTANCE_SSH_HOST` / `_SSH_PATH` / `_SSH_ARGS`，CI 永远跳过；`PI_ACCEPTANCE_FRESH_RUNTIME=1` 强制走"第一次往远端传运行时"）：隔离 server + 假模型绑 `0.0.0.0`（`startMockModel({ listenHost })`，models.json 写本机 LAN IP，远端 CLI 才打得到）+ 远端专门 agent 目录（`REMOTE_PI_AGENT_DIR=~/.pi/agent/remote-runtime/acceptance-agent`，只放 models.json，**不碰远端用户自己的 auth / models，不花 token**）+ `remoteResourceSync: { enabled: false }`；隔离 HOME 里没有 `~/.ssh`，所以 sshArgs 传 `-F <真 HOME>/.ssh/config -o UserKnownHostsFile=<真 HOME>/.ssh/known_hosts`。实测：第一次 48 s（bootstrap 上传）、之后 4 s 进聊天视图、模型回路通、状态面板「Connected to xyz-mac」。这一轮修了四个只有真机才暴露的问题：① `resolveUpstreamPackageDir` 不认 `node_modules/.bin/pi` 这种符号链接（隔离 server 缺省就是它）→ 先 `realpathSync`；② bootstrap 上传没去重——恢复流程给远程 tab 建的空会话和首页新会话同时 `agent.start`，两个 scp 写同一个 `upload.tgz.uploading`，远端 `tar` 解到半个包（"Damaged tar archive"）→ 同一 target + 内容 sha 只传一次（`inflightBootstraps`，单测 `upstream-remote-bootstrap-concurrency`）；③ SSH 机器上的 `agent.start` 撞前端 30 秒 RPC 超时 → `apiClient.call(method, params, { timeoutMs })` + `home-start` 对 ssh 机器给 5 分钟（`REMOTE_START_TIMEOUT_MS`）；④ **每个 Standard SSH 会话都挂着「Remote connection lost」、输入框被锁**——`agent.remoteSshGetStatus` 走远端的 `remote-ssh` 扩展，它只认 ssh-command 配置、答 `{enabled:false,configured:false}`，前端翻成 disconnected；现在 remote-agent-child 的状态和连接测试由本进程回答（`process-manager` 的 `getRemoteAgentChildStatus` / `testRemoteAgentChildConnection`，连接测试也从本机跑——走 channel 会让远端机器 ssh 自己的 hostname）。**还没动的**：恢复流程进页面就给远程 tab 建空会话并起远端运行时（每次页面加载一个），`use-effective-session-resource-sync` 还会在 80 ms 后再发一次 `forceNewProcess`（服务端按会话去重，只是白等）；bootstrap 期间 `agent.remoteSshGetStatus` 的 5 秒超时会报错（现在无害）；普通（非首页）流程里远程会话的 `agent.start` 仍是 30 秒超时。**spec 里的 ssh 必须异步 spawn**：假模型和 spec 同进程，`spawnSync` 堵住事件循环，远端 curl 探活必超时。
- **一问一答（第 2 期 PR-D，默认开）**：一轮 = 用户消息 + **一个**助手容器。实现是**只改列表层的"哪行渲染 / 哪块渲染"**，渲染器（MessageCard / MessageBubble / ContentBlockRenderer / tool-renderers）一行没改：
  - 归组是纯函数 `lib/turn-grouping.ts`：`assignTurns(messages)`（用户消息开一轮，到下一条用户消息前的助手消息都算这一轮；custom / 压缩摘要 / 错误卡不进轮）、`hiddenBlockIndexesForFinal`（最终一条助手消息只露末尾那段"文本 / 图片 / 交互卡"，前面的思考 / 工具 / 其它块默认不渲染；**末尾没有文本就整条都露**——还在跑工具或刚被中断的那一轮要看得见工具卡）、`deriveTurnStatus`（只有最后一轮会 running / waiting；权限请求在 method 上也是 askUserQuestion，靠 `permissionMeta` 记成 `"permission"` 区分"待审批 / 待选择"；aborted / error → "可继续"）、`isOlderTurn`（最近 `KEEP_RECENT_TURNS=2` 轮之外的整轮折起）。
  - 每行的显示决定 `decideTurnRow`（`MessageListView.tsx` 导出，单测 `test/unit/components/MessageListView-turns.test.ts`）：中间消息收起时**整行不渲染**（0 高占位，和 memory 条目一个机制）；收起时轮头部在最终一条上，展开时头部跟到第一条中间消息上；带交互卡的中间消息 `forceVisible` 永远不藏。Virtualizer 的 `data` **仍是一条消息一项**，所以滚动定位 / 侧栏 / shift 锚点 / 300 封顶全不受影响。
  - 块级跳过走 `MessageCard` / `MessageBubble` 的 `hiddenBlockIndexes`（`buildAssistantRenderItems` 直接不产出那一项）——**下标不变**，侧栏 / 定位用的 `data-block-id` 照旧对得上。
  - **virtua 的坑**：被折掉的行量出来是 0 高，"打开更早的轮"之后如果那些行在视口外就永远不会被挂载、量不到真实高度——上一帧折着、这一帧放开的行用 `keepMounted` 强制挂一轮（`prevHiddenRef`）。
  - 状态在 `stores/use-turn-container-store.ts`（不持久化：`expandedProcessBySession` / `olderTurnsOpenBySession` / `requestReveal`）。侧栏定位到被折掉的消息：`ChatPanel.handleNavDotClick` 先 `requestReveal(sessionId, messageId, blockId)`，列表展开那一轮后 `notifyRevealed`。
  - 开关 `turnContainers`（`pi-display-settings`，默认 true；设置里「一问一答 / One Container per Turn」）。断言平铺结构的老 e2e（消息类型 / 压缩 / 回滚 / 发送-修改-删除）用 `e2e/helpers/flat-message-list.ts` 关掉它再跑。
  - 头部组件 `components/chat/turns/TurnHeader.tsx`（testid `turn-header` / `turn-avatar` / `turn-status-<kind>` / `turn-process-toggle`；行上 `data-turn-id`；折叠按钮 `turn-older-fold`）。验收 `e2e/acceptance/turn-containers.spec.ts`（一轮只有一张助手卡、过程点开才出工具卡、Running / Awaiting approval 标签、更早的轮折起-打开、**一轮只有一个 π**、**输入框贴底 = 聊天区撑满**），共用的隔离栈在 `e2e/acceptance/stack.ts`。
  - **一轮一个 π（PR-D2）**：轮里的助手卡一律 `chrome="body"`（`MessageCard` 新 prop：不画自己的选择框 / 标签 / 折叠 / 时间卡头，`data-chrome="body"`；批量模式开着时选择框仍然画，不然这条选不中），头只在 `TurnHeader` 上：π 头像 + 状态标签 + 「过程」开关 + 右边时间 / 模型（= 这一轮最终一条助手消息的，`decideTurnRow` 返回的 `role` 告诉列表这一行是不是轮里的助手卡）。「过程」展开时头像跟到第一条中间消息上，整轮仍只有一个 π。**没做**：「全部展开」按钮、按轮折叠（"折叠这一轮"）。
- **工作区页签（第 2 期 PR-E）**：聊天内容区顶上一条浏览器式页签 `components/workspace/WorkspaceTabs.tsx`——「对话」+ 可关闭的面板页签（文件 / 审查 / 审批 / Bash / Git / 自动化 / 插件 / 状态 8 个主面板，「+」菜单里还有"更多"：智能体 / 资源 / Goal / 规则 / Hooks / 快照 / Learning / RPC / 权限）+「+」+ 右侧「待处理 N」（`useProjectPendingCount`，点开审批页签）。状态在 `stores/use-workspace-tabs-store.ts`（按会话记 `tabsBySession` / `activeBySession`，封顶 50 个会话，不持久化）。面板由 `WorkspacePanel` 画在内容区：`MainLayout` 把聊天区一直挂着（换到面板页签时只是被盖住 + `inert`，滚动位置 / 流式 / 草稿都不丢），面板层 `absolute inset-0 z-10`。**坑**：包 ChatPanel 的那层 `absolute inset-0` 必须同时是 `flex flex-col`——ChatPanel 根节点靠 `flex-1` 撑满，放进普通块里只有内容那么高（PR-E 合并后聊天区缩成半截、下面一片空，截图里其实看得见，当时当成"手机布局本来就这样"放过了；PR-D2 补了「输入框贴底」的断言）。面板内容大多复用右栏那套（`right-sidebar/PanelContent.tsx` = 从 `RightSidebar.renderContent` 抽出来的 switch，两边共用）；新拼的：「审批」= `ProjectRuntimePendingRequests placement="inline"` + 空状态（只看当前会话树，全项目的仍在头部铃铛）、「Bash」= 现成的 `BashPanel`（以前根本没人挂）、「自动化」= 侧栏的 `AutomationsSegment`（新建 → 打开状态页签 + 展开 Loop 段）、「文件」= 左树右预览（`filesPanelActive` 让 `useExplorerStore.openFile` 不再往聊天区盖 overlay）、「插件」暂时复用「资源」面板。**右上角只留「+」**（`tab-add-project`）：设置齿轮挪到会话侧栏表头（`settings-open-btn`，`App.tsx` 的 `settingsOpen` 两个视图共用，`TabBar` 不再自己渲染 `SettingsPanel`）。**右栏缺省隐藏**（`layout-status-panel-v2` 新 key，离开 mobile 也不再自动 pinned），聊天头部的面板开关还能打开它；`openStatusPanel(tab)` 在聊天视图里经 `hostMounted` 桥接到页签（`TAB_TO_PANEL`），首页上仍是老行为。验收 `e2e/acceptance/workspace-tabs.spec.ts`（加 5 种页签能切能关能恢复、文件页签里点文件在右边看、待处理 N 直达审批、手机宽度），单测 `workspace-tabs`（store + 桥接）、`WorkspaceTabs`（渲染冒烟）。**没做**：页签拖动排序、「插件」独立面板、全项目审批列表、页签持久化（刷新回「对话」）、`docs/ui/button-density.md` / `popover-menus.md` 组件表（主检出里有用户未提交的改动，等提交后再补）。
- **自动化面板（第 3 期 PR-F）**：`components/automations/AutomationsPanel.tsx` 画在工作区「自动化」页签里（`WorkspacePanel` 不再用侧栏那段 `AutomationsSegment`）：列表行 = 状态（正在跑 / 正常 / 上次失败 / 已暂停，`automationStatusOf`）+ 名称 + 周期人话（`useCronLabel`，和侧栏同一个 `describeCron`）+ 跑过几次 / 下次 / 上次 / 投递方式 + 上次错误；行尾 打开会话（切回「对话」页签——任务就是在当前会话里跑的）/ 暂停·启用 / 编辑 / 删除（要确认）。新建 / 编辑是面板里的内联表单（名称 · 周期 + 5 个预设 · 提示词 · 投递方式 排队 / 插话），前端只查非空，cron 合法性由扩展判（拒绝文案原样显示）。testid 前缀 `automation-panel-*`（侧栏那段是 `automation-row-*` / `automation-toggle-*`，两边可能同时挂着，别混用）。**顺手修了两个老 bug（自动化界面自迁移以来其实一直不可用）**：① **列表永远空**——`callLoop` 写的是 `if (!result.ok) throw`，但扩展的 `list` 回的是 `{ loops, isScheduler }`（没有 ok）、`getStatus` 回的是 `{ type:"status", loops }`（loops 在顶层，store 却读 `.status.loops`），所以 `load()` 永远在抛、被 catch 吞掉，侧栏 / 状态面板 / 新面板一律显示“没有任务”；单测的 mock 是照 store 的想象写的（`{ok:true, loops}` / `{ok:true, status:{loops}}`），所以全绿。现在 `callLoop` 只在 `ok === false` 时抛，`statusLoopsOf` 两种形状都认；三处测试的 mock 已改成真实形状。② **新建的任务根本不落盘**——扩展里的 `persistLoops` 是空操作（持久化归前端），而 store 的 `create` 拿的是**创建前**的旧列表去写 settings.json，紧接着 `agent.reload` 让扩展按 settings 重建 → 新任务当场消失（2026-12-02 真 CLI + 假模型实测：create 后 list 有、reload 后 list 空、settings.json `loops: []`）。现在 `create` 先向扩展要一次 `list` 再落盘；`update` / `toggle` / `remove` 一直是乐观更新后再持久化，没问题。③ **连续两个操作撞车**——每个操作末尾的 `agent.reload` 会让扩展工厂重跑、jobs 按 settings 重建；上一个操作的 reload 回包还没到，下一个 channel 调用就撞上还没重建好的 jobs（Playwright 实测：改名后立刻删除 → `remove` 回 “Loop not found” → 抛错 → 不落盘，界面却乐观地没了）。现在同一会话的操作经 `runQueued` 串行（下一个等上一个的 reload 回包），`remove` 碰到 “not found” 当作目的已达、照常落盘。**规矩**：给 channel 回包写 mock 前先看扩展的 `contract.ts` / 真 CLI 的回包（这次探针里明明打印了 `{"loops":[],"isScheduler":true}`，我没看出没有 ok）；`load()` 这种吞异常的 catch 要配一条“有数据时列表非空”的用例；界面上的报错区别写 `error && …`——空 message 的 Error 会隐身。单测 `test/unit/stores/use-loop-store.test.ts`（6 条，假的 channel 语义照真扩展：list 没有 ok、reload 后内存按 settings 重建、reload 可以被 gate 住——三个 bug 的老写法在这个模型下都必红）、`test/unit/components/AutomationsPanel.test.tsx`（渲染冒烟 4 条）；验收 `e2e/acceptance/automations.spec.ts`（新建 → 行 → 刷新还在 → 暂停 → 刷新还是暂停 → 改名 → 删除 → 刷新没了，直接核对隔离 agent 目录的 settings.json）。**没做**：每个任务绑智能体 / 模型 / 权限（`LoopConfig` 没这些字段，投递就是把 prompt 发进当前会话）、"立即运行一次"、状态面板 Loop 段的旧表单（硬编码中文、没 testid，还留着）。
- **设置面补齐（第 3 期 PR-G）**：`SettingsPanel` 加了 3 个 tab（tab id 在 `settings/settings-tabs.ts`；分组 工作区 = 项目 / 机器 / 扩展与资源，连接 = 网络 / 外部 Agent；导航按钮 testid `settings-group-<id>` / `settings-tab-<id>`，手机横向那排是 `settings-mobile-tab-<id>`），分区内容在 `components/settings/sections/`：
  - **机器** `MachinesSection`：`project.listSshProfiles / upsertSshProfile / removeSshProfile / testSshProfile` 一直有 RPC、以前界面上没入口。添加 / 编辑（名字 · host · ssh 参数的一行写法，`parseSshArgs` 切成数组、空就不传这个字段 · 远端 shell）、测试连接（`remotePath:"~"`，结果行 `machines-test-result-<id>` 带 `data-ok`，文案是远端 stdout 或错误）、删除要确认、`~/.ssh/config` 里看到的 host 一键预填（`listDetectedSshHosts`）。`ConfirmDialog` 新增 `testId`——设置面板自己也是 `role=dialog`，`getByRole("dialog")` 会同时命中两层。
  - **默认空间根目录** `DefaultSpaceRow`（项目 tab）：`project.getDefaultSpaceDir / setDefaultSpaceDir`，手填 + 选择目录（web 下选择器回 `cancelled` 就只能手填），显示今天实际落到的目录（`resolved`），留空 = 回缺省 `~/pi-space`。
  - **扩展与资源** `ResourcesSection`：配置分层 / 插件 / MCP / 预览域名 / 自动化 / 外部 Agent 六条"它在哪、怎么生效"的说明 + 跳转——跳面板页签（`openPanel` 之后**必须关掉设置**，设置是整窗覆盖层；要 `hostMounted` 且有会话，首页打开设置时按钮禁用并写「先进一个会话」）或跳设置内的 tab。
  - **外部 Agent** `ExternalAgentsSection`：MCP / 命令行的配置片段 + 复制（`CopyAction`）。连接地址来自 `apiClient.getServerWsUrl()`：dev 下是 `VITE_API_TARGET`（页面和 server 不同端口），部署后是页面地址，不带 token 和 `/ws`（CLI / MCP 自己补）。**token 永远只渲染占位符 `<AUTH_TOKEN>`**，页面不读真 token（验收断言页面文本里没有它）。
  - 通知 tab 补一行渠道说明（推送经 Drel，部署时要配 `DREL_KEY` / `PUBLIC_PI_CHAT_URL`，没配开关只是偏好）；`tierFast / tierPro / tierMax` 三个 key 补进 `settings.json`（以前档位标签显示的是 key 本身）。
  - **顺手修了一个服务端老 bug**：删掉**唯一一台** SSH 机器后刷新它又回来——`project-config.ts` 的 `load()` 把"主文件没有用户数据"当成损坏，拿删之前自动留的 `config.json.bak` 盖回去（`hasUserData` 的列表里没有任何一项的空配置 = 合法状态，却触发备份恢复）。现在主文件能解析就是真相、哪怕为空；只有读不出来 / 解析失败 / 只剩 `{}` 才回备份。回归 `test/unit/lib/project-config.test.ts`（删最后一台不复活 + 主文件截断成半截 JSON 仍从备份恢复）。
  - **坑**：这版 react-i18next（17.0.6）`useTranslation(["a","b"])` 只绑**第一个**命名空间（`nsMode` 默认不是 fallback），通用文案要写 `t("common:cancel")`，不然英文界面里混出中文回退；渲染层不能硬编码端口（`no-hardcoded-port` 规则），地址一律从 api-client 的解析器拿。
  - 单测 `test/unit/components/settings-sections.test.tsx`（10 条，含 `getServerWsUrl` 的 dev / `?ws=` / 部署三种来源）；验收 `e2e/acceptance/settings-surfaces.spec.ts`（机器 添加 → RPC 查得到 → 测试连接被拒 → 编辑 → 删除确认 → RPC 为空；默认空间保存；首页上面板入口禁用、tab 跳转、真 token 不出现在页面、档位标签是文案；会话里从设置一键打开「插件」面板且面板里有真实条目）。**没做**：机器的"远端 node ≥ 22.19 / 运行时是否已传"检查（`testSshProfile` 只测 ssh 通不通）、真 token 一键复制（故意不做）、`docs/ui` 组件表。
- **插件 UI 插槽（第 4 期 PR-H）**：扩展能申请一个工作区面板——`extensions/_compat/ui-panels.ts` 的 `registerUiPanel({ extension, id, title, icon?, html }, handlers)`（仓库外的扩展用 `globalThis.__piAgentChat.registerUiPanel`：`_host` 每个进程都 import `_compat/index`、`-e` 的扩展先于上游发现的用户扩展加载，所以一定装得上；app 另给本地 CLI 传 `PI_AGENT_CHAT_EXTENSIONS_DIR`）。面板 HTML 跑在 `sandbox="allow-scripts allow-forms"`（**没有** allow-same-origin：拿不到页面 DOM / localStorage / token）的 iframe 里，app 在 `<head>` 后注入 `window.piPanel`（`lib/plugin-panel-runtime.ts` 的 `injectPanelRuntime`：`call(method, params)` / `onEvent(fn)` / `onReady(fn)` / `context{panelId, extension, sessionId, theme}`），面板自己的脚本之前执行。**传输**：保留 channel `__panels`（`PANELS_BRIDGE_CHANNEL`，`channel-methods.ts` 里 `list` / `call`）——app → 扩展 `{__call:"list"}` / `{__call:"call", panelId, method, params, sessionId}`，**一定回包**（处理器抛错也回 `ok:false`，和 `ServerChannel` 的"抛错只打日志"不同：面板在等回包，沉默就是转圈）；扩展 → app `{type:"event", panelId, data}` push 帧 → `event-handler` 广播 `ui-panels.event`。注册表挂 globalThis（jiti 副本），同名 `extension:id` 替换 = 工厂重跑的语义。**app 侧**：RPC `ui-panels.list` / `ui-panels.call`（`handlers/ui-panels.ts`：agent 没起 = 没面板、5 s 超时最长 30 s；方法名前缀必须等于模块名——`rpc/module-file-naming` 规则），前端 `stores/use-ui-panels-store.ts`（清单按会话封顶 50；事件订阅全进程只建一条，`onUiPanelEvent` 旁听）、页签 id `plugin:<扩展>:<id>`（`use-workspace-tabs-store` 的 `PluginPanelId` / `AnyPanelId`；图标 / 名字在 `components/workspace/panel-presentation.ts`，图标只能点 allowlist 里的 lucide 名）、`PluginPanelFrame.tsx`（父窗口只认 `event.source` 是这个 iframe、带 `pi-panel:1` 标记的消息；**先挂监听再喂 srcdoc**，不然错过 ready）。「+」菜单多了「插件面板」组（排在主面板之后；进会话拉一次清单、每次打开「+」再刷——面板是 agent 起来才声明的），弹层现在限高可滚（以前 17 项在矮窗口里超出视口的部分点不到）。**安全边界**：面板能做的 = handlers 里有的方法，别把危险能力原样暴露；面板代码算不可信（它能被扩展作者写成任何样子，但拿不到页面和 token）。**配套**：模板 `extensions/_template/`（下划线开头不被加载；最小扩展 + 面板）、Skill `.pi/skills/pi-extension-authoring/SKILL.md`、协议见 `extensions/_compat/README.md`「插件 UI 面板」。**测试**：`test/unit/extensions/ui-panels.test.ts`（内存桥上的 list / call / event / 替换 / globalThis）、`test/unit/lib/plugin-panel-runtime.test.ts`、`test/unit/components/workspace-plugin-panels.test.tsx`（菜单 → 页签 → 沙箱 iframe → postMessage 桥）、验收 `e2e/acceptance/plugin-panels.spec.ts`（**用户扩展形态**：`startAcceptanceStack({ prepareAgentDir })` 在 server 起来前往隔离 agent 目录的 `extensions/` 放一个扩展——启动就预热进程池，所以必须在 spawn 之前落盘；断言「+」里出现 → 页签 → 面板 ready → 调方法 / 被拒 → agent 跑完收到事件 → 父窗口和 localStorage 都是 blocked）。**没做**：消息内嵌件（聊天里的插槽，`slots:["chat-widget"]`）、面板持久化（刷新后页签回「对话」）、面板自己的样式变量（只给了 `context.theme`）、远程子进程的面板（bootstrap 没带 `_compat/ui-panels` 的 globalThis 安装，`__panels` 通道靠的是同一份 `_compat`——理论上能用，没验）。

- **照原型重做皮肤（K1~K4，用户第二次纠正后补的）**：用户看了 PR-I/J 的成品：「你的 UI 跟我们之前说的那个原型根本不一样」「为什么按你现在这个来？优势在哪里？」——前 4 期只借了原型的结构，侧栏 / 首页 / 聊天区的皮肤全是老的（我省事，不是对用户有好处）。规矩从这起改成：**原型 v7 = 视觉规格**（`docs/ui/prototypes/session-first-home/index.html` 的 markup + CSS 照搬：`.sb-head/.brand/.btn-new/.search-box/.seg/.sess/.sb-foot/.chip/.ctx/.top/.tabsbar`），原型里没有的老控件不留在原地、功能并进原型的位置；验收用 pixel-parity 的相似度分数 + 差异热图 + 并排截图；比之前要把原型页自带的顶条和「说明」面板藏掉（`evidence/shoot-prototype.mjs`）。**K1 侧栏**（`SessionFirstSidebar.tsx` / `SessionRow.tsx`）：品牌头（π pi · 收起 · 「＋ 新会话」紫色按钮 `bg-accent-strong`——token 新加）/ 搜索框常驻（`session-search-toggle` 没了）/ 分段切换（最近 · 分组 · 筛选 · 自动化；分组页右上角「按项目 | 按机器」`sidebar-group-by-*`）/ 行 = 状态图标（运行中青转圈、待处理 / 重试黄、空闲灰对勾）· 加粗标题（`session-title`）· 时间，第二行「项目 · 分支」、第三行「目录 · 隔离 · 机器」（SSH 蓝 `text-runtime-ssh`）/ 底部一行「N 台在线 · M 台离线 · ⚙设置」（`sidebar-machines`）。`SidebarBottomControls` 整个删掉（含 `left-sidebar/` 目录和它的测试）：智能体 / 档位 / 思考 → 会话头胶囊点开换（`ChipPopover`：`session-chip-agent/tier/thinking` + `-popover` + `-option-<value>`），模型 → 会话头的模型胶囊（本来就有），主题 / 语言 → 设置 › 显示（`ThemeMenu`），worktree 列表 / 新建 → 首页「隔离」胶囊（新会话）+ Git 页签；`bottomSlot` prop 没了。**K2 首页**（`HomeView.tsx` / `HomeChip.tsx`）：输入框是一张卡片（`.composer`：760 宽、圆角 18、胶囊在卡片里的 `.ctx-row`，HomeChip 照原型 `.ctx` 34px 圆 pill；一行 `.ctx-hint` 提示 = 沿用当前会话 / 落在默认 / 落在项目；右下 36px 圆角发送键 `ArrowUp`），下面「接着上次」卡片（标题 + 项目 / 机器 chip + 状态 · 时间）和「或者选个项目再聊」（项目 chip + 其它项目… + 档位 + MCP → `onOpenSettingsTab` 打开设置并落到那一页，`SettingsPanel initialTab`）；首页没有原型的「30 秒看演示」按钮（那是原型自己的演示）。**K3a 聊天区顶部**：ChatPanel 的 token 工具条整行删了——`TokenStatusBar` 进「状态」页签（`PanelContent` 的 `StatusTabTokenBar`），委派徽标（`hooks/use-delegation-badge.ts`，逻辑从 ChatPanel 抽出）/ `UIPendingCenter` / `NotificationCenter` / `ChangeReviewBell`（现在从 ChatPanel 导出）挪到会话头右侧 `session-header-tools`，手机的侧栏开关是会话头最左的 ☰ `session-header-menu`（`SessionToggleIcon` / `StatusToggleIcon` 删了，状态面板走页签「＋」）；会话头照原型 `.top`（48px 定高、＋ 是无底色 icon-btn、标题 `flex-1` 手机不画、胶囊组 `shrink` 可横滚靠右、chip 22px / 12px、模型 chip 带箭头）；页签条 42px / 页签 32px（原型 `.tabsbar` / `.tab`）；`InputBar` 在 `embedded` 时不再画右上角 ×/展开/上下 那列小控件（原型没有）。**像素对照**（pixel-parity，`e2e/acceptance/prototype-parity.spec.ts` 出 zh-CN 1280×720 的截图 + 局部，原型侧 `evidence/shoot-prototype.mjs` 出同区域裁剪，要先藏掉原型页自带的顶条和「说明」面板）：三轮下来 侧栏 / 输入卡 / 会话头 / 页签条 PASS，首页像素 80 只差「30 秒看演示」那一行和 hero 位置。**验收 spec 的几处按新界面改**：`sendFromHome` 先等 `home-chips` 画出来再打字（首页刚挂上、参数还在初始化时打进去的字会被冲掉）；`ensureChatView` 先 `Promise.race` 等首页或聊天视图画出来再判断（`goto` 一回来就 `isVisible` 只会拿到 false）；扫描列表 / 图标栏圆点要 `expect.poll`。**K3b 聊天输入框**（`ChatPanel.tsx`）：一张卡片 `chat-composer`（原型 `.dock .composer`：最宽 860 居中、圆角 14、`bg-bg-elevated`、聚焦换边框色）= 输入区 + 胶囊行 `composer-context-row`（左边 `AttachmentButtons` 的 + / 目标两个图标 + 这条会话的参数胶囊 `composer-chip-*` 只展示不切换 + 返回来源，右边 `composer-refine-goal` / `composer-follow-up` / `composer-stop` / `composer-send`——发送键 36px 圆角 12 `bg-accent-strong`、图标 18px）；老的右列按钮（×/展开/上下）、带边框的「添加上下文」工具行和提示文字都没了，空闲时也不再画一个灰掉的停止键；停止 = 浅红底 + 实心方块、追问 = 浅青底（用户要的"色调温和"：不用整块红 / 整块青）。胶囊本体抽成 `session-first/SessionChips.tsx`（`SessionChips({sessionId, switchable, mini, testIdPrefix})`：会话头 `switchable` 智能体 / 档位 / 模型 / 思考点开能换、22px；输入框里 `mini` 30px 只展示；`useActiveSessionMeta` 也在这）。**K3c 一轮的头部**（`chat/turns/TurnHeader.tsx` 照原型 `.amsg / .ahead`）：π 头像 28px 圆角方 `bg-accent-strong` 白字（原来是圆 + 描边）、行高 24px / 12px、状态胶囊 `.achip` 24px（运行中 info 色边、等待 warning 色 + 12% 底、中断 / 出错 error 色；图标 13px，中断用 rotate-ccw、其余 alert-circle）、「过程」开关 `.proct`（箭头展开转 90°）；testid 和文字没变（`turn-avatar` / `turn-status-*` / `turn-process-toggle`，e2e `turn-containers` 靠它们）。**文字换图标（用户 2026-12-02：「尽可能多用颜色、符号、图标来代替」）**：自动化行（`AutomationsSegment`）状态不写字——前面的图标块 `automation-state-<id>` 在跑 = info 色 + 转圈、启用 = success 色、暂停 = 灰，`data-running` 标在行上，周期 / 下次 / 跑过几次改成 Repeat / Clock / History 图标前缀，状态文字和「上次」收进整行 `title`；子任务行（`SubagentRow`）状态 = 图标 `subagent-status-<id>`（`data-status`，running 转圈 / permission 手掌 / retrying / error）；侧栏会话行的「委派 / 分叉」文字标签 → 标题后的图标 `session-delegate-mark`（Network / GitFork，`aria-label` 是原文字）。**最小字号 12px**：重建过的界面（侧栏 / 首页 / 会话头 / 页签条 / 输入框 / 一轮头部 / 自动化）里不再有 `text-[10px]` / `text-[11px]`（原型的最小字号就是 12px）；消息卡那片老皮肤还有，随 K3d 一起清。**对照截图**加了 `app-3-turn.png` / `app-3-turn--turn.png`（经 RPC 跑一轮带工具调用的对话、点开「过程」后截），给 K3d 用。**K3d 消息卡皮肤**（`MessageCard.tsx` / `MessageBubble.tsx` / `MessageListView.tsx`，PR #245）：用户消息 = 「你」头像（28px 圆角方 `bg-bg-tertiary`，文字是 `messageCard.you`）+ `bg-accent-muted` 气泡（圆角 12、`px-3 py-[9px]`、13.5px）——行头标签 / 左色条 / 常显时间都没了，折叠 · 回滚 / 分叉（`HeaderActions`）· 时间在气泡右上角悬停显示（`right-8`，最右是 MessageBubble 自己的复制键），批量模式时头像位换成选择框；轮里的助手卡分两种（`decideTurnRow` 多了 `part: "final" | "step" | null`，`MessageCard` 多了 `turnPart` prop，行上带 `data-turn-part`）：最终回答 = 描边气泡卡（`rounded-xl border border-border-primary bg-bg-elevated py-1.5`，横向内边距由 TextContentCard 的 `px-3` 给，工具 / 自定义块在气泡里再包一层 `px-2 py-1`），「过程」里的步骤不套气泡（`py-0.5`，工具卡自己带描边）；正文行 `sm:pl-[38px]` 缩进到头像右边（手机不缩）。**去掉的东西**：助手每块的左色条（`border-l-[3px]` + `getBlockBorderColor`，那个函数还在 block-border.ts 里只是没人用了）、每条消息底下那行 token 徽标（`MessageBubble` 新 prop `showMeta`，轮里的助手卡传 false；token 用量在「状态」页签的 `StatusTabTokenBar`）、消息区底色从 `bg-bg-elevated` 改成原型的 `bg-primary`。**工具卡照原型 `.trow`**：`CARD_CONTAINER_BASE` 只剩形状（`rounded-lg border overflow-hidden transition-colors`），颜色由 `CardContainer` 按状态给（默认 `border-border-primary bg-bg-elevated`、运行 `border-status-info/40 bg-status-info/5`、出错 `border-status-error/40`——`BashRenderer` 自己的容器和 `borderBg` 同步，`BashRenderer.test` 断言的是默认边框类名）；`ToolCardHeader` 行 `min-h-8 px-2.5`、悬停 `hover:bg-bg-tertiary`、时长标签 12px。消息卡这片（`tool-renderers/*`、`ToolExecutionCard`、`ThinkingCard`、`MessageMetaFooter`）的 `text-[9/10/11px]` 全部 → 12px，`InlineCodeViewer-expand-font-size` 测试改成认 `text-xs`。「更早的轮」折叠键照原型 `.turnfold`（34px / 13px）。侧栏分段切换的英文标签（Automations）放不下：格子 `min-w-0` + 标签 `truncate` + `title`。**没动的**：没有轮容器的独立卡（压缩摘要等，`chrome="full"`）仍是带卡头的老样式；工具卡的 Input / Output 两段折叠结构还在（原型是一行 + 展开）；审批卡盖在内容区上。**K5 面板皮肤**（`WorkspacePanel` / `PanelHeader` / 各面板，分支 `feat/session-first-p4k4-panels`）：工作区面板不再有自己的标题行（页签就是标题；只有插件面板留一行说明是哪个扩展的）；`primitives/PanelHeader` 照原型 `.pane-h`（46px、bg-secondary、底边线、13px 正文色，图标默认三级灰——`PanelHeader.test` 跟着改）；文件面板 = 原型 `.panelview`（左栏 270px bg-secondary p-2，`ExplorerSidebar` 的头变成 `.note` 行：文件夹图标 + 项目名 + 新建 / 刷新，不再有大写 EXPLORER；`TreeNodeItem` 行 30px / 圆角 6 / 选中 accent-muted，目录名不再蓝字加粗）；Git 面板头部 40px bg-secondary（分支名加粗、领先落后用文字色、动作键 28px、右栏图钉删了）、分区标签照 `.note`（12px 不加大写）、非仓库空状态照 `.empty-pane`（这个面板的文案仍是写死的英文）；状态面板不再写一遍「状态」（刷新键在右上角）、分区开关 30px、权限档位 = 描边按钮（选中紫边 + 浅紫底，不再整块黄 / 绿）；审查面板头部动作 = 描边 `.btn`、空状态绿色对勾；审批空状态对勾图标；自动化面板标题照 `.set-h`（18px）+ `.set-sub`，空状态不画虚线框；设置页整窗 bg-primary、导航选中 accent-muted（不是紫字 + 左紫条）、分组标题 = 图标 + 分组名（「设置分组」小标签删了）、视图模式 / 字体两处分段控件照 `.seg`（选中 = 浮起浅色格，不是整块紫）；面板组件里的 `text-[9/10/11px]` 全部 → 12px（bash / resources / hooks / snapshot / memory / rules / git…）。**没动的**：Bash 面板还是"进程卡列表"（原型是终端输出，语义不同）；「插件」页签仍复用「资源」面板（独立面板是第 3 期的欠账）；设置的两级导航结构没压成原型的一级。**对照截图**：`e2e/acceptance/prototype-panels.spec.ts`（zh-CN 1280×720，项目初始化成 git 仓库，逐个面板 `app-4-panel-*.png` + 设置 `app-5-settings.png`），原型侧 `evidence/shoot-prototype.mjs` 的 `proto-6-panel-*.png`（要先点开「＋」弹层再点 tab-add，只点 ptab 什么都不会发生）。**护栏**：`test/regression/jsx-comment-guard.test.ts`——用 TypeScript AST 扫 `src/mainview` 下所有 .tsx，JsxText（标签之间的裸文字）以 `//` 或 `/*` 开头即红；2026-12-02 同一个错犯了两次（ChatPanel、StatusPanel 都是截图才发现），tsc / eslint / 单测都抓不到。**K6 工具一行式**（用户 2026-12-02 给了参照图——ZCode 自己的过程列表：「每一个工具一行，这样才是最快的方案。需要的话再展开看详细的信息就好了……在尾部有失败、成功……把以前那些不好的全干掉」；他同时定了「它没有所谓的 bash 了，它应该就是工具了」）：`lib/tool-row.ts`（纯函数：`classifyTool` 把工具名归到 read / exec / edit / write / search / web / ask / other，`summarizeToolBlock` 从 toolCall / toolResult / toolExecution 三种块算出「动词类别 + 目标 + 图标 + 状态 + 耗时」——bash 的目标先取模型给的 description、没有再取命令第一行；`addToolBlockToCounts` 给过程开关计数）+`chat/turns/ToolRow.tsx`（`ToolRow`：一行 = 动词（固定宽 3.25rem）+ 图标 + 目标 + 行尾状态（失败 = 红字带虚线下划线「执行失败」、运行中转圈、后台运行黄、耗时灰）+ 悬停出现的箭头；点开在下面画 `detail` = 原来那整张工具卡；`ThinkingRow` = 「思考 + 开头 80 字」点开看全文）。`ContentBlockRenderer` 新 prop `compact`（MessageBubble → 同名 prop；MessageCard 在 `turnPart === "step"` 时传 true）：工具块 / 思考块走一行式，其它块照旧；一行式里 card 块不再包 `px-2 py-1`。点开后卡头不重复画：`ToolCardHeader` 根节点带 `data-tool-card-header`，`index.css` 里 `.tool-row-detail [data-tool-card-header]{display:none}`。`TurnSummary` 多了 `toolKinds`（`decideTurnRow` 的 header 也带 `kinds`），过程开关文案从「工具 ×N」改成按类别「已读 1 · 已执行 1 · 已改 1」（`formatKindCounts`，没分类信息退回旧文案）；e2e `turn-containers` 断言 `/Process · 1 steps · ran 1/` 并点开一行才看到 `mock-tool-ran`。**Bash 面板删了**：`PRIMARY_PANELS` 去掉 "bash"、`WorkspacePanel` 的 `BashPanelHost` 删了（id 还留在类型里给老配置兜底）；`workspace-tabs.spec` 改成加 4 种。**假模型新场景 MULTITOOL**（`test/helpers/mock-model.ts`：按最后一条用户消息之后的工具结果数决定下一步——read README.md → bash → edit → `MULTITOOL_DONE`），parity spec 的 `app-3-turn*.png` 用它；项目里要先写 README.md，不然 read / edit 真的失败（那也该显示成「执行失败」，`app-3-turn-failed-rows.png` 就是这个态）。顺手：消息行 `CHAT_LIST_ITEM_CLASS` 加 `mx-auto w-full max-w-[860px]`（原型 .amsg 居中 860）、轮里正文缩进 38px 不再只在 ≥sm。坑：行状态徽标的 testid 原来叫 `tool-row-status`，会被 `[data-testid^="tool-row-"]` 一起数进去 → 改名 `row-status`。没做：编辑行的 +N −N（`diffStats` prop 留着，上游 edit 的结果里没有行数）。**平铺（用户 2026-12-02 的第二条方向，优先级高于原型 v7 的气泡）：「不需要太多的框框去框起来，就直接平铺开来……每一条消息都平铺开来，也不用说有分隔线……需要的话就点击进去看，有一些点击是会联动右侧面板，有一些点击就是直接展开……你不是 ZCode 的吗？你应该最清楚」**——照 ZCode 自己的对话流：用户消息 = 「你」头像 + 素文字（没有 `bg-accent-muted` 气泡了）、最终回答 = 素文字（没有描边卡）、一轮头部的状态胶囊只留一点底色不描边、「更早的轮」折叠键不描边不铺底、点开一行后的详情里卡不描边不铺底（`.tool-row-detail > [data-block-id]`，bash 的输出 `[data-bash-output]` 直接一块代码面、折叠头藏掉）。点击联动：**文件类工具行（read / edit / write）点一下 = 右侧「文件」面板里打开这个文件**（`lib/open-file-in-panel.ts`：相对路径按当前会话的项目目录补全 → `openPanel(sessionId,"files")` → 等 `filesPanelActive` 变 true 再 `openFile`，不然预览会盖在聊天区上），行尾箭头才是展开详情；其它行点 = 展开。`ToolRow` 的行容器里按钮和箭头包在一层 `flex` 里，详情在外面——不然 flex 容器会把详情排到行右边去。e2e：parity spec 点第一行（read）断言文件面板里出现文件内容。**过程分页 + 贴紧（用户 2026-12-02：「不要一次性把所有工具全部展开，每次展开一定的数量」「要贴紧一点点，不需要有太大的行高」）**：`useTurnContainerStore` 多了 `stepLimitByKey` / `stepLimit(sessionId, turnId)` / `moreSteps`（一页 `PROCESS_PAGE_SIZE = 10` 条中间步骤，key = sessionId + turnId，对象每次换新给 memo 当依赖）；`decideTurnRow` 多两个入参 `stepIndex`（这条中间步骤在轮里的序号，memo 里按 `turn.assistantMessageIds.slice(0,-1)` 算）/ `stepLimit`，超过上限的中间行 `hideRow`（带交互卡的 `forceVisible` 行不受限），最终一条的 decision 带 `hiddenSteps`，MessageListView 在它上面画 `turn-more-steps`（「还有 N 个步骤 · 再展开一页」）。行高：`ToolRow` / `ThinkingRow` `min-h-[26px] leading-none`、步骤卡 `py-px`、详情 `pb-1`。假模型场景 `MANYTOOLS`（13 条 bash，`MANYTOOLS_DONE`）；parity spec 的 `app-3-turn-paged.png` = 13 条只露 10 条 + 按钮，点一下 13 条。注意 reload 会把过程折叠状态清掉——文件行联动那一步要放在 reload 之前。**K7 设置页（照原型 v7 重排）**：从"4 组 → 10 页的两级导航 + 一堆带边框的块"改成原型的**单级 196px 导航**（`SETTINGS_NAV`：模型 / 档位 / MCP / 机器 / 默认空间 / 显示 / 通知 / 配置层级 / 插件 / 预览域名 / 外部 Agent / 用量 / 关于；旧 id `project` → `space`、`retry` → `models` 做别名不破调用方）+ 一页 = 18px 标题 + 一句说明 + 若干"一行一张卡"（`settings/settings-primitives.tsx` 的 `SetTitle/SetSub/SetH2/SetCard/SetText/SetTable/SetChip/SetDot/SetSwitch`），删掉 `ResourcesSection`（每页各带入口），原型里没有真实数据源的条目（收藏列、已配置 N 个、添加 server 按钮）诚实省略不伪造；默认落「模型」页（全局默认 = Pro 档跳档位页、可用模型表、认证说明 + 自动重试并进本页一节）。**待做**：K4 配色 / 间距细对；首页胶囊标签缩短；右边会话圆点栏（问过用户，没答）；状态面板「插件」分区里按路径猜的 9px「全局 / 项目」小徽标（`StatusPanel.tsx`，和 `derivePluginScope` 同一个毛病，存量）。
- **K8 Git / K9 状态摘要 / K10 插件独立面板（照原型 v7）**：**K8 Git**（`components/git/GitPanel.tsx` / `GitCommitInput.tsx` / `GitBranchSelector.tsx`，`locales/*/git.json`）：中文化（`git` 命名空间），头部「提交」「推送」文字键 + 领先 / 落后数字，文件行 = 状态字母（`M/A/D/R/C/?`）+ 等宽完整路径（`git-file-row`，带 `data-status`），最近提交默认展开（`git-commits-toggle`、`git-commit-row`、`git-commit-hash`），提交输入框点「提交」才展开（不是默认挂着两个提交键）。**K9 状态摘要**（`components/status-panel/StatusSummary.tsx`）：状态面板顶部加 4 行摘要（模型 + 档位 / 扩展数 + 名字 / 已连接 MCP / 机器 + 隔离或项目目录，整页 760px 居中；原有权限 / Shell / MCP 工具 / LSP / 插件 / 技能 / Loop 分区保留在下面）。**K10 插件独立面板**（`components/plugins/PluginsPanel.tsx`，替换 `WorkspacePanel` 里借用的 `resources` 面板；「资源」仍从「＋ › 更多 › 资源」进）：每个产品扩展一张卡（过滤 `_` 内部模块），带 UI 面板的排前面并在开启时直接嵌 `PluginPanelFrame`（沙箱 iframe）；副标题只写注册面真实事实（工具 / 命令 / 通道 / 事件 / 面板数，都没有时写已加载 / 已停用），不按 `derivePluginScope` 猜来源（app 自带扩展走 `-e` 从仓库加载，按路径前缀猜永远是"项目级"）。单测：`GitPanel.test.tsx` / `StatusSummary.test.tsx` / `PluginsPanel.test.tsx`；验收：`prototype-panels.spec.ts` / `settings-surfaces.spec.ts`。
- **顶部以会话为单位（PR-I，用户纠正后补的）**：聊天视图最顶上一行原来是项目页签栏（`TabBar`，PR-E 把它写成"右上角只留＋加项目"——原型 v7 的 `renderSession` 顶部是会话头、根本没有项目页签，我在"原型 → 计划"那一步读错了，之后 4 期都没逐屏对照原型）。现在：`components/session-first/SessionHeader.tsx` = [＋ 新会话] [标题（点一下就地改名）] [空间] [隔离] [机器（SSH 名 + 连接状态着色）] [智能体] [模型 ▾（能换：`hooks/use-model-switch.ts`，和左栏底部共用）] [权限] [思考] … [复制链接 `#/s/<id>`] [置顶]，画在聊天列里、工作区页签之上；**`TabBar` 整个删掉**（含 `tab-dot` 和它的 4 个测试）。胶囊按原型：空间 / 权限 / 思考只展示，模型可换。**项目不再是导航单位**：只在会话头的空间胶囊、侧栏 Groups、首页输入框下的项目胶囊出现；选项目（ProjectPickerDialog）= 回首页预选空间（`App.handlePickProject`，快捷创建例外——它本来就要直接建会话开跑），SSH 向导 `onOpened` 一律回首页写机器 / 空间参数（不再 `activateProjectTab`）。项目 tab 在 store 里还在（`projectTabs` 驱动 `sessionsByProject` / 恢复流程），只是没界面、也没人关了 → `addProjectTab` 封顶 `MAX_PROJECT_TABS = 12`（`capProjectTabs`：淘汰最旧的、空闲的、非当前的，有在跑的永不淘汰）；启动恢复仍走 `restoreOpenTabs` → 上次活跃会话（现在直接落在那个会话里，不是落在项目 tab 上）。**规矩**：旧的"等 app 起来"选择器 `[data-testid="tab-bar"]` 全部换成 `session-header`（70 处，精确字面量替换 + 逐处核对）；行为级的（项目 tab 关闭 / 切换）删掉或改成会话头的行为。**没做**：从会话头换空间 / 权限 / 思考（按原型只展示）。**PR-J（原型对照尾巴）**：侧栏会话行和会话头的「机器」标签对 SSH 会话显示机器名——`stores/use-remote-projects-store.ts`（路径 → `RemoteProjectRef`；来源 `project.listRecent` 里带 `remote` 的记录 + `openProjectTab` 时 `remember`，封顶 200），`useRecentSessions.refresh` 顺带 `load()`；`SessionRow` 的 `session-machine`（`data-remote`）和 `SessionHeader` 的机器胶囊都读它（tab 上的 `remote` 只做兜底）。验收 `e2e/acceptance/session-header.spec.ts`（没有项目页签、六个胶囊、改名同步侧栏、置顶刷新还在、复制链接 = `#/s/<id>`、＋ 回首页继承空间、跨项目刷新回到上次活跃会话、手机一行）；单测 `test/unit/components/SessionHeader.test.tsx`、`test/unit/stores/session-project-tab-cap.test.ts`。
- **首页（第 1 期 PR-A）**：`useHomeStore.active`（或没有任何项目 tab）时 `App.tsx` 渲染 `components/home/HomeLayout`（`HomeLayout` = 侧栏 + `HomeView`）替代 `MainLayout`，不再有 WelcomePage（已删）。**按下发送才建会话**：`lib/home-start.ts`（纯编排，依赖注入，单测 `test/unit/lib/home-start.test.ts`）→ `session.create`（不传 projectPath = 默认空间）→ `openProjectTab`（`lib/session-first-actions.ts`：复用现有项目 tab 机制，默认空间的 tab 叫「默认 · 日期」且不进最近项目）→ `agent.start`（带 `agent`）→ `setActiveSession` → `waitForAgentReady` → 套参数（权限 / 思考 / 档位 / 模型，和 `createNewSession` 的尾巴一致：有来源会话就整份复制档位配置）→ `setInputText` + `sendMessage`（事件流一行不改）。任何会话被激活（`useSessionStore` 订阅）就 `closeHome()`。左栏「+」（`new-session-button`）只是 `openHome({ contextSessionId })`，**不再立刻建空会话**；参数默认继承来源会话（空间 = 它的项目目录，没来源 = 默认空间），胶囊：机器（本机，纯展示）/ 空间（沿用 · 默认 · 最近项目 · 其它项目…）/ 智能体 / 档位 / 模型 / 更多（权限 · 思考）。
- **一个侧栏（第 1 期 PR-B）**：`components/session-first/SessionFirstSidebar` 首页和聊天视图共用（`MainLayout` 传 `bottomSlot=<SidebarBottomControls/>`，`HomeLayout` 传 `onOpenSettings`）；老的 `left-sidebar/LeftSidebar`、`session-sidebar/SessionSidebar`（1600 行，兼作纯函数库）、`home/HomeSidebar` 都删了。四段 最近 / 分组（按项目）/ 筛选（全部 · 运行中 · 待处理 · 置顶 · 未读 · 今天 · 子任务）/ 自动化；搜索在表头放大镜里（`session-search`）。**列表 = 服务端最近 200 ∪ 已打开项目的完整列表**（`lib/session-list.ts` 的 `mergeSessionLists`：两份都有时**本地那份的改名 / 置顶优先**——服务端条目可能是改名前的旧值，2026-12-01 CI 抓到行内改完名又被扫回去）——最近跨项目、打开着的项目一个会话不丢、总量有界。行（`SessionRow`）：状态图标 + 未读点 + 标题 + 距今 + 项目 · 分支 · 目录 · 隔离 · 本机 + 悬停卡；行尾「⋯」菜单 = 置顶 / 改名（行内）/ 复制 id / 重新加载 / 删除（`ConfirmDialog`）。子任务会话（`sess_sub_*`）默认不成行，挂在父行下面展开（`SubagentRow`）；**DelegationBadge 的「定位高亮」在这里消费 `revealTarget`**（展开父行 → 等 `subagent-item-<id>` 渲染 → 滚到中间 → 闪 2 秒；切回最近段 + 清搜索保证目标行在）。折叠不再整列消失：`SessionRail`（56px，最近 9 个会话变成状态圆点，点一下进去；`sidebar-collapse` / `sidebar-expand`）。侧栏缺省 244px（`use-layout-store` 的 `sessionWidth`，用户拖过的照旧）。testid：`session-sidebar` / `session-list` / `sidebar-segment-*` / `sidebar-filter-chips` / `sidebar-filter-*` / `sidebar-session-group` / `recent-session-<id>` / `session-row-menu-<id>` / `subagent-item-<id>` / `session-rail` / `rail-session-<id>` / `sidebar-open`。
- **未读**（`stores/use-unread-store.ts`）：不是当前会话的某个会话从「在跑」变成「空闲 / 待你处理」→ 记一笔；打开它 → 清掉。只看状态迁移（`computeNewlyUnread` 纯函数），持久化 `pi-unread-v1`，上限 300 条。`setupUnreadTracking()` 在 `App.tsx` 连接建立后装一次。**分支**（`hooks/useBranchLabels.ts`）：按目录问 `git.status`（带 `repoPath`，**不能复用 `useGitStore`——它是"最后一次 fetch 的项目"**），2 分钟缓存、非 git 记空、一轮最多 12 个目录。
- **自动化段**（`AutomationsSegment`）：loop 是全局的（settings.json `loopScheduler.loops`，不挂会话），所以用「当前会话，没有就最近的一个」跑 `loop-scheduler.callChannel`（`useLoopStore.load / toggle / remove`，会 persist + reload）；cron 翻成人话在 `lib/cron-describe.ts`；新建仍跳状态面板的 Loop 段（`useStatusStore.expandSection("loop")` + `openStatusPanel("status")`），首页上只看不建。
- **坑**：① `setActiveProject(skipAutoSession)` 会把 `activeSessionId` 置 null、`setActiveSession` 又会 `restoreInputDraft`——所以首页打的字要先存变量，等 `waitForAgentReady` 之后再 `setInputText`；② `openProjectTab` 前要像 `handleSelectProject` 一样 `cleanupActiveSession(prev)`，否则同一项目里换会话时旧会话的订阅泄漏；③ 别在 lib 里 import `./i18n`（有 `initReactI18next` 副作用）——仓库里不少单测把 `react-i18next` 整个 mock 掉，一 import 整个测试文件就起不来；文案经参数传进去（`DefaultSpaceLabel`）；④ 首页的 `chat-input` 就是 `InputBar`（同一个 testid），发送按钮在 `HomeView` 自己（`home-send`，`aria-label` 和 ChatPanel 的 Send 一致）；⑤ **renderer 里没有 `process`**——2026-12-01 侧栏读 `process.env.HOME` 整页崩成 ErrorBoundary，tsc / eslint / Node 单测全绿、只有 Playwright 抓到。现在 `eslint.config.mjs` 对 `src/mainview/**` 拦 `process` / `process.env`（唯一豁免 `lib/home-dir.ts`：typeof 守卫 + server 经 `project.getHomeDir` 给）；家目录统一 `getHomeDir()`，app 连上后 `ensureHomeDirLoaded()`；⑥ `deleteSession` 只删 `sessionsByProject` 里找得到的会话——"最近"列表里带来的 meta 要先 `registerSessionMeta` 再删 / 置顶 / 改名；⑦ 别处（CLI / MCP / 另一个浏览器）起的新会话靠 `agent.session_status_changed` 推送触发重拉（去抖 400ms），没有这条要等 60s 定时；扫描回来的状态不覆盖实时表里"在跑"的（否则未读判定误记）；⑧ 快照里的 `status` 是 `"idle" | "running"`、运行时表是 `SessionStatus`——统一走 `rowStatusOf`；⑨ **rpc-core 对同一 eventType + filter 的 `subscribe` 是"替换处理器"，不是追加**（`dist/index.js` 的 `generateSubscriptionKey` → "Reusing existing subscription"）：`useRecentSessions` 起初自己 `subscribe("agent.session_status_changed")`，把 `setupProjectStatusSubscription` 的处理器顶掉、unmount 时 `unsubscribe` 还把共享订阅拆掉（`projectStatusSubId` 仍是死 id，再也不会重订）——结果状态推送全断、未读点永不亮（CI 四轮才定位到）。规矩：前端每个事件只有一个订阅者（`session-subscriptions.ts`），别的模块用 `onSessionStatusChanged(listener)` 旁听（返回退出函数）；`api-client.ts` 对同 key 重复订阅会 `log.warn("duplicate event subscription …")`。同类存量也已修：`BashPanel.tsx` 原先自己 `subscribe("bash.event", …, { sessionId })`，和 `setupSubscriptions` 里那条同 key——面板开着时聊天里的 bash 工具块收不到事件、关掉后那个会话的 bash 订阅就死了；现在经 `onBashEvent(sessionId, listener)` 旁听（单测 `test/unit/stores/bash-event-fanout.test.ts`）。
- **会话地址**：`lib/session-route.ts`（`#/s/<id>`，`createSessionRouter` 注入 location/history，单测 `test/unit/lib/session-route.test.ts`）；启动时恢复流程读同一个 hash（`restore-flow.ts` Path 1 兼容老的 `?session=`），之后 `hashchange`（推送打开 / 手输 / 前进后退）→ `openSessionById`；当前会话变了 `replaceState` 同步地址（恢复完成后才开始，别把启动时要读的 hash 抹掉）。
- **跨项目「最近」**：`project.scanRecentSessions { limit? }`（`session-scanner.ts` 的 `scanRecentSessions`：全部项目的会话文件按 mtime 全局排序，只解析前 limit 个 + 置顶的，上限 200，`truncated` 标记；单测 `test/unit/lib/scan-recent-sessions.test.ts`）；前端 `hooks/useRecentSessions.ts`（挂载 / 聚焦 / 会话列表变化 / 状态推送（经 `onSessionStatusChanged` 旁听）/ 60s 刷新；单测 `test/unit/hooks/useRecentSessions.test.ts` 含"不自己订阅"护栏）；四段的筛选 / 分组 / 搜索是纯函数（`lib/session-list.ts`，单测 `test/unit/lib/session-list.test.ts`）。
- **验收**：Playwright `e2e/acceptance/session-first-home.spec.ts` 9 条（隔离 API + 假模型 + vite：首页直聊落默认空间 + 地址栏 + 刷新；最近 / 分组；继承与切回默认；项目胶囊；手机抽屉；聊天视图侧栏 = 同一个 + 折叠图标栏；搜索；改名 / 置顶 / 删除；自动化段 + 别的会话跑完出未读点），证据 `PI_ACCEPTANCE_EVIDENCE_DIR`；渲染冒烟 `test/unit/components/session-first-sidebar.test.tsx`（happy-dom，四段 / 搜索 / 行操作 / 子任务行 + 定位高亮 / 自动化 / 图标栏）。`docs/ui/popover-menus.md` / `button-density.md` 的组件表（`HomeChip`、行菜单、图标栏）**还没补**——主检出里这两个文件有用户未提交的改动，等它们提交后再加。

- **默认空间**：没选项目时新会话落在 `<defaultSpaceDir>/<YYYY-MM-DD>/`（缺省 `~/pi-space`），`session.create` **负责建这个目录**（`mkdir -p`；用户显式传的 `projectPath` 必须本来就在，不替他建）。根目录在 `config.json` 的 `defaultSpaceDir`（`project.getDefaultSpaceDir` / `project.setDefaultSpaceDir` 读写，`src/shared/lib/default-space.ts` 只做纯计算）。**坑**：`project-config.ts` 的 `parseConfig()` 是字段白名单——新加的键只写进 `ProjectConfig` 接口和 setter 不够，没加进 `parseConfig` 就是"写得进去、读不回来"，而且不报错（2026-12-01 集成测试抓到的）。新键要三处都加：接口、`parseConfig`、`hasUserData`（否则主文件只有这个键时会被当成空配置、从 `.bak` 恢复旧的）。
- **会话级智能体**（上游没有 switch_agent / 选 agent 的 RPC，app 在 `extensions/_host/agent-select.ts` 自己做的）：
  - `agent.switchAgent`（界面 Agent 面板、`ForkDialog`、会话打开时的恢复用的同一个 RPC）→ `__host set_session_agent`：记下当前智能体；定义里有 `tools` 就 `api.setActiveTools()` 收窄激活工具（记住收窄前的，回默认时还原）；每选一次（回默认也算）`pi.appendEntry("agent_selected", { name, tools?, at })`。名字缺省 / `"build"` = 回默认；定义不存在抛 `Agent "<name>" not found`，不伪造成功。
  - 真正生效靠上游的 `before_agent_start`：每轮开始前把 `systemPromptOptions.customPrompt` 换成智能体定义的正文（工具说明 / 上下文文件 / cwd 这些段照旧）。集成测试里核对的是**假模型收到的系统提示里真的有这段文字**，不是只看名字。
  - 重开 / 切会话：`session_start` 里从 `ctx.sessionManager.getEntries()` 的最后一条 `agent_selected` 恢复（定义被删了就回默认）；`getLatestAgentChange` 也读它（fork 时代的 `agent_change` 条目照样认，哪个新用哪个）。"这个会话用的是谁"只记在会话文件里，不落旁路状态。
  - `agent.start` 新增可选参数 `agent`：启动后立刻 `switchAgent`，建会话时选智能体用。
  - 与 fork 的差异：没有 `agent_change` 条目类型；tier / thinkingLevel 不随智能体切换（各自走自己的 RPC）；结果里 `tools` 是定义里的白名单（默认智能体为 `[]`）。
  - **坑**：① 上游 `appendCustomEntry` 写的条目是 `{ type:"custom", customType, data:{…} }`——数据在 `data` 下，单测夹具别写成平铺的（写错了单测照样绿，真 CLI 一跑就露馅）；② 智能体 frontmatter 的 `tools` 是列表字段，YAML 列表和逗号分隔一行都认（`_host/agents.ts` 的 `coerceStringArray`），只写字符串不分割就不会收窄；③ `before_agent_start` 是上游 1.7.0 的事件，升级运行时版本时要复核；④ **`agent.start` 刚回就调 `__host` 会撞上 hello 还没到**（冷起的进程里扩展还在加载；本机快看不出来，CI 慢机上必红：`set_session_agent (the _host extension is not loaded) not implemented`）——`UpstreamRpcClient.switchAgent` 先 `bridge.waitForChannel("__host", 10s)` 再调（`UpstreamBridge.waitForChannel`，单测 `test/unit/agent/upstream-bridge-wait-channel.test.ts`）；以后任何"启动后立刻打 `__host`"的路径都要这么做，别的调用都是界面稍后才发、不受影响。
- **测试**：单测 `test/unit/extensions/host/agent-select.test.ts`（选 / 回默认 / 从条目恢复 / 往返）、`agents-frontmatter.test.ts`（`tools` 三种写法）、`test/unit/lib/default-space.test.ts`；集成 `test/integration/acceptance/default-space-agent-live.test.ts`（隔离真 server + 真 CLI + 假模型：默认空间落位与建目录、智能体提示进了系统提示、工具收窄与还原、`forceNewProcess` 重开仍生效、`switchAgent` 回默认、未知名字报错）。改这条链路时同步更新这些测试和本节。

## 数据持久化

### 前端持久化：`~/.pi/chat/config.json`

通过 `src/shared/lib/project-config.ts` 管理，使用串行队列（`loadAndSave`）防止并发写竞争，写入前自动备份到 `config.json.bak`。

```jsonc
{
  "recentProjects": [...],        // 最近打开的项目
  "activeProject": "...",         // 当前活跃项目路径
  "openTabs": [...],              // 打开的 tab 列表
  "pinnedSessionIds": [...],      // 固定的 session
  "favoriteFolders": [...],       // 收藏文件夹
  "disabledSkills": ["skill-a"],  // 全局禁用的 skill 名（不区分项目）
  "disabledPlugins": {            // 按项目禁用的 plugin 路径
    "/path/to/project-a": ["/plugins/x/index.ts"],
    "/path/to/project-b": ["/plugins/y/index.ts"]
  },
  "modelFavorites": [...],        // 收藏的模型
  "defaultSpaceDir": "~/pi-space" // 默认空间根目录（没选项目时新会话落 <它>/<YYYY-MM-DD>/；省略 = ~/pi-space；改了要经 getDefaultSpaceDir 读，parseConfig 是白名单）
}
```

### 后端持久化：Settings（CLI 管理）

- **全局**: `<agentDir>/settings.json` — 通过 `agent.getSettings` / `agent.setSettings`（scope="global"）
- **项目**: `<cwd>/.pi/settings.json` — 通过 `agent.getSettings` / `agent.setSettings`（scope="project"）
- Settings 中的 `extensions` 字段支持模式语法：`-path`（排除）、`+path`（强制包含）、`!pattern`（glob 排除）
- Settings 修改后需调用 `agent.reload` 才能生效

### Project-scoped 用户态状态规范

用户本机私有、但语义上属于某个项目的状态，必须按项目目录隔离，不能继续堆到 `<agentDir>` 根目录的大 JSON 文件里。

```text
<PROJECT_USER_STATE_DIR>/
  trust.json              # 用户是否信任该项目，可被父目录决策继承；app 的决定经 --approve / --no-approve 传给上游 CLI（上游只读它自己的 <agentDir>/trust.json）
  path-permissions.json   # legacy path permission fallback，仅本机私有
  metadata.json           # 后续项目私有元数据预留
  requirements/           # 需求流水线的事实源（extensions/requirements）：REQ-<n>.md 一条需求一份文档 + inbox.jsonl 三个入口的原始反馈
```

边界规则：

- `<PROJECT_USER_STATE_DIR>/...`：用户本机私有状态，不进仓库，例如 project trust、session fallback、自动审批历史、项目私有权限缓存。
- `<PROJECT_SHARED_DIR>/settings.json`：项目共享配置，只有项目已 trust 后才允许写入，例如 `permissions.rules`、项目 extension 配置。
- `<PROJECT_SHARED_DIR>/agents/` / `<PROJECT_SHARED_DIR>/rules/`：项目共享 agent/rule 定义，属于仓库态配置。
- `<PI_AGENT_DIR>/settings.json`：真正全局的用户默认配置，不应混入按项目分组的状态。
- `<PI_APP_CONFIG_DIR>/config.json`：pi-agent-chat UI 的最近项目、打开 tab、收藏等 app 级索引；它可以记录“打开过哪些项目”，但不能承载项目权限/trust 规则。

迁移/兼容要求：

- 新写入必须写 project-scoped 用户态目录。
- 旧的 `<PI_AGENT_DIR>/trust.json` 和 `<PI_AGENT_DIR>/path-permissions.json` 只允许作为兼容读取来源；不要再向旧全局大文件写入新项目状态。
- 如果新增项目私有状态，先定义 `projects/<encoded-project-path>/` 下的文件，再接 UI/RPC；不要新增“全局 JSON + cwd key”的结构。

### 持久化路径变量

所有持久化路径必须用下面变量描述。新增变量前先补本节和“写入路径注册表”，再写代码；不要在业务代码里直接手写 `~/.pi/agent/...`、`~/.pi/chat/...` 或 `<cwd>/.pi/...` 的新变体。

| 变量                           | 生成规则                                                                                     | 说明                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<PI_APP_CONFIG_DIR>`          | `~/.pi/chat`                                                                                 | pi-agent-chat app 级 UI 状态目录，只保存 UI 索引和偏好。                                                                                                                                                      |
| `<PI_AGENT_DIR>`               | `process.env.PI_CODING_AGENT_DIR ?? ~/.pi/agent`                                             | fork CLI 的用户态根目录。所有 agent 私有状态都必须从这里派生。                                                                                                                                                |
| `<PROJECT_ROOT>`               | 当前会话的 canonical project path                                                            | 用户正在操作的项目根目录。普通目录是自身路径；git worktree 见下方规则。写入前必须经过 path guard / trust 规则。                                                                                               |
| `<PROJECT_SHARED_DIR>`         | `<PROJECT_ROOT>/.pi`                                                                         | 项目共享配置目录，可进仓库。写入前必须确认 project trusted。                                                                                                                                                  |
| `<PROJECT_KEY>`                | `encodeProjectPath(<PROJECT_ROOT>)`                                                          | 项目路径稳定编码。不是随机值，也不是完整路径替换；当前算法是 `fnv1a32(projectPath) + "--" + sanitizedBasename.slice(0, 48)`。                                                                                 |
| `<SESSION_BUCKET_KEY>`         | legacy `encodeCwd(<projectPath>)`                                                            | app 侧现有 session 目录桶编码，格式是 `"--" + path 去掉开头 "/" 后把 "/" 替换成 "-" + "--"`。只用于 session 扫描/兼容，不是项目身份。                                                                         |
| `<CWD_KEY>`                    | `encodeProjectPath(<cwd>)`                                                                   | fork extension storage 的 cwd 稳定编码。只用于 cwd legacy storage，不等同于项目身份。                                                                                                                         |
| `<SESSION_ROOT>`               | `<PI_AGENT_DIR>/sessions/<SESSION_BUCKET_KEY>`                                               | 某个 projectPath 下的会话历史根目录。                                                                                                                                                                         |
| `<FILE_STORE_ROOT>`            | `<PI_AGENT_DIR>/file-store`                                                                  | 每轮文件快照的对象库根目录（file-review / 回滚用）。根下还有两个维护用的点文件：`.maintenance.json`（上次维护时间）、`.maintenance-cache.json`（会话扫描缓存）。                                              |
| `<FILE_SNAPSHOT_STORE_DIR>`    | `<FILE_STORE_ROOT>/<fnv1a8(canonical project root)>`                                         | 某个项目的快照对象库：`objects/<2位>/<hash>[.gz]` + `metadata/<2位>/<hash>`。键是 fork 时代的 `computeProjectHash(resolveProjectIdentity(cwd))`（8 位十六进制，**不是** `<PROJECT_KEY>`），改了会丢历史快照。 |
| `<SESSION_ID>`                 | session manager 分配的 id                                                                    | 单个会话身份。不要用它替代 project key。                                                                                                                                                                      |
| `<EXT_NAME>`                   | extension package/name 的稳定标识                                                            | extension 私有数据目录的最后一级名称。                                                                                                                                                                        |
| `<PROJECT_USER_STATE_DIR>`     | `<PI_AGENT_DIR>/projects/<PROJECT_KEY>`                                                      | 项目维度、本机私有用户态状态目录。project trust、自动审批、项目私有权限缓存优先放这里。                                                                                                                       |
| `<SESSION_DATA_DIR>`           | `<SESSION_ROOT>/data/<SESSION_ID>/<EXT_NAME>`                                                | session 维度 extension 私有状态目录。                                                                                                                                                                         |
| `<PROJECT_EXTENSION_DATA_DIR>` | `<PI_AGENT_DIR>/project-data/<PROJECT_KEY>/<EXT_NAME>`                                       | 现有 extension 项目维度用户态目录，对应底层 `ctx.projectDataDir` / `getProjectDataDir()`。新核心权限/trust 状态不要放这里。                                                                                   |
| `<CWD_EXTENSION_DATA_DIR>`     | `<PI_AGENT_DIR>/cwd-data/<CWD_KEY>/<EXT_NAME>`                                               | legacy extension cwd 维度用户态目录。                                                                                                                                                                         |
| `<GLOBAL_EXTENSION_DATA_DIR>`  | `<PI_AGENT_DIR>/extensions-data/<EXT_NAME>`                                                  | 真正跨所有项目共享的 extension 状态目录。                                                                                                                                                                     |
| `<USER_MEMORY_DIR>`            | `<PI_AGENT_DIR>/memory`                                                                      | pi 自己的用户记忆根目录。可包含全局记忆规则、项目记忆 legacy 目录。不要写入宿主产品的记忆目录。                                                                                                               |
| `<PROJECT_MEMORY_DIR>`         | `<PROJECT_USER_STATE_DIR>/memory`                                                            | 新规范下的项目私有记忆目录。项目相关、但不进 git 的记忆优先放这里。                                                                                                                                           |
| `<PLUGIN_PROJECT_MEMORY_DIR>`  | `<PROJECT_EXTENSION_DATA_DIR>/memory`                                                        | 现有插件项目维度记忆目录，应通过 `ctx.projectDataDir` 派生。插件需要独立记忆索引、向量缓存、摘要缓存时使用。                                                                                                  |
| `<AUTO_MEMORY_PROJECT_DIR>`    | `<USER_MEMORY_DIR>/<MEMORY_PROJECT_BUCKET_KEY>`                                              | auto-memory legacy 项目记忆目录。当前实现仍在使用，后续重构可迁到 `<PROJECT_MEMORY_DIR>`。                                                                                                                    |
| `<HOST_CODEX_MEMORY_DIR>`      | `~/.codex/memories`                                                                          | Codex 宿主自己的记忆目录示例。pi 默认只可显式导入/只读引用，不应直接当作 pi 插件写入目标。                                                                                                                    |
| `<CLAUDE_GLOBAL_SETTINGS>`     | `~/.claude/settings.json`                                                                    | Claude Code 兼容输入源。pi 新功能默认不要写这里。                                                                                                                                                             |
| `<CLAUDE_PROJECT_SETTINGS>`    | `<PROJECT_ROOT>/.claude/settings.json` / `<PROJECT_ROOT>/.claude/settings.local.json`        | Claude Code 项目兼容输入源。pi 新功能默认不要写这里。                                                                                                                                                         |
| `<REMOTE_SYNC_AGENT_DIR>`      | `REMOTE_RESOURCE_SYNC_REMOTE_AGENT_DIR ?? <REMOTE_CHILD_REMOTE_RUNTIME_DIR>/agent-resources` | Standard SSH 本地资源同步后的远端 managed `PI_CODING_AGENT_DIR`。只放同步 bundle、远端 session/memory 等远端 runtime 状态；默认由 pi 管理，可安全覆盖其中的 `skills/agents/rules`。                           |
| `<TMP_DIR>`                    | `process.env.TMPDIR ?? os.tmpdir()`                                                          | 临时文件根目录，只能放可清理、可重建的数据。                                                                                                                                                                  |
| `<APP_LOG_DIR>`                | `process.env.LOG_DIR ?? <repo>/logs`                                                         | app/server 诊断日志目录。                                                                                                                                                                                     |

`encodeProjectPath()` 必须保持 app 侧和 fork 侧字节兼容。当前实现允许出现在路径中的可读后缀只保留 `[a-zA-Z0-9._-]`，其他字符替换成 `_`；前缀 hash 才是避免同名项目冲突的主身份。后续如果调整算法，必须提供迁移或 fallback 读取。

例子：

```text
PROJECT_ROOT = /Users/xuyingzhou/Project/study-web/猴子
basename     = 猴子
sanitized    = __
PROJECT_KEY  = <fnv1a32-of-full-path>--__

PROJECT_ROOT = /Users/xuyingzhou/Project/temporary/pi-agent-chat
basename     = pi-agent-chat
sanitized    = pi-agent-chat
PROJECT_KEY  = <fnv1a32-of-full-path>--pi-agent-chat
```

`PROJECT_KEY` 的 hash 输入是完整 canonical project path，所以两个不同目录即使 basename 一样，也会生成不同 key。可读后缀只用于人眼辨认，不能当唯一身份。

路径选择规则：

- 项目私有、用户本机状态：写 `<PROJECT_USER_STATE_DIR>/<feature>.json` 或子目录。
- 项目共享、可随仓库流转配置：写 `<PROJECT_SHARED_DIR>/...`，必须先 trust。
- 单次会话状态：写 `<SESSION_DATA_DIR>/...`。
- extension 真正全局状态：写 `<GLOBAL_EXTENSION_DATA_DIR>/...`，不能混入项目 key。
- 用户全局记忆规则：写 `<USER_MEMORY_DIR>/...`，例如全局 skip/guard 规则；不要混入项目专属内容。
- 项目私有记忆：新写入目标是 `<PROJECT_MEMORY_DIR>/...`；现有 auto-memory 仍兼容 `<AUTO_MEMORY_PROJECT_DIR>/...`。
- 插件项目记忆：写 `<PLUGIN_PROJECT_MEMORY_DIR>/...`，不要写到宿主产品目录，例如 `<HOST_CODEX_MEMORY_DIR>`。
- app UI 索引：写 `<PI_APP_CONFIG_DIR>/config.json`，不能存权限/trust 规则。
- 临时日志/缓存：写 `<TMP_DIR>`、`<APP_LOG_DIR>` 或明确 cache/tool/tmp 目录，必须可清理或可重建。

### Extension 存储 API 现状

底层 extension runtime 已经暴露四个标准数据目录。普通插件应优先使用这些 `ctx.*DataDir`，不要自己手拼 `<PI_AGENT_DIR>`：

| Extension API        | 当前路径                                      | 适用场景                                            |
| -------------------- | --------------------------------------------- | --------------------------------------------------- |
| `ctx.sessionDataDir` | `<SESSION_DATA_DIR>`                          | 当前 session 私有状态，例如 runtime state、临时日志 |
| `ctx.projectDataDir` | `<PROJECT_EXTENSION_DATA_DIR>`                | 当前项目下该插件跨 session 共享的用户态状态         |
| `ctx.cwdDataDir`     | `<CWD_EXTENSION_DATA_DIR>`                    | 按当前 cwd 隔离的 legacy/特殊状态                   |
| `ctx.globalDataDir`  | `<GLOBAL_EXTENSION_DATA_DIR>`                 | 该插件跨所有项目共享的全局状态                      |
| `ctx.projectRoot`    | `resolveProjectIdentity(cwd)` 的 canonical 值 | worktree-aware git root；用于 projectDataDir 编码   |

现有例子：

- `session-supervisor` 读取 `ctx.sessionDataDir/supervisor.json` 和 `ctx.projectDataDir/supervisor.json`。
- `auto-memory` 当前没有走 `ctx.projectDataDir`，而是自己写 `<USER_MEMORY_DIR>/<MEMORY_PROJECT_BUCKET_KEY>`；这是历史路径，需要兼容。

因此，插件项目维度记忆如果是插件内部数据，当前应放 `<PLUGIN_PROJECT_MEMORY_DIR>`，也就是 `ctx.projectDataDir/memory`。只有统一 memory provider 管理的项目级共享记忆，才进入 `<PROJECT_MEMORY_DIR>`。

### Memory 存储边界

Memory 是一等用户态数据，不等同于普通 cache。路径需要按“谁拥有”和“是否项目相关”拆开：

```text
<USER_MEMORY_DIR>/
  MEMORY.md 或全局索引预留
  .prefetch-skip-words.json        # auto-memory 当前全局 skip/guard 规则
  <MEMORY_PROJECT_BUCKET_KEY>/     # auto-memory legacy 项目记忆目录

<PROJECT_MEMORY_DIR>/
  MEMORY.md
  *.md                             # 新规范下的项目私有记忆

<PLUGIN_PROJECT_MEMORY_DIR>/
  MEMORY.md 或 plugin-index.json
  ...                              # 某插件自己的项目维度记忆/索引/缓存
```

`/Users/xuyingzhou/.codex/memories` 这类目录属于宿主 Codex 产品，不属于 pi 默认存储根。pi 插件如果要接入宿主记忆，应通过显式 connector/import/sync 协议读取或同步，并在 UI/权限上说明来源；不要直接把插件数据写进 `<HOST_CODEX_MEMORY_DIR>`。

所有权边界：

- `<PROJECT_MEMORY_DIR>` 归统一 memory provider 管。它是项目级共享记忆池，普通插件不要直接写文件；如果要写入项目记忆，应调用 memory provider 暴露的 channel/API，由 provider 做去重、索引、权限和格式维护。
- `<PLUGIN_PROJECT_MEMORY_DIR>` 归单个插件自己管。它只放该插件内部可解释的数据，例如索引、向量缓存、风险历史、扫描摘要。其他插件不要默认依赖它的内部格式。
- 如果插件产出的内容已经变成“整个项目以后都应该知道”的长期知识，应通过 memory provider 晋升到 `<PROJECT_MEMORY_DIR>`，而不是直接跨目录写入。

当前兼容现状：

- app fallback memory panel 读取 `<USER_MEMORY_DIR>/<SESSION_BUCKET_KEY>/...`。
- auto-memory extension 当前写 `<AUTO_MEMORY_PROJECT_DIR>/...`，其中 bucket 来自 legacy `encodeCwd(getProjectRoot(cwd))`。
- auto-memory 的全局 skip/guard 规则当前写 `<USER_MEMORY_DIR>/.prefetch-skip-words.json`。

后续新写入建议：

- 新项目记忆写 `<PROJECT_MEMORY_DIR>`。
- 新插件项目记忆写 `<PLUGIN_PROJECT_MEMORY_DIR>`。
- legacy `<AUTO_MEMORY_PROJECT_DIR>` 只保留读取、兼容和迁移。
- 如果要把 Codex 记忆作为来源，做成显式只读 source 或导入任务，不要共享写同一个目录。

### Git worktree 路径规则

Git worktree 不是特殊项目类型；每一个 worktree path 都可以作为一个 `projectPath` 打开会话，但 project identity 要区分两层：

- UI/session 层的 `<PROJECT_ROOT>`：当前打开的 worktree 实际路径。例如 `/repo-main-feature-x`。会话、文件浏览、写入权限、当前工作区切换都应使用这个路径。
- fork extension 层的 canonical git root：`resolveProjectIdentity(cwd)` 会识别 `.git` 文件里的 `gitdir: .../.git/worktrees/...`，并解析到主仓库 root。这个用于 extension 的 project storage 兼容，不能替代 UI/session 的 active worktree path。

现有 worktree RPC 行为：

- `git.worktreeList({ repoPath })`：以 `repoPath` 执行 `git rev-parse --show-toplevel`，再执行 `git worktree list --porcelain`，返回 Git 报告的每个 worktree 绝对路径。
- `git.worktreeAdd({ repoPath, branch, sourceBranch })`：默认创建到 `dirname(repoRoot) / (basename(repoRoot) + "-" + branch)`。

例子：

```text
repoRoot = /Users/xuyingzhou/Project/temporary/pi-agent-chat
branch   = permission-runtime

默认 worktree path:
/Users/xuyingzhou/Project/temporary/pi-agent-chat-permission-runtime
```

如果未来支持自定义 worktree 根目录，必须新增变量，例如 `<WORKTREE_ROOT>`，并登记默认值、配置来源和沙盒挂载策略；不要在 git handler 里临时拼另一个路径规则。

目录命名原则见 `docs/architecture/worktree-capability-boundary.md`：app 状态推荐收敛到 `~/.pi/chat`，runtime 状态保留 `~/.pi/agent`；源码 worktree 默认不要藏进 app config dotdir，除非它是明确的 Pi managed 临时工作区。

路径来源：

- Project picker / tab：来自 `<PI_APP_CONFIG_DIR>/config.json` 的 recent/open tab 项目路径。
- Worktree 列表：来自 `git.worktreeList` 的 Git porcelain 输出。
- 新 worktree 会话：`git.worktreeAdd` 返回 `worktree.path` 后，UI 调用 `createNewSession(worktree.path)`，所以新 session 的 `projectPath` 就是该 worktree 的实际路径。
- 文件 explorer / walker：调用 `file.listDir({ path })`，路径来自当前 active project/session 的 `projectPath` 或用户正在展开的目录；它不应该自己生成项目路径。
- Session 扫描：`project.scanSessions({ projectPath })` 使用 `<SESSION_ROOT>`，也就是 `<PI_AGENT_DIR>/sessions/<SESSION_BUCKET_KEY>`。

### 写入路径注册表（沙盒/挂载依据）

任何新增持久化写入都必须先归类到下面某一类；如果归不进去，先更新本节再写代码。沙盒、容器、远程执行、权限拦截都应以这张表为准。

| 类别                   | 路径                                                                                                                                                               | 谁写入/读取                                                       | 语义与约束                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| App UI 状态            | `<PI_APP_CONFIG_DIR>/config.json`                                                                                                                                  | `src/shared/lib/project-config.ts`                                | 最近项目、打开 tab、收藏、UI 层 disable 索引。只能存 app 索引，不存权限/trust 规则。                                                                  |
| Agent 全局配置         | `<PI_AGENT_DIR>/settings.json`                                                                                                                                     | fork `SettingsManager`                                            | 用户全局默认配置，例如全局 extensions/settings。不能塞按项目分组的状态。                                                                              |
| Agent 认证/模型        | `<PI_AGENT_DIR>/auth.json`, `<PI_AGENT_DIR>/oauth.json`, `<PI_AGENT_DIR>/models.json`                                                                              | fork config/auth/model 逻辑                                       | 用户机密和模型配置。沙盒默认不应复制，除非明确需要并经过安全处理。                                                                                    |
| Agent 全局资源         | `<PI_AGENT_DIR>/agents/`, `<PI_AGENT_DIR>/skills/`, `<PI_AGENT_DIR>/extensions/`, `<PI_AGENT_DIR>/prompts/`                                                        | package/resource loader                                           | 用户安装的全局 agent/skill/extension/prompt。沙盒可只读挂载，写入必须走安装/管理流程。                                                                |
| Agent 工具/二进制      | `<PI_AGENT_DIR>/tools/`, `<PI_AGENT_DIR>/bin/`, `<PI_AGENT_DIR>/npm/`, `<PI_AGENT_DIR>/git/`, `<PI_AGENT_DIR>/tmp/`                                                | package/tool manager                                              | 下载和构建出来的运行依赖。可缓存，可清理；不要把项目状态放这里。                                                                                      |
| Agent sessions         | `<SESSION_ROOT>/...`                                                                                                                                               | `SessionManager`, JSONL reader                                    | 会话 JSONL、session data、父子会话索引。属于用户运行历史，不进项目仓库。                                                                              |
| 文件快照对象库         | `<FILE_SNAPSHOT_STORE_DIR>/objects/<2位>/<hash>[.gz]`, `…/metadata/<2位>/<hash>`；根下 `.maintenance.json`, `.maintenance-cache.json`                              | file-snapshot / file-review（经 `_compat/file-store`）            | 每轮快照的内容寻址对象，用于变更审查 / 回滚。**有保留策略、体积有上限**（见下方「file-store 体积控制」）；不要再新增别的"只增不减"的快照 / 缓存目录。 |
| SSH 同步 Agent 根      | `<REMOTE_SYNC_AGENT_DIR>/skills`, `<REMOTE_SYNC_AGENT_DIR>/agents`, `<REMOTE_SYNC_AGENT_DIR>/rules`, `<REMOTE_SYNC_AGENT_DIR>/.remote-resource-sync/manifest.json` | `remote-resource-sync` + remote child runtime                     | Standard SSH managed 远端资源根。只同步低风险资源；远端 child 用它作为 `PI_CODING_AGENT_DIR`。不放本地密钥、models、memory、plugins、MCP、hooks。     |
| Session 扩展数据       | `<SESSION_DATA_DIR>/...`                                                                                                                                           | `getSessionDataDir()`                                             | 某个 session 私有的 extension 数据。生命周期跟 session 走。                                                                                           |
| Project-scoped 用户态  | `<PROJECT_USER_STATE_DIR>/...`                                                                                                                                     | trust/permission/local project state                              | 本机私有但属于某项目的状态，例如 `trust.json`、`path-permissions.json`、自动审批历史。                                                                |
| Project 扩展数据       | `<PROJECT_EXTENSION_DATA_DIR>/...`                                                                                                                                 | `ctx.projectDataDir`                                              | 现有 extension runtime 的项目维度用户态目录。新核心 trust/permission 状态不要放这里。                                                                 |
| CWD 扩展数据（legacy） | `<CWD_EXTENSION_DATA_DIR>/...`                                                                                                                                     | `getCwdDataDir()`                                                 | 现有 extension storage 的 cwd 维度用户态目录。不要新增核心权限/trust 状态到这里。                                                                     |
| 全局扩展数据           | `<GLOBAL_EXTENSION_DATA_DIR>/...`                                                                                                                                  | `getGlobalDataDir()`                                              | extension 的真正全局状态。不得存项目私有状态。                                                                                                        |
| 用户全局记忆           | `<USER_MEMORY_DIR>/...`                                                                                                                                            | `auto-memory` / memory connector                                  | pi 自己的用户记忆根目录。可存全局记忆规则；项目记忆应进入项目子目录或新规范目录。                                                                     |
| 项目记忆               | `<PROJECT_MEMORY_DIR>/...`                                                                                                                                         | memory / plugin providers                                         | 新规范下的项目私有记忆目录。不进 git。                                                                                                                |
| 插件项目记忆           | `<PLUGIN_PROJECT_MEMORY_DIR>/...`                                                                                                                                  | plugin providers                                                  | 插件自己的项目维度记忆、索引、向量缓存；当前由 `ctx.projectDataDir/memory` 派生。                                                                     |
| Auto memory（legacy）  | `<AUTO_MEMORY_PROJECT_DIR>/...`                                                                                                                                    | `auto-memory` extension                                           | 现有本机私有项目记忆目录。后续若重构，可迁到 `<PROJECT_MEMORY_DIR>/`。                                                                                |
| 宿主 Codex 记忆        | `<HOST_CODEX_MEMORY_DIR>/...`                                                                                                                                      | explicit connector/import only                                    | 外部宿主记忆源。pi 默认不直接写；需要显式授权的只读引用或导入/同步协议。                                                                              |
| 项目共享配置           | `<PROJECT_SHARED_DIR>/settings.json`                                                                                                                               | `SettingsManager` project scope                                   | 仓库态/项目态配置。只有 project trusted 后才允许写，例如 `permissions.rules`。                                                                        |
| 项目共享 agent/rule    | `<PROJECT_SHARED_DIR>/agents/`, `<PROJECT_SHARED_DIR>/rules/`, `<PROJECT_SHARED_DIR>/rules-config.json`                                                            | agent/rules loader                                                | 可随项目共享的 agent/rule 定义。写入前必须经过项目 trust 和权限检查。                                                                                 |
| Claude/兼容配置        | `<CLAUDE_GLOBAL_SETTINGS>`, `<CLAUDE_PROJECT_SETTINGS>`                                                                                                            | hooks/compat loaders                                              | Claude Code 兼容输入源。除专门兼容功能外，不要作为 pi 新状态写入目标。                                                                                |
| Bash 临时日志          | `<TMP_DIR>/pi-bash-*.log` 或 `<TMP_DIR>/pi-<bashId>.log`                                                                                                           | bash extension / executor                                         | 临时运行输出，便于 UI 打开日志。可清理，不作为持久配置。                                                                                              |
| App/server 日志        | `<APP_LOG_DIR>/...`, `<PI_AGENT_DIR>/*-debug.log`, `<TMP_DIR>/*debug*.log`                                                                                         | server/debug/session-supervisor 等                                | 诊断日志。不要存配置；沙盒可映射为临时或丢弃。                                                                                                        |
| 用户上传/调试临时文件  | gateway upload/debug temp dir                                                                                                                                      | gateway                                                           | 只作为传输或调试缓存。必须受 path guard 限制。                                                                                                        |
| 会话迁移备份           | `<SESSIONS_ROOT>.pre-upstream-backup-<时间戳>/<原相对路径>`（或 `--backup-dir` 指定目录）                                                                          | `scripts/migrate-sessions.mjs`                                    | 一次性迁移工具的原文件完整备份，保持相对路径；写入前校验字节数 + sha256 一致，绝不覆盖已有备份。dry-run 不创建。确认无误后整目录可删。                |
| 会话迁移侧车文件       | `<SESSION_ROOT>/<sessionId>.migration.json`（与会话文件同目录）                                                                                                    | `scripts/migrate-sessions.mjs`（读取：app 后续"回到原位置/fork"） | 记录被移除的 fork `leaf_pointer`（leafId=用户当时停留位置）与被移走的 `delegate_info` 原文；JSON，不含消息正文。已存在时绝不覆盖。                    |
| 需求流水线（实验）     | `<PROJECT_USER_STATE_DIR>/requirements/REQ-<n>.md`、`…/requirements/inbox.jsonl`（写入前的临时文件 `REQ-<n>.md.<pid>.tmp`，改名即删）；只读 `<PROJECT_SHARED_DIR>/requirements.json` | `extensions/requirements/store.ts`（`storeDirFor()`）           | 每条需求一份 Markdown 文档 = 事实源（原始反馈、移交文档、执行回报、验收结论、用户的决定）；inbox 是三个入口进来的原始反馈。属于用户数据，不自动清理（体量很小）；按 git 根目录识别项目，同一仓库的 worktree 共用。 |

写入规则：

- **禁止新增** `<PI_AGENT_DIR>/<name>.json` 且用 cwd/project path 当 key 的结构；这是全局大文件污染，也是并发热点。
- **禁止新增** 未登记路径：任何新写入路径必须先进入“持久化路径变量”和“写入路径注册表”。
- **禁止业务代码手拼根路径**：除 canonical helper/config 外，不要直接 `join(homedir(), ".pi", "agent", ...)`、`join(projectRoot, ".pi", ...)` 或复制 `encodeProjectPath()` 算法。
- **新增项目私有用户态**：写 `<PROJECT_USER_STATE_DIR>/<feature>.json` 或子目录。
- **新增项目共享配置**：写 `<PROJECT_SHARED_DIR>/...`，必须先确认 project trust，且失败时不能静默降级写项目目录。
- **新增 session 私有状态**：写 `<SESSION_DATA_DIR>/...`，不要写到项目目录。
- **新增 extension 全局状态**：只有确实跨所有项目共享时，才能用 `<GLOBAL_EXTENSION_DATA_DIR>/...`。
- **新增 memory 状态**：用户全局记忆写 `<USER_MEMORY_DIR>`，项目私有记忆写 `<PROJECT_MEMORY_DIR>`，插件项目记忆写 `<PLUGIN_PROJECT_MEMORY_DIR>`；不要直接写 `<HOST_CODEX_MEMORY_DIR>`。
- **新增缓存/下载产物**：必须放到明确 cache/tool/tmp 目录，并可重建、可清理。
- **新增沙盒支持**：先判断该路径是只读挂载、读写挂载、复制进入沙盒、还是禁止暴露；不要默认把整个 `<PI_AGENT_DIR>` 读写挂进沙盒。
- **旧路径兼容**：可以 read fallback，可以做一次性迁移；新写入必须进入新规范路径。

## Extension / Skill / MCP Toggle 机制对比

| 特性              | Extension (Plugin)                                               | Skill                          | MCP Server              |
| ----------------- | ---------------------------------------------------------------- | ------------------------------ | ----------------------- |
| **Toggle UI**     | StatusPanel Eye/EyeOff                                           | StatusPanel Eye/EyeOff         | StatusPanel 滑动开关    |
| **RPC 命令**      | `agent.setDisabledPlugin` + `agent.setSettings` + `agent.reload` | `agent.setDisabledSkill`       | `agent.toggleMcpServer` |
| **持久化**        | `config.json` (disabledPlugins) + settings (extensions `-path`)  | `config.json` (disabledSkills) | 内存（进程重启恢复）    |
| **生效方式**      | reload CLI runtime                                               | 即时（前端标记）               | 即时（断开/重连）       |
| **真正禁用**      | 是（extension 不加载）                                           | 否（前端标记，Agent 仍可调用） | 是（MCP 连接断开）      |
| **粒度**          | 按项目                                                           | 全局                           | 按会话                  |
| **乐观更新+回滚** | 有                                                               | 无                             | 无                      |

> upstream 后端的现状：扩展开关（`agent.setSettings` + `agent.reload`，经 `extensions/_host` 的 `__host` 通道）可用；**app 从不传 `-ne`**——`-ne` 是上游"关闭扩展发现 + 内置扩展"的开关，2026-11-29 之前一直传，四个静默缺口全出自它：内置 MCP 连接器不加载（`mcp.json` 一个 server 都不连，fork 时代有、重构后丢失）、`pi install` 的包不加载、项目级 `.pi/extensions/` 不加载、用户新丢的扩展文件要重启 app 才加载。现在 app 只显式 `-e` 自带的 `extensions/`，其余交给上游发现；子代理带官方 `--no-mcp`（多个进程不抢同一个 stdio server）；项目信任经 `--approve` / `--no-approve` 传给上游（上游只读它自己的 `<agentDir>/trust.json`，读不到 app 的 project-scoped 记录；见 `remote-resource-sync-policy.ts` 的 `getProjectTrustArgs`）。挡回归的是 `test/integration/agent/upstream-mcp-live.test.ts`（真实 CLI + 最小 echo server）和 `test/integration/agent/upstream-discovery-live.test.ts`（用户扩展 / 本地包 / 项目级扩展 + 信任 flag / `--no-mcp`）。`agent.toggleMcpServer` / `restartMcpServer` 在上游后端是显式 not implemented（列表 `getMcpServers` 可用，是按已注册的 `mcp__<server>__<tool>` 工具 + 设置合成的近似实现）。

### 权限运行时是一个扩展（upstream 后端）

- fork core 的权限运行时已迁为扩展：纯逻辑在 `extensions/_compat/permissions/`
  （搬运自 fork `src/core/permissions`，逐文件头标注来源），装配在
  `extensions/permissions/`（`tool_call` 事件拦截 + 两阶段提供方链 + 路径边界），
  `extensions/auto-approver/` 是 auto-approver 提供方的注册入口。架构、提供方
  链、与 fork 的差异表、`__app` 控制通道方法见 `extensions/_compat/README.md`
  的「权限运行时」一节；迁移决策逐条见两份 `MIGRATION.md`。
- 档位（`normal`/`autopilot`/`readonly`/`yolo` + 旧别名）是**进程内存态、默认
  `normal`**（fork 同款：不落盘、会话恢复不读回），经保留 channel `__app`
  （不进能力表）的 `get/set_permission_mode` 存取；app 侧
  `UpstreamRpcClient.setPermissionMode` / `getState().permissionMode` 消费，
  权限扩展未加载时保持显式 not implemented。
- "记住"规则写 `<PROJECT_SHARED_DIR>/settings.json` 的 `permissions.rules`
  （fork 同文件同格式，老数据直接可用；untrusted 项目降级 session 内存规则）。
  跨扩展的权限提供方注册用 `_compat/permissions/provider-registry.ts`（
  globalThis 单例）。Claude 兼容的 `PermissionRequest` 钩子（`pi-hooks` 扩展）
  经 `_compat/permissions/permission-request-registry.ts` 在弹审批卡之前表态：
  钩子 exit 2 = 否决，exit 0 只是不否决、审批卡照常弹出（fork 同款）。

## Ion 后端（PI_BACKEND=ion）

- `PI_BACKEND=ion` 启用 ion 后端（Rust host，Unix socket）；**默认后端是 upstream**（上游原装 pi），只有 `PI_BACKEND=ion` 才走 ion。`ION_HOST_SOCKET`/`ION_BIN`/`ION_AUTO_SPAWN` 可覆盖 socket/二进制/自动拉起。
- 代码：`src/shared/agent/ion-backend/`（transport/subscribe 泵/事件映射/消息扁平化/channel-map 声明式映射/capability 动态能力发现）。
- 架构定则：**直接适配 ion，不做 pi 格式兼容层**——app 拥有会话登记，ion 拥有内容与运行态真相；能力"有则显示、无则消失"（`agent.getChannelCapabilities`，pi 恒全有）。
- 方案/台账：`docs/plans/2026-09-25-ion-backend-adoption-plan.md`（含待补总清单附录 C）；契约矩阵：`docs/plans/ion-backend/contract-matrix.md`。
- E2E 一键复跑（全隔离，不碰正式 dev 栈与 ~/.ion）：`bash docs/plans/ion-backend/run-app-e2e-ion.sh`（WS 层 15 项）、`bash docs/plans/ion-backend/run-browser-e2e-ion.sh`（浏览器层 10 项）。
- 已知 ion 侧 P0：间隔 <3s 的连续 turn 会永久锁死 worker（app 侧 prompt settle 已防护）；开发 ion 后端相关功能时先读方案文档的里程碑定调与待补清单。

## Upstream backend（默认后端）

- **默认后端是上游原装 pi 后端**（`@earendil-works/pi-coding-agent`，锁精确版本 1.7.0，核心零补丁；产品功能全部来自仓库根 `extensions/`）；`PI_BACKEND` 联合只有 `"upstream" | "ion"`，非法值（包括历史值 `"pi"`）启动即抛错，只有 `PI_BACKEND=ion` 才走 ion。fork 运行时（`@dyyz1993/pi-*`）已卸载、`.yalc` 已删除；ESLint `no-restricted-imports` 与 `test/unit/utils/no-fork-dependency.test.ts` 双护栏防止 fork 依赖回归。
- CLI 路径：`PI_CLI_PATH` 优先，默认 app 根 `node_modules/@earendil-works/pi-coding-agent/dist/cli.js`（`server-config.resolvePiCliPath`，不再回退 PATH 查找）；spawn `node <cli> --mode rpc [--no-mcp] [--approve|--no-approve] -e <path>...`（**不传 `-ne`**：上游的扩展发现和内置扩展保持打开；`--no-mcp` 只给子代理；`--approve` / `--no-approve` 是 app 的项目信任决定；唯一实现在 `agent-runtime-config.ts` 的 `upstreamExtensionArgs`），`stdio` 多开第 4 根管道（子进程 fd 3）承载 app↔扩展的桥；扩展入口经 `UpstreamRpcClientOptions.extraArgs`（扩展发现唯一实现在 `agent-runtime-config.ts`：用户目录 `~/.pi/agent/extensions` + app 自带 `<app 根>/extensions`，存在才扫；下划线目录只有 `BUILTIN_INTERNAL_EXTENSION_NAMES` 里的两个放行）。缺失路径在 `UpstreamRpcClient.start` 显式报错。
- 代码：`src/shared/agent/upstream-backend/`（`upstream-rpc-client` 传输：`\n` 切帧、按 id 关联响应、`get_state` 就绪探测（上游无 `ready`）；`upstream-bridge` fd 3 桥的 app 侧；`upstream-ui` fork 私有 UI 请求（askUserQuestion / respondUI）走桥，上游原生 select/confirm/notify 走 stdout；`bridge-channels` 保留 channel 名的唯一来源；`upstream-event-map` 事件归一化：上游 `message_update` 只发增量，这里维护累积 AssistantMessage 发 fork 形状、丢弃 system 消息事件、`tool_execution_*` 补 timestamp；`upstream-commands` 纯函数形状适配：嵌套 `get_tree` → 平铺 entries+leafId、`get_entries` → get_full_messages 形状、`get_session_stats.contextUsage` → getContextUsage；`upstream-capability` 能力表：以扩展经桥 hello 通告的"已注册集合"为准，有则 available、无则不可用）。
- 边界定则（与 ion 同构）：**只做传输适配 + 声明式映射，不做业务 shim**。上游没有的 fork-only RPC（设置、面板资源、工具启停、树导航/回滚、快照 diff、队列、系统事件、Agent 发现与会话级选智能体……共 29 个）由 `extensions/_host` 经保留 channel `__host` 重新提供，返回形状与 fork 一致；上游确实做不到的保持显式 `not implemented`（清单见下方 WebSocket RPC 一节的注意事项）。历史读取走 app 直读 JSONL（`SessionMessageReader`，上游写标准 v3 会话文件，app `session.create` 的 `--session` 路径直接挂载）；client 侧 `getFullMessages`/`getMessageNavPage`/`getFullMessagesAround` 基于 `get_entries`+`get_tree` 的映射仅作备用（近似点：排除上游 system 条目、无 fork 的 segment_summary 注入）。契约依据：`test/fixtures/pi-contract/`（fork 与上游各一份 summary + diff 报告，全部在隔离 HOME 下录制；迁移批次的只读 channel 对账目标是 `fork-realnames.summary.json`，fork 20/20 回复）。
- 进会话速度（2026-11-29 实测，负载 15–35）：冷启动（新 CLI 进程 + 加载全部扩展）0.8–2.5 s，机器换页时到过 13 s；**预热池命中后 `agent.start` 0.23–0.46 s**，其中上游 `switch_session` 本身约 20 ms（`node scripts/pi-contract/e2e-app-upstream.mjs --warm-pool` 可复测）。**预热池在 App Server 启动时就给上次活跃的本地项目预起一个待命进程**（`preforkWarmPoolAtBoot()`，`src/shared/handlers/agent.ts`；从 `restoreOpenTabs()` 取活跃标签页，远程项目不预热），所以当天第一次打开会话也走热路径；之后每次收养再后台补一个。fork 时代靠核心补丁做到过 13–66 ms，这里不做核心补丁。
- **热路径的坑：别在 `session_start` 钩子里做重活**。上游在 `switch_session` 应答前会等所有 `session_start` 处理器，预热池命中后的 0.9 s 曾全部花在 `file-snapshot` 拍会话开始基线上（扫整个工作区 + 同步写对象）。现在基线是后台拍的（`FileSnapshotManager.startInitializeAsync()`），依赖基线的操作在 `ensureInitializedAsync()` 里等它，`file-snapshot` 扩展另在首个 `tool_call` 前等它（保证基线不会把首轮改动扫进去）；`writeObject` 对已存在的对象不再改写元数据（`accessedAt` 没有读取方，以前每个对象每次扫描都要读一次 + 写一次元数据）；`writeTreeAsync()` 分批让出事件循环。给扩展加 `session_start` 钩子前先想清楚它会不会挡住进会话。
- 接缝类型由编译器把关：`UpstreamRpcClient implements RuntimeClientAPI`，不做强转；漏实现接口方法或返回形状不符会在 `tsc` 报错。`rawSend` 是原始命令出口（返回完整响应，未知命令返回 `success:false`），`waitForIdle` / `collectEvents` / `promptAndWait` 是测试辅助。CLI 固定用 PATH 上的 `node` 启动、环境原样继承（与 fork 的 RpcClient 一致；app server 本身可能跑在 bun 上）。
- 测试：单元 `test/unit/utils/upstream-backend.test.ts`（真实帧夹具在 `test/fixtures/pi-contract/raw/`）+ 配置选择 `test/unit/utils/upstream-backend-config.test.ts` + 集成 `test/integration/agent/upstream-backend-live.test.ts`、`test/integration/agent/upstream-bridge-live.test.ts`（真实 CLI + mock 模型，上游包不可达自动 skip）；每个扩展的单测在 `test/unit/extensions/<name>/`，真实 CLI 集成测试在 `test/integration/extensions/**`（隔离目录、假模型、按 PID 清理）。
- 扩展列表（`agent.getExtensions`）：扩展侧按"工具/命令在哪个文件注册"分组（`extensions/_host/extension-inventory.ts`），app 侧按 spawn 的 `-e` 清单合并（`mergeExtensionList`）。`sourceInfo.source` 说的是"资源怎么被加载的"（`-e` 拉起的是 `cli`、自动发现 `auto`、settings 里写的 `local`），上游把它原样贴到扩展注册的每个工具和命令上，不能拿它判断"这条注册是不是扩展的"；斜杠命令的判别字段是条目自己的 `source`（`extension` / `prompt` / `skill`）。单测 `test/unit/extensions/host/extension-inventory.test.ts` 按上游的真实取值构造。
- E2E 一键复跑（零 token，全隔离，不碰正式 dev 栈与 ~/.pi）：`node scripts/pi-contract/e2e-app-upstream.mjs`（自带 app server + 假模型：session.create → agent.start → agent.send → agent.event 流式帧 → agent.getFullMessages → 插件通知 → 面板类 RPC（扩展列表必须带工具、工具/技能/Agent/设置/MCP/命令）→ 回滚预览与树导航 → 新一轮对话 → agent.stop）。加 `--warm-pool` 追加预热池验证：脚本先往隔离的 `PI_APP_CONFIG_DIR` 写一个"上次打开的标签页"，于是 server 启动就预起待命进程——**第一个会话就必须收养它**，之后"补位 → 第二个会话收养 → 再补位"逐条断言。断言的是日志里的收养记录（`Warm process adopted for session`）和待命就绪条数，带反向对照（从未启动过的会话 id 没有收养记录）；**耗时只打印不断言**（这台机器同时是 CI 机，负载高时数字没有可比性）。不能用"日志里没有新的 CLI ready"来判——收养之后池子会按设计立刻在后台补一个待命进程。`--warm-pool` 变体（缺省变体的超集）已包进全量测试：`test/integration/agent/upstream-app-e2e.test.ts` 起这个脚本、退出码非 0 即红——脚本只靠手工跑的时候，`bun run test` 全绿并不覆盖它（2026-11-28 扩展列表的工具被滤空，全量照样绿，只有这个脚本红）。

### file-store 体积控制（保留策略）

用户要求（2026-11-28）：file-store "体积可控、能压缩、只留最近版本，几乎都应该能设置大小并自动清理"。背景：fork 的 gc 把所有树都当受保护对象，100 MB 上限从未生效，真实机器上长到 2.4 GB / 27 万个文件 / 4.2 万个项目目录（99.9% 是测试留下的、30 天以上没动过的）。

- 实现在 `extensions/_compat/file-store/retention.ts`；`InternalGit.gc / pruneOldObjects / enforceLimit` 自 2026-11-28 起是**真正的标记-清除**（只有活跃集合能到达的对象受保护），所以**活跃集合必须从全部会话文件里按策略算**，不能拿"当前会话的树"或"某个会话目录里出现过的哈希"去调 gc——同一个项目 store 被多个 worktree 的会话桶共用。
- 活着的树：每个会话最近 `keepLastPerSession` 个快照（最新那个永远留）+ `retentionDays` 之内的 + 这一轮还有文件没审完的 + 审批 / 撤销回滚点直接引用的 + `minKeepDays` 之内刚写入的；连 cwd 都没有的会话的快照一律保护。其余的树连同只有它们引用的 blob 一起清；项目 store 仍超 `maxBytesPerProject` 时，从最旧的活快照里挑"删了确实省空间"的淘汰。
- 目录层面（优先级高于上一条）：空壳 store 直接删；会话的 cwd 做 realpath 失败（项目目录已不在）的 store，`retentionDays` 天没动就整个删（`project-gone`，暂时没挂载的卷也走这条）；`orphanStoreDays` 天没写过 object 的项目 store 整个删——**即使它的项目目录还在、会话还引用着快照**（那些会话的旧快照随之消失；报告里的 `removedStoresWithSessions` 单独数这一种）；全部 store 加起来超 `maxBytesTotal` 时从最久没动的删起。当前会话的项目在目录层面受保护。想"老项目的回滚永远在"就把 `orphanStoreDays` 设 0。
- 压缩：不小于 `compressMinBytes` 的新对象 gzip 落盘（文件名多个 `.gz`），读取时明文 / `.gz` 都认，哈希算法和树格式不变。**fork 时代的运行时只认不带后缀的明文对象**：同一台机器上还跑着 fork 版 server 时，它看不到 `.gz` 对象（读不到，不会读出乱码）；`compressExistingObjects` 把存量明文压一遍之后，旧运行时就读不到那些对象了。
- 配置在全局 `settings.json` 的 `fileStore` 键（可以只写一部分；大小可以写数字或 `"100MB"` / `"1.5GB"`）。缺省：`retentionDays` 30、`keepLastPerSession` 20、`maxBytesPerProject` 100MB、`maxBytesTotal` 500MB、`orphanStoreDays` 90、`minKeepDays` 2、`compress` true、`compressMinBytes` 1024、`autoMaintenanceHours` 24。
- 何时跑：`extensions/file-snapshot` 在 `session_start` 之后 `setTimeout(0)` 在后台跑一次（`autoMaintenanceHours` 内只跑一次，不阻塞启动；fork 原先在 `session_shutdown` 里做的 gc 已去掉）。手动 / 离线：`node scripts/file-store-maintain.mjs`（默认 dry-run；`--write` 执行；`--archive <tar.gz>` 先把要删的归档；策略都可以用命令行覆盖）。通道 `snapshot.gc / snapshot.prune / snapshot.enforceLimit` 也走同一套策略（`prune` 的 `maxAgeMs` → `retentionDays`，`enforceLimit` 的 `maxBytes` → `maxBytesPerProject`），回复沿用 fork 的 GCResult 形状再加 `storesRemoved / throttled / durationMs`；`snapshot.stats` 的回复保持 fork 的 4 个键（契约夹具按它对账）。
- 会话扫描只读；结果按文件（大小 + 修改时间）缓存在 `.maintenance-cache.json`，只记路径和快照哈希，不记消息内容。预演（dry-run）不写任何东西。
- 测试：`test/unit/extensions/file-store/retention.test.ts`、`internal-git.test.ts`（gc 语义）、`internal-git-compression.test.ts`、`test/unit/scripts/file-store-maintain.test.ts`。

### 发版打包（产物必须带上 extensions/ 和它的运行时依赖）

- `bun run dev:web` 和 `bun run test` 直接跑源码，看不出打包漏了什么。2026-11-28 换成上游运行时之后，`release.yml` / `Dockerfile` 一度既没把仓库根 `extensions/` 打进产物，也没装扩展 import 的 npm 包（`yaml` 等），`Dockerfile` 还在装 fork 包；服务端 bundle 把上游 CLI 整个内联进去，在 node 下启动即抛 `Dynamic require of "child_process" is not supported`。这几样现在都有护栏。
- 产物的运行时 `node_modules` 只按 **`packaging/web-deps.package.json`** 安装：由 `scripts/release/web-deps.mjs` 从 app 的 `package.json` 派生（服务端 bundle 的 external + 上游 CLI + `extensions/**` 运行时 import 的 npm 包），版本与 app 一致。改了依赖或给扩展加了新的 npm import → `node scripts/release/web-deps.mjs --write`；`test/unit/utils/web-deps-manifest.test.ts` 在清单漂移、external 列表不同步、打包步骤漏掉 `extensions/` 时会红。不要在 workflow / Dockerfile 里手写依赖清单。
- 上游 CLI 包 `@earendil-works/pi-coding-agent` 必须留在服务端 bundle 的 `--external` 里（服务端进程内用它列模型）：`scripts/build-server.sh`、`release.yml`、`web-deps.mjs` 的 `SERVER_BUNDLE_EXTERNALS` 三处一致。
- 产物形态的实跑冒烟：`node scripts/release/smoke-release-shape.mjs`（按 `release.yml` 的方式在临时目录组装 `pi-chat-web/`，用 node 起它，过一遍会话启动 / 13 个桥通道 / 扩展列表；`--skip-frontend` 跳过 vite build）。需要联网（装 web-deps），不进全量测试；`ci.yml` 的 `release-shape` job 和 `release.yml` 打包前各跑一次。Docker 镜像和 release 包本身仍只能在 CI 上构建（本机不跑 Docker）。

## Testing

- Unit/Integration/Regression/Smoke: `vitest` + `@testing-library/react` (happy-dom)
- E2E (real LLM): `vitest` + `ws` (sequentially, requires dev server + LLM API)
- E2E (browser): `@playwright/test` with `workers: 3`, `headless: true`
- Config: `vitest.config.ts` (default), `vitest.config.e2e.ts` (LLM), `vitest.config.integration.ts`, `playwright.config.ts`

### Real LLM E2E Model Preference

For real LLM E2E validation (`PI_E2E_LLM=1`), prefer `opencode-go/deepseek-v4-flash` when the test does not require a specific model. This is the fastest currently configured model for these validation runs.

### Test Directory Structure (两层分类: test/{type}/{domain}/)

```
test/
  unit/                   # 单元测试 — 隔离测试单一模块/函数/组件
    stores/               #   Zustand store 状态管理 (50 文件)
    handlers/             #   RPC Handler 请求处理 (17 文件)
    utils/                #   工具函数 / 纯逻辑 (15 文件)
    lib/                  #   项目配置 / 持久化 (project-config.test.ts)
    components/           #   React 组件渲染 / DOM 交互 (19 文件)
  integration/            # 集成测试 — 跨模块/多组件协作
    agent/                #   Agent 运行时 + 进程池
    session/              #   Session 会话管理
    chat/                 #   Chat 流式 + 渲染
    coordinator/          #   Coordinator 协调层
    compaction/           #   压缩与历史
    render-cache/         #   渲染缓存
    notification/         #   通知系统
    git/                  #   Git 集成
    memory/               #   Memory 集成
    cross/                #   跨项目/跨模块
  regression/             # 回归测试 — Bug 修复保护
    agent/                #   Agent 相关 bug
    rollback/             #   回滚相关 bug
    chat/                 #   Chat 相关 bug
    change-review/        #   ChangeReview 相关 bug
  smoke/                  # 冒烟测试 — 快速健康检查
    phase/                #   p0/p1/p2/p3/p4 阶段验证
    batch/                #   3/6/7/8/12/45/next 批次验证
  e2e-llm/                # 真实 LLM 端到端 (独立 vitest.config.e2e.ts)
    rpc/                  #   RPC 端到端流程
    verify/               #   验证类 (push/pull/mode-switch/timeout)
    hooks/                #   Hooks 引擎
    helpers.ts            #   E2E 辅助
  helpers/                # 测试辅助工具 (event-fixtures/mock-llm/harness)
    extensions/          #   真实运行时测试的共享助手：isolated-runtime-env（隔离环境）、wait-for-condition（轮询）、fork-ext-mocks
  setup.ts                # vitest 全局 setup (localStorage + jest-dom)

e2e/                      # Playwright 浏览器 E2E (17 文件, 独立运行)
```

扩展与运行时的测试（两层分类之外的固定位置）：

```
test/unit/extensions/<扩展名>/        # 每个扩展的单测（fork 测试的逐用例迁移 + 新写），用 extensions/_compat/testing 工具包
test/integration/extensions/<扩展名>/ # 真实上游 CLI 集成测试：隔离目录 + 假模型 + fd3 桥 + 按 PID 清理
test/regression/agent/                # 护栏：pi-contract-baseline（契约夹具）、isolated-runtime-in-tests（隔离）、no-fork-dependency 在 test/unit/utils
```

### 真实运行时测试的隔离（硬规则）

任何起真实 CLI（`new UpstreamRpcClient(...)`、`spawn … --mode rpc`）或真实 app server（`spawn bun src/server.ts`）的测试、脚本，**`HOME` 和 `PI_CODING_AGENT_DIR` 必须指到一次性目录**（app server 再加 `PI_APP_CONFIG_DIR`）。原因：hooks / 规则 / LSP / 记忆类扩展会读 HOME 下的用户配置，hooks 扩展还会执行用户真实的 `~/.claude` hooks；node 在 HOME 未设置时回退到系统用户目录，所以"只给 PI_CODING_AGENT_DIR"不等于隔离。一条没隔离的 app server 测试曾在用户的真实 `~/.pi/agent/sessions` 里留空会话、重写真实的 `~/.pi/chat/config.json`。

- 环境用 `test/helpers/extensions/isolated-runtime-env.ts` 构造（`isolatedCliEnv` / `isolatedServerEnvOverrides`），不要手拼 env；轮询用 `wait-for-condition.ts`（它真的会 await async 谓词）。起完整 app server 的集成 / e2e-llm 测试用 `test/helpers/integration-server.ts`：资源目录（`extensions` / `skills` / `agents` / `prompts`）软链真实 agent 目录，配置文件拷贝进来，会话 / file-store / projects 等运行状态落在一次性目录；指定的端口被占用时报错而不杀进程，省略 `port` 自动挑空闲端口。**不要把真实的 `~/.pi/agent` 整个软链进隔离 HOME**——那样 HOME 隔离了、agent 目录没有（`ready.test.ts` 曾以此每次全量往 agent 目录写三千多个文件）。
- `test/regression/agent/isolated-runtime-in-tests.test.ts` 静态扫描 `test/` 和 `scripts/`：文件里出现起真实运行时的特征却没有隔离证据就红；文件里既拼 `join(homedir(), ".pi", …)` 又有写操作、却没有隔离痕迹（`vi.stubEnv` / `installIsolation` / 设置 `PI_CODING_AGENT_DIR` 等）也红——2026-11-28 一口气翻出三个：`project-config.test.ts` 用测试数据覆盖真实的 `~/.pi/chat/config.json`，`process-manager-send-recovery` / `delegate-operations` 把会话存根写进真实的 `~/.pi/agent/sessions`。
- 行为哨兵 `test/helpers/ambient-state-sentinel.ts`（`vitest.config.ts` / `vitest.config.integration.ts` 的 `globalSetup`）：跑之前把 `PI_CODING_AGENT_DIR` / `PI_APP_CONFIG_DIR` 指到一次性目录（`src/server-config.ts` 在 import 时把仓库 `.env` 读进 `process.env`，同一个 worker 里后面的测试都会继承），跑完这个目录必须还是空的，否则打印泄漏的文件并以非零退出码结束。静态扫描看不见"环境继承 + helper 起进程"这条路，哨兵补的就是它。
- 进程清理只核对测试自己记下的 PID（spawn 返回值、channel 事件里的 pid）；禁止 `ps | grep … | kill` 或按进程名 kill——这台机器上同时有别的任务在跑。
- 默认不在本机做 UI 自动化 / 抓屏：需要真实浏览器的测试必须显式 opt-in（例如 `PI_RUN_XBROWSER_TESTS=1`），默认显示为 skipped。
- 契约捕获（`scripts/pi-contract/capture-rpc.mjs`、`probe-session-compat.mjs`、`e2e-app-upstream.mjs`）默认强制隔离 HOME；夹具里不得出现本机路径、用户的 hooks 命令 / 规则名 / 技能名（`pi-contract-baseline.test.ts` 会检查）。

### 测试类型识别规则

| 路径前缀                | 测试类型    | 工具               | 速度 | 何时使用              |
| ----------------------- | ----------- | ------------------ | ---- | --------------------- |
| `test/unit/stores/`     | store 状态  | vitest (happy-dom) | 快   | 改动 Zustand store 时 |
| `test/unit/handlers/`   | RPC handler | vitest             | 快   | 改动 RPC handler 时   |
| `test/unit/utils/`      | 纯函数      | vitest             | 极快 | 改动工具函数时        |
| `test/unit/components/` | React 组件  | vitest + RTL       | 中   | 改动 UI 组件时        |
| `test/integration/**`   | 跨模块集成  | vitest             | 慢   | 改动跨模块流程时      |
| `test/regression/**`    | Bug 回归    | vitest             | 中   | 修复已知 bug 时       |
| `test/smoke/**`         | 健康检查    | vitest             | 极快 | CI 冒烟 / 提交前      |
| `test/e2e-llm/**`       | 真实 LLM    | vitest + ws        | 极慢 | 验证真实 LLM 行为     |
| `e2e/*.spec.ts`         | 浏览器      | playwright         | 慢   | 验证 UI 流程          |

### 运行测试

```bash
# 默认 — 跑 vitest.config.ts 范围内的所有测试
bun run test

# 按类型（都走 run-tests.sh）
bun run test:unit           # test/unit/** 目录全量
bun run test:integration    # test-suites.json 里的精选子集（不是目录全量）；全量用 bunx vitest run test/integration
bun run test:regression     # 同上，精选子集；全量用 bunx vitest run test/regression
bun run test:smoke          # util + handler (最快)
bun run test:watch         # vitest watch mode
bun run test:ui            # vitest UI
bun run test:e2e-llm        # 真实 LLM (需 dev server)

# 按业务模块 (跨类型聚合)
bun run test:chat           # 聊天相关
bun run test:agent          # Agent 代理相关
bun run test:rollback       # Rollback 相关
bun run test:process-manager
bun run test:compaction
bun run test:coordinator
bun run test:bash / session / git / memory / theme / settings

# 高级
bash run-tests.sh list      # 列出所有分类
bash run-tests.sh check     # 检查文件完整性
bash run-tests.sh failed    # 只重跑上次失败

# 浏览器 E2E
bunx playwright test        # e2e/*.spec.ts
```

### 编写新测试

| 改动类型                   | 应放在                                          | 命名建议                                          |
| -------------------------- | ----------------------------------------------- | ------------------------------------------------- |
| 新 Zustand store           | `test/unit/stores/<name>.test.ts`               | `chat.test.ts` / `use-<name>-store.test.ts`       |
| 新 RPC handler             | `test/unit/handlers/<name>.test.ts`             | `bash.test.ts`                                    |
| 新工具函数                 | `test/unit/utils/<name>.test.ts`                | `clipboard.test.ts`                               |
| 新 React 组件              | `test/unit/components/<ComponentName>.test.tsx` | `MessageBubble.test.tsx`                          |
| 跨 store+component+handler | `test/integration/<domain>/<feature>.test.ts`   | `integration/chat/refresh-recovery.test.ts`       |
| Bug 修复保护               | `test/regression/<domain>/<bug-name>.test.ts`   | `regression/rollback/targetid-resolution.test.ts` |
| 快速冒烟                   | `test/smoke/<phase\|batch>/<n>.test.ts`         | `smoke/phase/p5.test.ts`                          |
| 真实 LLM 验证              | `test/e2e-llm/<category>/<feature>.test.ts`     | `e2e-llm/verify/auth-flow.test.ts`                |
| 浏览器交互                 | `e2e/<feature>.spec.ts`                         | `e2e/chat-pagination.spec.ts`                     |

## Architecture Design Docs

| 文档                                                        | 状态             | 说明                                                                                           |
| ----------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| `docs/plans/2026-06-01-process-per-session-design.md`       | Phase 1 已完成   | 每会话独立 CLI 进程，LRU 淘汰，全局进程池                                                      |
| `docs/plans/2026-06-01-session-switch-experience-design.md` | Phase 1-3 已实施 | 会话切换体验优化：热/冷切换分流、fetchInitialState 缓存、MessageList 无闪烁                    |
| `docs/plans/2026-06-01-render-cache-design.md`              | 已实施           | 渲染层按 session 缓存：processedMessages/cardMeta/flatItems/messageIds                         |
| `docs/plans/2026-06-10-plugin-toggle-design.md`             | 已实施           | Plugin 按项目 enable/disable，set_settings + reload，config.json 持久化                        |
| `docs/plans/2026-06-11-change-review-optimization.md`       | 已实施           | change-review.pending 性能优化：channel + JSONL 降级，底层 readTreeFiles O(M)，approval 持久化 |
| `docs/notification-interaction-manual.md`                   | 操作手册         | 通知、toast、retry、权限 pending 的 UI 分层与适用场景                                          |
| `docs/ui/popover-menus.md`                                  | UI 规范          | Popover、下拉菜单、右键菜单的锚定规则、组件入口和更新 checklist                                |
| `docs/ui/button-density.md`                                 | UI 规范          | Button、IconButton、CopyAction 的尺寸密度、触控目标、close button 和 toolbar action 规范       |
| `docs/testing-architecture.md`                              | 参考文档         | 测试架构总览：6 种测试方法、目录结构、散落文件收拢计划、新测试编写指南                         |

### WebSocket RPC 端到端测试方法

通过 WebSocket 直接调用 RPC API，对真实 dev server 做端到端验证。适用于验证 Agent 会话行为、回滚、消息过滤等涉及前后端+CLI 进程的完整链路。

**前提条件**：

- Dev server 已启动（`bun run dev:web`），默认端口 3100
- `node_modules` 中有 `ws` 包（项目已安装）
- AUTH_TOKEN 配置在 `.env` 中（默认 `demo-test-token`）

**核心 RPC 方法**：

> 注意：`agent.navigateTree` / `previewRollback` 在上游后端经 `extensions/_host` 的 `__host` 通道重新提供（对话回滚 + 文件回滚仍是一个动作，`skipFiles` 只回滚对话）。上游没有等价 API、仍会抛 `not implemented` 的 fork-era 命令：`deleteEntries` / `summarizeEntries`（上游 SessionManager 没有 deletion / segment_summary 条目类型）、`switchAgent`（没有系统提示词覆盖 API）、`setCwd`、`promoteQueuedFollowUp`、带 item 的 `clearQueue`、`toggleMcpServer` / `restartMcpServer`（`continue` 已于 2026-11-30 由 `extensions/run-resume` 补上，见「中断后续跑」）。裸聊天链路（create/start/send/getFullMessages/stop）全部可用。

| 方法                    | 参数                                      | 用途                                          |
| ----------------------- | ----------------------------------------- | --------------------------------------------- |
| `session.create`        | `{ projectPath }`                         | 创建新会话，返回 `{ sessionId, sessionPath }` |
| `agent.start`           | `{ sessionId, projectPath, sessionPath }` | 启动 Agent 进程（必须先调才能发消息）         |
| `agent.send`            | `{ sessionId, content }`                  | 发送用户消息                                  |
| `agent.stop`            | `{ sessionId }`                           | 停止 Agent 进程（确保 JSONL 写完）            |
| `agent.getFullMessages` | `{ sessionId, sessionPath }`              | 获取当前分支的过滤后消息                      |
| `agent.navigateTree`    | `{ sessionId, targetId, summarize }`      | 回滚到指定 entry                              |
| `agent.getTree`         | `{ sessionId }`                           | 获取会话树结构                                |

**测试脚本模板**：

```javascript
// e2e-test.mjs — 放在项目根目录，用 node e2e-test.mjs 运行
import WebSocket from "ws";
import { execSync } from "child_process";
import { readFileSync } from "fs";

const WS_URL = "ws://localhost:3100/ws?token=demo-test-token";
const CWD = `/tmp/e2e-test-${Date.now()}`;
execSync(`mkdir -p ${CWD}`);

let msgId = 0;
const pending = new Map();

function wsConnect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      // 路由 RPC response 到对应的 pending promise
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    });
    ws.on("open", () => resolve(ws));
    setTimeout(() => reject(new Error("connect timeout")), 10000);
  });
}

function rpc(ws, method, params, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const id = `test-${++msgId}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timeout`));
    }, timeout);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    ws.send(JSON.stringify({ type: "request", id, method, params }));
  });
}

// 轮询等待消息数变化（因为 agent.send 不返回完成信号）
async function waitForMessages(ws, sid, sp, minCount, timeout = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const res = await rpc(ws, "agent.getFullMessages", { sessionId: sid, sessionPath: sp });
    const msgs = res.result?.messages || [];
    if (msgs.length >= minCount) return msgs;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`timeout: expected >= ${minCount} messages`);
}

// 读取 JSONL 中的 entry IDs（用于定位回滚目标）
function getMessageEntryIds(sessionPath) {
  const lines = readFileSync(sessionPath, "utf-8").trim().split("\n");
  return lines
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e?.type === "message")
    .map((e) => ({ id: e.id, role: e.message?.role, parentId: e.parentId }));
}

// === 使用示例 ===
async function main() {
  const ws = await wsConnect();

  // 1. 创建会话 + 启动 Agent
  const sr = await rpc(ws, "session.create", { projectPath: CWD });
  const sid = sr.result.sessionId;
  const sp = sr.result.sessionPath;
  await rpc(ws, "agent.start", { sessionId: sid, projectPath: CWD, sessionPath: sp });

  // 2. 发消息 + 等待回复
  await rpc(ws, "agent.send", { sessionId: sid, content: "你好" });
  await waitForMessages(ws, sid, sp, 2); // user + assistant

  // 3. 停止 Agent（确保 JSONL 写完）
  await rpc(ws, "agent.stop", { sessionId: sid });

  // 4. 读 JSONL 找回滚目标
  const entries = getMessageEntryIds(sp);
  const firstAssistant = entries.find((e) => e.role === "assistant");

  // 5. 重启 Agent + 回滚
  await rpc(ws, "agent.start", { sessionId: sid, projectPath: CWD, sessionPath: sp });
  await rpc(ws, "agent.navigateTree", {
    sessionId: sid,
    targetId: firstAssistant.id,
    summarize: false,
  });

  // 6. 验证回滚后的消息
  const msgs = await rpc(ws, "agent.getFullMessages", { sessionId: sid, sessionPath: sp });
  console.log("Messages after rollback:", msgs.result?.messages?.length);

  // 7. 检查 JSONL 中的 leaf_pointer
  const jsonl = readFileSync(sp, "utf-8");
  const leafPointers = jsonl
    .trim()
    .split("\n")
    .filter((l) => l.includes('"type":"leaf_pointer"'));
  console.log("leaf_pointer entries:", leafPointers.length);

  ws.close();
}

main().catch(console.error);
```

**注意事项**：

- `agent.send` 不阻塞等待完成，需要用 `waitForMessages` 轮询消息数变化
- 回滚前先 `agent.stop` 确保 JSONL 写完，再读 entry IDs 定位目标，再 `agent.start` 后调 `navigateTree`
- LLM 响应时间不确定，轮询 timeout 建议 60-90 秒
- 脚本放在项目根目录运行（`node e2e-test.mjs`），因为需要 `ws` 依赖
- 测试完清理临时目录：`rm -rf /tmp/e2e-test-*`

**典型验证场景**：

1. **回滚消息过滤**：发 A → 发 B → 回滚到 A → 验证只有 A 的消息
2. **回滚后继续对话**：回滚后发新消息 → 验证 LLM 上下文正确
3. **多次回滚**：A → B → 回滚到 A → C → 回滚到中间 → 验证消息树
4. **JSONL 持久化**：回滚后检查 leaf_pointer 是否写入、entry 是否正确
5. **重启恢复**：回滚 → 停止进程 → 重新 agent.start → 验证消息状态恢复

## Code Style

- No `any` type, use `unknown` with narrowing
- No block-level `/* eslint-disable */` comments — fix the root cause. Line-level `// eslint-disable-next-line` is acceptable only for type-system false positives (e.g. `prefer-nullish-coalescing` where `||` is intentional for empty-string fallback)
- Use `createLogger` from `src/shared/lib/logger.ts` instead of `console.log`
- Function components only, hooks prefixed with `use`
- Tailwind utility classes for styling, design tokens for theming

### Zustand Store 规范

- **乐观更新 + 回滚**：涉及 RPC 调用的 toggle 操作应先乐观更新 UI，异步操作失败时回滚。参考 `use-status-store.ts` 中的 `togglePluginEnabled`
- **异步操作不阻塞 UI**：store 方法用 `(async () => { ... })()` 模式，不返回 Promise，避免 UI 层需要 await
- **避免循环依赖**：`session-initial-state.ts` 不能 import `use-session-store`（会被 use-session-store import），需要时通过 `get().sessionsByProject` 获取数据
- **Store 职责单一**：每个 store 管理一个领域（status、chat、session、settings 等），跨 store 调用用 `xxxStore.getState().method()`

## Reference: the former fork repository

The app no longer depends on `pi-momo-fork`. The repository at `/Users/xuyingzhou/Project/temporary/pi-momo-fork` (tag `fork-final-0.78.14`) is kept **read-only as the semantic reference** for what the 22 migrated extensions used to do: when a migrated extension behaves unexpectedly, compare against its source there (`extensions/<name>/`, `src/core/`, `src/modes/rpc/rpc-mode.ts`) before changing the migrated code. Never edit it, never link it back in, and ignore whitespace when diffing (extension sources in this repo follow the repo prettier style).

The branch and worktree inventory that used to live here was a point-in-time snapshot from 2026-07-09 and had rotted; list branches with `git branch` / `git worktree list` instead of maintaining it by hand.
