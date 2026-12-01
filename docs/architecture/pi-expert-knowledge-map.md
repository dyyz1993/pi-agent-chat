# Pi Expert Knowledge Map

`pi-expert` is the owner role for Pi framework internals. Keep this document and the Pi expert role file in sync whenever the framework's configuration, runtime boundaries, extension bridge protocol, file/asset pipeline targets, preview/proxy behavior, hooks, agent definition format, or worktree development workflow changes.

Role files:

```text
docs/architecture/pi-expert.md       # role definition maintained in this repo (source of truth for the role text)
~/.pi/agent/agents/pi-expert.md      # installed global role file (updated from the repo copy, never edited ad hoc)
```

Runtime source of truth: the upstream npm dependencies `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, and `@earendil-works/pi-tui`, all pinned to exact version **1.7.0** in the app's `package.json` and installed with `bun install` (plus the retained `@dyyz1993/rpc-core` app dependency, which is not the agent runtime). There is no local fork, no yalc, and no `file:` link. App-side type access goes through `src/shared/agent/protocol/`, runtime adaptation lives in `src/shared/agent/upstream-backend/`, and all product functionality that used to be fork core/extensions now lives in the repo-root `extensions/` package. Guards: ESLint `no-restricted-imports` and `test/unit/utils/no-fork-dependency.test.ts` reject fork packages (`@dyyz1993/pi-*`) and deep imports into the upstream package's `dist/`.

Current app source:

```text
/Users/xuyingzhou/Project/temporary/pi-agent-chat/   # main checkout
~/.pi/worktrees/pi-agent-chat-<slug>/                # isolated dev worktrees (scripts/worktree-*.sh)
```

The former fork repository `/Users/xuyingzhou/Project/temporary/pi-momo-fork` (tag `fork-final-0.78.14`) is kept **read-only as the semantic reference** for the migrated extensions and removed core capabilities. Never edit it, never link it back in; when diffing migrated extension code against it, ignore whitespace (this repo follows the app prettier style).

## Required Coverage

`pi-expert` must know these areas:

| Area                          | Source of truth                                                                                                                                                                                                                  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime dependency + upgrade  | `package.json`, `scripts/pi-contract/`                                                                                                                                                                                           | Four `@earendil-works/pi-*` packages pinned at 1.7.0. Upgrade = bump exact versions → `bun install --registry https://registry.npmjs.org` → re-run the `scripts/pi-contract/` capture and diff RPC shapes. Keep `release.yml`'s web-deps pinned version in sync.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Extension package             | repo-root `extensions/`, `extensions/_compat/README.md`, per-extension `MIGRATION.md`                                                                                                                                            | Migrated fork product extensions + permission runtime load via `-e extensions/<name>/index.ts` (never `-ne`: upstream's built-in extensions and the user's own extensions must stay discoverable); `_compat` (compat layer), `_host` (fork-only RPC host), `_multi-compaction` are internal `_` modules, not discovered as extensions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| fd 3 bridge / channels        | `extensions/_compat/bridge.ts`, `src/shared/agent/upstream-backend/upstream-bridge.ts`, `src/shared/agent/upstream-backend/bridge-channels.ts`                                                                                   | App↔extension calls ride a 4th stdio pipe; reserved channels `__ui` / `__app` / `__host` stay out of the capability table. `registerChannel` is replace-by-name; shared channels use `extensions/coordinator/shared-channel.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Host-only RPC (`__host`)      | `extensions/_host/index.ts` (`KNOWN_HOST_METHODS`, 29 methods), `scripts/pi-contract/probe-host-rpc.mjs`                                                                                                                         | Re-provides fork-only RPC with fork response shapes. Explicitly not provided (upstream has no equivalent): `set_cwd`, `delete_entries`, `summarize_entries`, MCP toggle/restart; tier models moved to the app layer. `switch_agent` is provided since 2026-12-01 via `set_session_agent` (next rows). `continue` is provided by `run-resume` instead (next row).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Crashed CLI reaping           | `src/shared/agent/upstream-backend/cli-session.ts`, AGENTS.md「CLI 异常死亡后的孤儿清理」                                                                                                                                        | Upstream spawns every command `detached`, so orphans are unreachable by process group once the CLI is killed. While the local CLI lives, the client snapshots its process tree (Linux `/proc`, macOS `ps`) after tool starts and every 5 s during a run, recording descendants as `pid → start time`; on an abnormal exit (not the app's own `stop()`) it verifies start times and SIGKILLs by PID (group first). Remote CLIs and other platforms are skipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Interrupted-run resume        | `extensions/run-resume/`, `src/shared/agent/run-resume-types.ts`, `src/shared/agent/run-resume-reply.ts`, AGENTS.md「中断后续跑」                                                                                                | `resume` channel: `status` / `continue` / `autoResume`; RPC `agent.getResumeStatus` / `agent.continue` / `agent.autoResume`; `RuntimeClientAPI.continue()` rides the same channel. Interruption kind (`crash` / `aborted` / `error`) is derived from the session branch plus the `run_resume_started` / `run_resume_settled` bookkeeping entries — no sidecar state; a run that started, never settled and ends in an `aborted` assistant message is a **crash** (an app death makes upstream's shutdown abort the run without writing the settle entry). The Resumed pill reads a separate plain `custom/run_resume` entry (upstream never projects `custom_message` to the UI); the frontend normalizes upstream's `entry_appended` back into `custom_entry` (`src/mainview/lib/agent-event-handler.ts`). The app triggers auto-resume after the session is ready and the permission profile is restored, never from `session_start`. Policy: settings.json `runResume` (`auto`, `windowHours`, `maxAutoResume`). |
| Permission runtime            | `extensions/_compat/permissions/`, `extensions/permissions/`, `extensions/auto-approver/`                                                                                                                                        | An extension, not core: `tool_call` interception + provider chain + `__app` mode channel. Modes are in-memory, default `normal`; remember-rules go to `<PROJECT_SHARED_DIR>/settings.json` `permissions.rules`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Global Pi config              | upstream package config + `extensions/_compat/storage.ts`                                                                                                                                                                        | `PI_CODING_AGENT_DIR ?? ~/.pi/agent`; owns `settings.json`, `models.json`, `auth.json`, sessions, extensions, agents, skills. `encodeProjectPath` / `get*DataDir` come from the compat layer, byte-compatible with fork.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| App config                    | `src/server-config.ts`, `src/shared/lib/project-config.ts`                                                                                                                                                                       | `.env` drives app server, proxy, sandbox; `~/.pi/chat/config.json` is app-level UI state only. `PI_CLI_PATH` is an optional override; default resolves to the app's bundled upstream CLI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Project shared config         | `<project>/.pi/settings.json`, `<project>/.pi/agents/`, `<project>/.pi/rules/`, `<project>/.pi/skills/`                                                                                                                          | Repository-state config; write only after project trust.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Project-private user state    | `<PI_AGENT_DIR>/projects/<PROJECT_KEY>/...`                                                                                                                                                                                      | Trust, path permissions, learning/memory state, local-only project caches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Agent definitions             | `extensions/_host/agents.ts` (discovery + `KNOWN_FIELDS`), upstream root-entry `parseFrontmatter`                                                                                                                                | Fork-shaped agent discovery (builtin build/explore/plan + user/project `.pi/agents/*.md`). List fields (`tools` / `disallowedTools` / `skills`) accept a YAML list or a comma-separated line.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Session-level agent selection | `extensions/_host/agent-select.ts`, AGENTS.md「会话优先首页」                                                                                                                                                                    | `agent.switchAgent` → `__host set_session_agent` (since 2026-12-01): records the choice as an `agent_selected` custom entry, swaps the system prompt every run in upstream's `before_agent_start`, narrows active tools to the agent's `tools` (restored on switching back to `build`), restores from the last entry on `session_start`. No `agent_change` entry type; tier / thinkingLevel do not follow the agent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Default space                 | `src/shared/lib/default-space.ts`, `src/shared/handlers/session.ts`, AGENTS.md「会话优先首页」                                                                                                                                   | `session.create` without `projectPath` lands in `<config.json defaultSpaceDir>/<YYYY-MM-DD>/` (default `~/pi-space`) and creates that directory; `project.getDefaultSpaceDir` / `project.setDefaultSpaceDir` read/write the root. `parseConfig()` in `project-config.ts` is a field whitelist — new keys must be added there and to `hasUserData`, or they are written but never read back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Hooks                         | `extensions/pi-hooks/`                                                                                                                                                                                                           | Reads Claude and Pi settings: `~/.claude/settings.json`, `<project>/.claude/settings(.local).json`, `~/.pi/agent/settings.json`, `<project>/.pi/settings.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| File and asset pipeline       | `docs/architecture/asset-store-and-vision-inputs.md` (target layering)                                                                                                                                                           | The fork-era `FileResolver` / `AssetStore` layers are **not** in upstream 1.6.1 and have no implementation in this repo today; upstream `read` / CLI `@file` behavior applies. Keep the layering doc as the target contract for pluginized file handling.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| OSS / remote assets           | `AssetStore` contract (target)                                                                                                                                                                                                   | No real OSS backend exists (and no in-repo implementation yet). Add storage backends as plugins/providers, not hardcoded read branches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Vision provider routing       | `docs/architecture/asset-store-and-vision-inputs.md`, xBrowser skill, MCP config                                                                                                                                                 | No unified switch exists yet. Target router chooses native vision, OCR, MCP, xBrowser/Doubao, or bash metadata fallback. Extension `callLLM`/`callLLMSafe` accepts image content blocks via the compat layer (used by goal-vendor `browser_check.expectVisual`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Model config                  | upstream package model registry; `models.json`, `auth.json` under `<PI_AGENT_DIR>`                                                                                                                                               | Do not hardcode provider/model counts. Tier (Fast/Pro/Max) storage is app-layer: see `docs/architecture/model-tier-scope-contract.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Preview and local proxy       | `src/mainview/lib/proxy.ts`, `src/gateway/proxy-routes.ts`, `src/server-config.ts`                                                                                                                                               | Preview rewrites local/LAN `http://` URLs through `/__proxy__/...` when proxy is enabled and configured.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Bridge / remote runtime       | `docs/architecture/remote-runtime-architecture-comparison.md`                                                                                                                                                                    | Distinguish SSH temporary child/bridge from remote server/attach semantics. Both SSH runtimes are rebuilt on upstream: `remote-agent-child` (Standard SSH; `src/sandbox/upstream-remote-bootstrap.ts`, validated on a real host 2026-11-29) and `ssh-command` (`extensions/remote-ssh/`). Remote auth/models are the remote's own — the fork's model-proxy reverse proxy has no upstream equivalent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Delegate / fork / subagent    | `extensions/coordinator/`, `extensions/subagent-v2/`, `src/mainview/components/chat/tool-renderers/CoordinatorRenderer.tsx`, `SubagentRenderer.tsx`, `src/shared/handlers/coordinator.ts`, `src/shared/agent/coordinator-rpc.ts` | `session_delegate*` is persistent coordinator delegation; `subagent` is child task execution. The coordinator channel is shared via `shared-channel.ts`. Headless clients reach the same channel through WS RPCs `coordinator.delegate` / `delegate_send` / `delegate_status` / `delegate_list` (`sessionId` = the parent session; the delegate `worktree` param is not exposed; failures are thrown, never returned as results).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Headless surface (CLI / MCP)  | `cli/pi-chat.mjs`, `cli/lib/*.mjs`, `cli/mcp-server.mjs`, AGENTS.md「终端客户端」「MCP 服务端」「无头委派 RPC」                                                                                                                  | Both clients connect to the app server's WebSocket (`ws://host:PORT/ws?token=`) and use the same RPCs as the web UI — extensions, permissions, file-review and run-resume all apply. CLI: one-shot `-p` (`--json` when stdout is not a TTY) or REPL (`/` commands; `y` / `n` / option number answers permission prompts); exit codes 0 done · 1 not settled · 2 usage · 3 connect/auth · 4 settle timeout. MCP: stdio, 16 tools, `send` blocks until settled and never auto-answers prompts (`status.pendingUIRequests` carries structured `questions` + `responseExample`). Token only via env (`PI_CHAT_TOKEN`); never printed or persisted.                                                                                                                                                                                                                                                                                                                                                                      |
| UI preview surfaces           | `AGENTS.md`, `docs/ui/button-density.md`, `src/mainview/components/file-preview/`, `src/mainview/components/chat/preview/`                                                                                                       | Chat-scoped previews stay in content surface; review/editing/full workspace flows use fullscreen workspace surfaces.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Contract capture / fixtures   | `scripts/pi-contract/`, `test/fixtures/pi-contract/`, `test/fixtures/extensions/host/fork-shapes.json`                                                                                                                           | `capture-rpc.mjs` replays scenarios against a CLI in `--mode rpc`; `diff-captures.mjs` diffs summaries; guard test `test/regression/agent/pi-contract-baseline.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Runtime testing + isolation   | `AGENTS.md` Testing section, `test/helpers/extensions/isolated-runtime-env.ts`, `test/unit/extensions/<name>/`, `test/integration/extensions/`                                                                                   | Any test/script that starts a real CLI or app server must point `HOME` and `PI_CODING_AGENT_DIR` at throwaway dirs; `test/regression/agent/isolated-runtime-in-tests.test.ts` enforces it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Worktree stack workflow       | `docs/workflows/local-paired-worktree-stack.md`                                                                                                                                                                                  | App-only isolated worktree stack (ports/env/registry); the runtime is an npm dependency, no fork pairing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Worktree capability boundary  | `docs/architecture/worktree-capability-boundary.md`                                                                                                                                                                              | Separates runtime primitives, app state, project orchestration, plugin boundaries, and future `pi worktree` command scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Role Split Recommendation

Two Pi roles are useful:

- **Use/operation role**: knows how to configure and operate Pi projects, models, proxy, preview, agents, hooks, sessions, and common troubleshooting. It should not need deep adapter or packaging details.
- **Development role**: knows the upstream runtime seam (protocol/upstream-backend), app consumer, worktree stacks, tests, build outputs, protocol contracts, and source ownership. It must reference or inherit `pi-expert`'s knowledge map.

If these are split into separate Agent `.md` files later, the development role should depend on the use/operation knowledge, but the use/operation role does not need to include every implementation detail.

## Current Configuration Boundaries

### Pi Runtime

`PI_CODING_AGENT_DIR` controls the agent root. If unset, the root is:

```text
~/.pi/agent
```

Important files under it:

```text
settings.json     # global Pi settings
models.json       # model registry overrides
auth.json         # model credentials
sessions/         # JSONL sessions
extensions/       # global extensions
agents/           # global agent .md files
skills/           # global skills
projects/<key>/   # project-private user state
file-store/       # per-turn file snapshots, one object store per project; size-bounded by the retention policy
```

Session files are written by the upstream CLI in the standard v3 format. Fork-era entry types (`leaf_pointer`, `channel_data`) still exist in historical sessions; use `scripts/migrate-sessions.mjs` before mounting a pre-upstream session library on the upstream backend. `step-snapshot` entries are still written today by `extensions/file-snapshot` on every turn.

**File snapshot store (`file-store/`, `extensions/_compat/file-store/`).** The store is content-addressed (`objects/<xx>/<hash>` + `metadata/<xx>/<hash>`, keyed by `computeProjectHash(resolveProjectIdentity(cwd))`); new objects of 1 KB or more are gzipped (`<hash>.gz`) and the fork-era runtime cannot read those. It is size-bounded by the retention policy in `retention.ts`, configured through the `fileStore` key of the global `settings.json` (defaults: 30 days, keep the last 20 snapshots per session, 100 MB per project, 500 MB in total, drop project stores untouched for 90 days — even when their directory still exists and sessions still reference old snapshots; set `orphanStoreDays` to 0 to keep those — drop stores whose project directory is gone after 30 idle days, never touch objects written in the last 2 days). `extensions/file-snapshot` runs the maintenance in the background after session start (at most once per `autoMaintenanceHours`); `node scripts/file-store-maintain.mjs` is the manual / offline entry (dry-run by default, `--write`, `--archive`). Since 2026-11-28 `InternalGit.gc()` is a real mark-and-sweep: the live set must come from `retention.ts` (it scans every session file), never from the current session's trees.

### App Server

`pi-agent-chat` reads `.env` through `src/server-config.ts`.

Common environment variables:

```text
PORT=3100
PI_CLI_PATH=...
PROXY_API_URL=...
PROXY_PUBLIC_DOMAIN=...
REMOTE_* for remote runtimes (remote-agent-child / ssh-command)
# SANDBOX_* was removed on 2026-11-29 together with the fork-era sandbox subsystem
```

`~/.pi/chat/config.json` is app-level state only: recent projects, open tabs, pinned sessions, favorites, disabled skills/plugins. Do not store project trust, path permission caches, or asset metadata there.

## Asset / OSS Policy

> Status: the `FileResolver` / `AssetStore` layering below was designed against the fork runtime
> (`@dyyz1993/pi-coding-agent`). Upstream 1.6.1 has neither layer and this repo has no in-repo
> implementation today, so treat this section as the **target contract** for pluginized file
> handling, not as current behavior. Upstream `read` / CLI `@file` behavior applies until the
> layering is re-landed behind the extension bridge.

Current implementation:

- The fork-era `ImageAssetStore` / `LocalImageAssetStore` / `FileResolver` files
  (`packages/coding-agent/src/core/assets.ts`, `file-resolvers.ts`, `tools/read.ts`,
  `cli/file-processor.ts`) no longer exist in this repository — they lived in the fork and are
  only reachable as read-only reference under the fork repo tag `fork-final-0.78.14`.
- Local image assets are stored under project-private state:

```text
<PI_AGENT_DIR>/projects/<PROJECT_KEY>/assets/images/
```

- `read` and CLI `@file` route file handling through `FileResolver`.
- Built-in default resolvers are text and image resolvers.
- Text files are capped before entering the model: 2000 lines or 50KB, whichever is hit first. Oversized single-line files are not injected.

OSS/UCloud/S3/R2 is not implemented yet. When adding it:

1. Add a concrete `AssetStore` backend or plugin.
2. Keep credentials in env/secret storage or `auth.json`-style private config, not in repository files.
3. Put user/project asset metadata under `<PROJECT_USER_STATE_DIR>/assets/...`.
4. Prefer signed URLs; keep local fallback so replay survives URL expiry.
5. Provider adapters remain the last mile: choose remote URL, inline base64, or fallback text based on provider/model capability.

## Vision / xBrowser / MCP Routing

Current state:

- Native model vision works only when the active model and provider adapter support image input.
- There is not yet one authoritative `vision.mode` setting in the implementation.
- xBrowser/Doubao, MCP vision, OCR, and bash-based media inspection should be modeled as providers or skills, not branches inside `read` or CLI `@file`.
- **callLLM image blocks (available again via the compat layer)**: extension `callLLM`/`callLLMSafe` messages accept content blocks (`{type:"image",data,mimeType}`) through `_compat`'s `CallLLMContentBlock`, forwarded as native image input. Current consumer: goal-vendor `browser_check.expectVisual` (see `extensions/goal-vendor/MIGRATION.md`). `callLLM` with tools is still explicitly unsupported (compat layer throws); use subagent process mode or tool-free calls. A unified `vision.mode` router still does not exist.

Target routing order:

1. `native`: send image content directly through the model provider adapter.
2. `ocr`: run a fast OCR/text extraction pass for screenshots or scanned documents.
3. `mcp`: call a configured MCP vision tool for structured image/video understanding.
4. `xbrowser`: call an authenticated browser skill/provider such as Doubao via CDP. Use `9221` for logged-in user browser state; use `9222`, headless, or auto sessions for public pages.
5. `bash`: call explicitly configured CLI tools for metadata, OCR, conversion, thumbnails, frame extraction, or external vision services. Generic tools only provide metadata; semantic vision requires a CLI that is itself a vision service.

Bash provider rules:

- Configure commands as argv templates, not shell strings.
- Allowlist commands from global/project settings or trusted plugins.
- Use `AssetRef.localPath`, a managed temp copy, or an explicitly supported remote URL as input.
- Cap timeout and output size.
- Prefer JSON for semantic vision output and plain text for OCR/metadata.
- Keep credentials in env/private auth storage, not command arguments.

Target config belongs in Pi settings, not app UI state:

```yaml
vision:
  mode: auto
  providers:
    native:
      enabled: true
    ocr:
      enabled: true
    mcp:
      enabled: false
      server: vision
    xbrowser:
      enabled: false
      command: npx xbrowser
      cdp: http://localhost:9221
    bash:
      enabled: false
      timeoutMs: 30000
      maxOutputBytes: 20000
