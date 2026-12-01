/**
 * 验收用的"用户扩展"（第 4 期 PR-H）：按真实用户扩展的写法——放在 agent 目录的 extensions/ 下、由上游发现、
 * 不 import 仓库里的 _compat，靠 globalThis.__piAgentChat.registerUiPanel 声明一个面板。
 * e2e/acceptance/plugin-panels.spec.ts 在 server 起来之前把它拷进隔离 agent 目录。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; padding: 16px; font: 13px/1.6 -apple-system, "PingFang SC", sans-serif; background: #0f1115; color: #e6e8ee; }
  body.light { background: #fff; color: #1f2328; }
  h1 { font-size: 15px; margin: 0 0 8px; }
  .row { display: flex; gap: 8px; margin: 8px 0; }
  input { flex: 1; padding: 6px 10px; border-radius: 6px; border: 1px solid #3a4150; background: #151922; color: inherit; font: inherit; }
  body.light input { background: #f6f8fa; border-color: #d0d7de; }
  button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid #3a4150; background: #1c2230; color: #e6e8ee; cursor: pointer; }
  body.light button { background: #f6f8fa; color: #1f2328; border-color: #d0d7de; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 12px 0 0; font-size: 12px; }
  dt { color: #8b93a1; } dd { margin: 0; font-family: ui-monospace, Menlo, monospace; }
  pre { margin: 12px 0 0; padding: 10px 12px; border-radius: 8px; background: #0b0d12; color: #a9b2c0; font: 11px/1.5 ui-monospace, Menlo, monospace; white-space: pre-wrap; }
  body.light pre { background: #f6f8fa; color: #57606a; }
</style>
</head>
<body>
<h1>Demo notes</h1>
<div class="row">
  <input data-demo="input" placeholder="text to echo" />
  <button data-demo="echo">Echo</button>
  <button data-demo="fail">Fail</button>
</div>
<dl>
  <dt>status</dt><dd data-demo="status">booting</dd>
  <dt>result</dt><dd data-demo="result">–</dd>
  <dt>theme</dt><dd data-demo="theme">–</dd>
  <dt>panel</dt><dd data-demo="panel">–</dd>
  <dt>parent DOM</dt><dd data-demo="parent">–</dd>
  <dt>localStorage</dt><dd data-demo="storage">–</dd>
</dl>
<pre data-demo="log"></pre>
<script>
  function q(name) { return document.querySelector('[data-demo="' + name + '"]'); }
  function log(text) { q("log").textContent = text + "\\n" + q("log").textContent; }
  function probe() {
    try { void window.parent.document.body; q("parent").textContent = "ACCESSIBLE"; }
    catch (e) { q("parent").textContent = "blocked (" + e.name + ")"; }
    try { void window.localStorage.length; q("storage").textContent = "ACCESSIBLE"; }
    catch (e) { q("storage").textContent = "blocked (" + e.name + ")"; }
  }
  piPanel.onReady(function (ctx) {
    if (ctx.theme === "light") document.body.classList.add("light");
    q("status").textContent = "ready";
    q("theme").textContent = ctx.theme;
    q("panel").textContent = ctx.panelId + " · session " + (ctx.sessionId || "(none)");
    probe();
  });
  piPanel.onEvent(function (data) { log("event " + JSON.stringify(data)); });
  document.body.addEventListener("click", function (e) {
    var name = e.target && e.target.getAttribute && e.target.getAttribute("data-demo");
    if (name !== "echo" && name !== "fail") return;
    var call = name === "echo" ? piPanel.call("echo", { text: q("input").value }) : piPanel.call("boom");
    call.then(function (r) { q("result").textContent = JSON.stringify(r); log(name + " ok " + JSON.stringify(r)); })
        .catch(function (err) { q("result").textContent = "error: " + err.message; log(name + " rejected " + err.message); });
  });
</script>
</body>
</html>`;

type RegisterUiPanel = (
  panel: { extension: string; id: string; title: string; icon?: string; html: string },
  handlers?: Record<string, (params: Record<string, unknown>) => unknown>,
) => { emit: (data: unknown) => void };

export default function acceptanceDemoPanel(pi: ExtensionAPI) {
  const app = (globalThis as { __piAgentChat?: { registerUiPanel?: RegisterUiPanel } }).__piAgentChat;
  if (!app?.registerUiPanel) throw new Error("acceptance-demo: globalThis.__piAgentChat.registerUiPanel is missing");
  const panel = app.registerUiPanel(
    { extension: "acceptance-demo", id: "notes", title: "Demo notes", icon: "sparkles", html: HTML },
    {
      echo: (params) => ({ echoed: String(params.text ?? ""), upper: String(params.text ?? "").toUpperCase() }),
      boom: () => {
        throw new Error("demo failure");
      },
    },
  );
  pi.on("agent_end", () => panel.emit({ kind: "settled" }));
}
