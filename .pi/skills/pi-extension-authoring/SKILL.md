---
name: pi-extension-authoring
description: Write a pi-agent-chat extension (plugin) for this app - factory shape, the _compat layer, channels over the fd 3 bridge, and plugin UI panels (registerUiPanel + piPanel runtime). Use when adding or reviewing extensions/<name>/, a user extension under ~/.pi/agent/extensions, or a panel that an extension wants to show in the workspace.
---

# Pi Extension Authoring

An extension is a TypeScript module with a default factory `(pi: ExtensionAPI) => void | Promise<void>`. The app loads every
`extensions/<name>/` in the repo root (underscore-prefixed dirs are internal modules, not extensions) with explicit `-e`,
and lets upstream pi discover user extensions (`~/.pi/agent/extensions/`, project `.pi/extensions/`, `pi install` packages).
The runtime is unmodified upstream `@earendil-works/pi-coding-agent` - never import fork packages or `dist/` deep paths.

## Start from the template

Copy `extensions/_template/` to `extensions/<name>/` and read its header. It shows the three parts every extension has:
factory, upstream events (`pi.on("agent_start", …)`), and a UI panel.

## The compat layer (`extensions/_compat`)

Only repo-local extensions can import it directly (`import { createCompatApi, createTypedChannel } from "../_compat/index.ts"`).
It carries fork-era APIs (typed channels, `api.callLLM`, storage helpers) and the fd 3 bridge. Rules:

- `api.on` only knows fork event names; for upstream events (`agent_start`, `agent_end`, `session_start`…) use `pi.on`.
- Register channels through `api.registerChannel(name)` / `registerPrimaryChannel` / `attachChannel` (same name = replace).
- Every `-e` entry gets its own jiti copy of `_compat`: cross-extension state must live on `globalThis` (see `bridge.ts`).
- Factories re-run on reload / session switch: "install once" handlers must key off the factory run, not process-level `once`.

User extensions outside the repo cannot import `_compat`. For panels use the global below; for anything else the app also
passes `PI_AGENT_CHAT_EXTENSIONS_DIR` (path of `extensions/`) to the local CLI, so `await import(\`${dir}/_compat/index.ts\`)` works.

## Plugin UI panels (workspace tab in a sandboxed iframe)

Declare a panel in the factory; the app lists it under the workspace「+」menu ("Plugin panels") and renders it as a tab.

```ts
// repo-local extension
import { registerUiPanel } from "../_compat/index.ts";
// user extension outside the repo (installed by _host in every CLI process, loaded before user extensions):
const { registerUiPanel } = (globalThis as any).__piAgentChat;

const panel = registerUiPanel(
  { extension: "my-ext", id: "board", title: "Board", icon: "sparkles", html: PANEL_HTML },
  {
    // These handlers are everything the panel is allowed to do. Do not expose raw shell / file access.
    stats: async () => ({ open: await countOpen() }),
    add: async (params) => { await addTodo(String(params.text)); return { ok: true }; },
  },
);
pi.on("agent_end", () => panel.emit({ kind: "changed" }));
```

- `extension` namespaces the panel; the app-side id is `plugin:<extension>:<id>` (tab id, testid `workspace-tab-plugin:<ext>:<id>`).
- `icon` is a lucide icon name from the allowlist in `src/mainview/components/workspace/panel-presentation.ts` (default: puzzle).
- `html` (≤ 512 KB) is a whole document or a fragment. The app injects `window.piPanel` before your own scripts.

Inside the panel (runs with `sandbox="allow-scripts allow-forms"`, **no** same-origin: no parent DOM, no localStorage, no token):

```js
piPanel.onReady((ctx) => { /* ctx: { panelId, extension, title, sessionId, theme: "dark"|"light" } */ });
piPanel.call("add", { text: "buy milk" }).then((result) => { /* whatever the handler returned */ })
    .catch((err) => { /* handler threw, or the method/panel does not exist, or the agent is down */ });
const off = piPanel.onEvent((data) => { /* whatever the extension passed to panel.emit(data) */ });
```

Wire path: iframe postMessage → app → `ui-panels.call` RPC → fd 3 bridge channel `__panels` → your handler; events travel back
as `ui-panels.event`. Calls time out after 5 s (max 30 s); errors always come back as a rejected promise, never a hang.

## Checklist before shipping an extension

- `bunx tsc -p tsconfig.extensions.json` and `eslint extensions/<name>` are clean; add a `_` prefix if it must not auto-load.
- Unit tests for channel handlers use the in-memory bridge (`setSharedBridgeForTests(new ExtensionBridge(endpoints))`), never real fd 3.
- For a panel: Playwright acceptance via `e2e/acceptance/stack.ts` (`prepareAgentDir` writes a user extension before the
  server starts), using `page.frameLocator('[data-testid="plugin-panel-frame"]')` to drive the iframe.
- Panel handlers are the security boundary: the iframe is sandboxed, but anything a handler does runs with the CLI's permissions.
- Update `AGENTS.md` (channel list / reserved channels) when you add a new channel or reserved name.