assets:
  store: local
  remoteUpload: auto
```

Secrets for OSS, browser services, and external vision APIs must stay in env/private auth storage. If the implementation adds this router, update `pi-expert`, this document, and `AGENTS.md` together.

## Agent Definition Format

Agent files are Markdown with YAML frontmatter plus body system prompt.

Locations:

```text
~/.pi/agent/agents/<name>.md
<project>/.pi/agents/<name>.md
```

Current known frontmatter fields are the fork `KNOWN_FIELDS` set carried in `extensions/_host/agents.ts`, parsed with the upstream root-entry `parseFrontmatter` (unknown fields log a console.warn, they do not block loading):

```yaml
name: pi-expert
description: One-line description for the picker
tools: read, write, edit, bash
disallowedTools: []
permissionMode: always-allow
permissionProfile: auto
model: anthropic/claude-sonnet-4-20250514
tier: max
thinkingLevel: high
effort: high
color: blue
maxTurns: 30
memory: project
background: false
hidden: false
mode: primary # primary | subagent | all
isolation: worktree # worktree | remote
skills:
  - some-skill
variables:
  key: value
paths:
  read:
    - "src/**"
  write:
    - "docs/**"
avatar: "🧭"
hooks:
  tool_call:
    - type: command
      command: 'echo ''{"allow": true}'''
      if: "toolName == 'bash'"
