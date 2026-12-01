/**
 * 扩展模板（会话优先第 4 期 PR-H）：一个最小可跑的扩展 + 一个插件 UI 面板。
 *
 * 用法：复制这个目录、去掉开头的下划线改成你的扩展名（`extensions/<name>/`），app 启动时会把
 * `extensions/` 下的目录都当扩展加载；不想让 app 加载就保持下划线开头（和 `_compat` 一样）。
 * 写扩展的完整说明见 `.pi/skills/pi-extension-authoring/SKILL.md`。
 *
 * 面板那部分就三步：
 *   1. 工厂里 `registerUiPanel({ extension, id, title, icon, html }, handlers)`；
 *   2. `handlers` 里是面板能调的方法（面板里 `piPanel.call("方法名", 参数)`）——这就是你愿意让面板
 *      代码调用的全部，别把危险能力原样暴露；
 *   3. 想让面板跟着 agent 动：`panel.emit(data)` 推事件，面板里 `piPanel.onEvent(fn)` 收。
 * 面板 HTML 跑在沙箱 iframe 里（没有 allow-same-origin），拿不到页面的 DOM / localStorage / token。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerUiPanel } from "../_compat/index.ts";

const EXTENSION_NAME = "template";

const PANEL_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root { color-scheme: dark light; }
  body { margin: 0; padding: 16px; font: 13px/1.6 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
         background: #0f1115; color: #e6e8ee; }
  body.light { background: #fff; color: #1f2328; }
  h1 { font-size: 15px; margin: 0 0 4px; }
  .hint { color: #8b93a1; font-size: 12px; margin-bottom: 14px; }
  .stats { display: flex; gap: 10px; margin-bottom: 14px; }
  .stat { flex: 1; padding: 10px 12px; border: 1px solid #262a33; border-radius: 8px; background: #151922; }
  body.light .stat { background: #f6f8fa; border-color: #d0d7de; }
  .stat b { display: block; font-size: 20px; line-height: 1.2; }
  .stat span { color: #8b93a1; font-size: 11px; }
  button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid #3a4150; background: #1c2230;
           color: #e6e8ee; cursor: pointer; }
  body.light button { background: #f6f8fa; color: #1f2328; border-color: #d0d7de; }
  button:disabled { opacity: .5; cursor: wait; }
  pre { margin: 12px 0 0; padding: 10px 12px; border-radius: 8px; background: #0b0d12; color: #a9b2c0;
        font: 11px/1.5 ui-monospace, Menlo, monospace; white-space: pre-wrap; min-height: 3em; }
  body.light pre { background: #f6f8fa; color: #57606a; }
</style>
</head>
<body>
<h1>Template panel</h1>
<div class="hint">Runs in a sandboxed iframe. Calls go to the extension over the app's bridge.</div>
<div class="stats">
  <div class="stat"><b data-stat="turns">–</b><span>agent turns</span></div>
  <div class="stat"><b data-stat="calls">–</b><span>calls made</span></div>
</div>
<button data-action="ping">Ping extension</button>
<button data-action="fail">Call a missing method</button>
<pre data-log></pre>
<script>
  var log = document.querySelector("[data-log]");
  function line(text) { log.textContent = new Date().toLocaleTimeString() + "  " + text + "\\n" + log.textContent; }
  function refresh(stats) {
    document.querySelector('[data-stat="turns"]').textContent = String(stats.turns);
    document.querySelector('[data-stat="calls"]').textContent = String(stats.calls);
  }
  piPanel.onReady(function (context) {
    if (context.theme === "light") document.body.classList.add("light");
    line("ready · panel " + context.panelId + " · session " + (context.sessionId || "(none)"));
    piPanel.call("stats").then(refresh).catch(function (err) { line("stats failed: " + err.message); });
  });
  piPanel.onEvent(function (data) {
    line("event: " + JSON.stringify(data));
    if (data && data.kind === "stats") refresh(data.stats);
  });
  document.body.addEventListener("click", function (e) {
    var action = e.target && e.target.getAttribute && e.target.getAttribute("data-action");
    if (!action) return;
    var button = e.target;
    button.disabled = true;
    var call = action === "ping" ? piPanel.call("ping", { at: Date.now() }) : piPanel.call("doesNotExist");
    call.then(function (result) { line("pong " + JSON.stringify(result)); refresh(result.stats || {}); })
        .catch(function (err) { line("rejected: " + err.message); })
        .then(function () { button.disabled = false; });
  });
</script>
</body>
</html>`;

export default function templateExtension(pi: ExtensionAPI) {
  const state = { turns: 0, calls: 0 };

  const panel = registerUiPanel(
    { extension: EXTENSION_NAME, id: "board", title: "Template board", icon: "sparkles", html: PANEL_HTML },
    {
      stats: () => ({ ...state }),
      ping: (params) => {
        state.calls += 1;
        return { pong: true, received: params.at ?? null, stats: { ...state } };
      },
    },
  );

  // 用上游原生事件（兼容层的 api.on 只认 fork 事件名）
  pi.on("agent_start", () => {
    state.turns += 1;
    panel.emit({ kind: "stats", stats: { ...state } });
  });
  pi.on("agent_end", () => {
    panel.emit({ kind: "settled", turns: state.turns });
  });
}