```

Do not use the deprecated OpenCode-style `permission: "*": allow` map for Pi agent files. Use `permissionMode` or `permissionProfile`. The permission runtime extension accepts the profiles `normal` / `autopilot` / `readonly` / `yolo` plus the legacy aliases (`auto`, `acceptEdits`, `dontAsk`, `always-allow`, `always-deny`).

Note: agent discovery (the `get_agents` panel feed) is re-implemented in `extensions/_host/agents.ts`. Session-level agent **selection** works since 2026-12-01 (`agent.switchAgent` → `__host set_session_agent`, `extensions/_host/agent-select.ts`): the system prompt is swapped every run in upstream's `before_agent_start`, active tools are narrowed to the agent's `tools`, and the choice is recorded as an `agent_selected` custom entry that is restored on `session_start`. Not carried over from the fork switching runtime: `agent_change` entries, tier / thinkingLevel following the agent, and maxTurns / skills / hooks enforcement at switch time.

### Current Project Orchestration Agents

`pi-agent-chat` currently defines project-scoped agents in `.pi/agents/`:

| Agent             | Role                          | Key boundary                                                                                                                         |
| ----------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `issue-manager`   | Issue intake manager          | Delegates validation, records validation session ids, files GitHub issues after evidence; no direct code/log investigation or fixes. |
| `pi-issue-leader` | Issue orchestration lead      | Splits issues, delegates to project agents, tracks Review/merge/cleanup; no direct edit/write/bash.                                  |
| `pi-worktree-dev` | Worktree development executor | Handles one issue in an isolated app worktree stack and reports branch/tests/risks back to the leader.                               |

Workflow details live in `docs/workflows/project-issue-orchestration.md`.

These agents are intentionally project-scoped because they encode this repository's worktree/port registry and PR-style cleanup workflow. Do not move them to `~/.pi/agent/agents/` unless the project-specific paths and assumptions are extracted into variables or docs that another project can safely override. Changes target the current project branch/PR-style change set by default, not upstream PRs unless explicitly requested.

Worktree capability ownership is documented in `docs/architecture/worktree-capability-boundary.md`: the current worktree dev stack is project orchestration, not a plugin feature and not a generic `pi --worktree` runtime contract. Runtime-level worktree support should stay limited to generic primitives such as worktree-aware git identity, explicit `cwd`, and isolated `agentDir` until app port and registry assumptions are extracted.

Current policy: project orchestration agents should have complete tool permission (`permissionMode: always-allow`) and rely on workflow instructions for behavior boundaries. Do not hide capabilities via narrow tool lists when the role may need issue fetching, port diagnostics, worktree setup, build/test, or cleanup coordination. In the current Agent parser, omitting `tools` means no tool restriction and therefore all registered tools; setting `tools` creates a whitelist.

Project startup policy: new stacks use `scripts/worktree-create.sh <slug> --dev --start`; existing stacks use `scripts/worktree-dev.sh <app-worktree>`; `--no-start` prepares env/registry only. The scripts derive worktree `.env` from the main repo `.env`, rewrite `PORT`, `PI_CODING_AGENT_DIR`, and `PI_APP_CONFIG_DIR`, and export Vite runtime env (legacy `PI_BACKEND=pi` and stale `PI_CLI_PATH` values are dropped with a comment). Default dependencies are linked; use install modes only when dependency metadata changes. There is no yalc step: runtime version changes go through `package.json` + `bun install` + the `scripts/pi-contract/` contract diff.

Validation policy: every issue/PR-style change set needs a validation packet before merge: automated test cases, manual acceptance cases, evidence, negative/edge cases, and residual risk. The default lifecycle is issue/local ledger -> branch/PR-style change set -> Review -> User Acceptance -> merge/close issue. Do not create a new issue after every merge by default; create follow-up issues only for known gaps, regressions, new user requests, or failed acceptance. Screenshot/browser automation may provide evidence, but user-facing acceptance remains pending unless the user accepts or explicitly waives it.

## Development Workflow

Runtime behavior changes are made in the app, not in a fork:

```bash
cd /Users/xuyingzhou/Project/temporary/pi-agent-chat
# adapter/protocol changes: src/shared/agent/**
bunx vitest run test/unit/utils/upstream-backend.test.ts --maxWorkers=2
# extension changes: extensions/<name>/ (+ per-extension unit tests)
bunx vitest run test/unit/extensions/<name> --maxWorkers=2
bun run dev:web
```

Layer decision order when something must change: app UI/store → RPC handler (`src/shared/handlers/**`) → runtime adapter (`src/shared/agent/upstream-backend/`) → extension (`extensions/<name>/`, via the `_compat` APIs) → upstream package (last resort, see below).

Never edit `node_modules/@earendil-works/pi-coding-agent/` by hand. To upgrade the runtime: bump the exact `@earendil-works/pi-*` versions in `package.json`, run `bun install --registry https://registry.npmjs.org`, then re-run `scripts/pi-contract/capture-rpc.mjs` + `diff-captures.mjs` to review RPC shape changes before adapting. Keep the `release.yml` web-deps pin in sync with the app version.

When a bug traces into upstream package behavior: fix it in the adapter or an extension if possible; if upstream genuinely lacks the capability, record it as an explicit "upstream limitation" (app-side method stays not implemented with the reason in a comment, or the extension degrades visibly) instead of patching the package. The fork repo is a read-only semantic reference — never modify it and never link it back in.

Real-runtime tests must isolate `HOME` and `PI_CODING_AGENT_DIR` (see the Testing section of `AGENTS.md` and `test/regression/agent/isolated-runtime-in-tests.test.ts`). Upstream CLI processes rename themselves to `pi`; clean them up by the PIDs recorded at spawn time (`UpstreamRpcClient.getProcessSnapshot().pid`), not by process name.

Check whether ports are already in use before starting another server.

## Maintenance Rule

When any of the following change, update this document, `docs/architecture/pi-expert.md`, and the installed `~/.pi/agent/agents/pi-expert.md` (installed from the repo copy):

- new configuration file or environment variable,
- new extension, `_compat` capability, reserved channel, or `__host` method,
- new asset/OSS provider or file-handling layer,
- new model/auth/proxy setting,
- new hook event or hook config source,
- changed agent frontmatter field (`extensions/_host/agents.ts` `KNOWN_FIELDS`),
- changed delegate/subagent/fork semantics,
- changed preview/proxy route,
- changed worktree/build/dev-stack workflow,
- changed persistence path,
- changed upstream runtime version or contract fixture.
