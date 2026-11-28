# File Input Ops Guide

> 状态（2026-11-28）：本指南写作时运行时还是 fork，`FileResolver` / `AssetStore` / 图片 asset
> metadata 这些"已实现行为"是 fork 时代的事实；上游原装运行时（`@earendil-works/pi-coding-agent`
> 1.6.1，核心零补丁）没有这两层，本仓也没有对应实现，"read/`@file` 共享 FileResolver 管道"等
> 描述当前不成立。仍然适用的部分：目标分层契约（见 `docs/architecture/asset-store-and-vision-inputs.md`）、
> 大文本预算策略（AGENTS.md「Asset Store / 视觉输入规则」）、改运行时行为走 app 适配层（`src/shared/agent/**`）
> 或 `extensions/`、不改 `node_modules`。文中端口/目录（3102/5175、具体 worktree id）是历史 stack
> 示例，真实端口一律查 `./scripts/worktree-dev.sh list` 和 `~/.pi/chat/worktrees/registry/`。

Use this guide when working on `read`, CLI `@file`, image input, large text input, or future vision-provider routing in `pi-agent-chat`.

Related docs:

- `docs/architecture/asset-store-and-vision-inputs.md`
- `docs/workflows/local-paired-worktree-stack.md`
- `AGENTS.md`

## What Already Works

Current implemented behavior:

- `read` and CLI `@file` share the same `FileResolver` pipeline.
- Default resolvers currently cover text and image files.
- Large text files are budgeted before entering the model.
- Current shared budget is:

```text
2000 lines or 50KB
```

- Oversized single-line files are not injected directly into the model.
- Image reads can create local asset metadata under the project-private agent dir.
- The current local stack can run independently with:

```text
API:  3102
Vite: 5175
```

## What Is Not Finished Yet

The file-input architecture is partially implemented, not fully productized yet.

Still missing:

1. A real settings schema for `vision.mode`, `vision.providers.*`, and `assets.store`.
2. A Settings UI for editing those values.
3. A concrete OSS/S3/UCloud/R2 `AssetStore` backend.
4. Real provider runners for `mcp`, `xbrowser`, and `bash` vision paths.
5. UI states that clearly show which path handled a file:

```text
native model vision
OCR
MCP tool
xBrowser / Doubao
Bash CLI provider
metadata-only fallback
```

## Current Source Of Truth

App worktree:

```text
/Users/xuyingzhou/Project/temporary/pi-agent-chat
```

The runtime is the upstream npm dependency `@earendil-works/pi-coding-agent` (exact pin, installed with `bun install`); there is no fork checkout.

Important implementation layers:

```text
src/shared/agent/protocol/            # upstream type seam
src/shared/agent/upstream-backend/    # runtime adapter
src/mainview/components/chat/         # @file / preview entry UI
extensions/                           # app-bundled extensions (migration in progress)
```

## How To Start The Stack

From the app worktree:

```bash
./scripts/worktree-dev.sh /Users/xuyingzhou/Project/temporary/pi-agent-chat
```

Then verify:

```bash
./scripts/worktree-dev.sh list
curl http://localhost:3102/health
curl http://localhost:5175/health
```

Expected pairing:

```text
API_PORT=3102
VITE_PORT=5175
```

## Where Runtime State Lives

App UI state for this worktree:

```text
~/.pi/chat/worktrees/pi-agent-chat-8fd216f23c71/config.json
```

Agent runtime state for this worktree:

```text
~/.pi/chat/worktrees/pi-agent-chat-8fd216f23c71/agent
```

That agent dir is used as:

```text
PI_CODING_AGENT_DIR
```

## How File Input Works Today

Text files:

- go through the text resolver
- obey the shared truncation budget
- require offset/search/parser style follow-up for oversized content

Image files:

- go through the image resolver
- may produce image content plus local asset metadata
- currently rely on local fallback asset storage

Important boundary:

```text
@file is only an entry syntax
```

It should not become a place where every file type grows its own custom branch.

## How To Change The Bottom Behavior

Change the app-side adapter or extension code, then restart the app stack:

```bash
cd /Users/xuyingzhou/Project/temporary/pi-agent-chat
./scripts/worktree-dev.sh /Users/xuyingzhou/Project/temporary/pi-agent-chat
```

Do not edit:

```text
node_modules/@earendil-works/pi-coding-agent/
```

## Where Future Config Should Go

Target global config:

```text
~/.pi/agent/settings.json
```

Target project config:

```text
<project>/.pi/settings.json
```

But this is target shape, not fully wired behavior yet.

For the planned vision router, the settings should eventually cover:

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
    xbrowser:
      enabled: false
    bash:
      enabled: false
assets:
  store: local
  remoteUpload: auto
```

## Recommended Next Steps

If the goal is "usable now":

1. Keep using the local `FileResolver` + local `AssetStore` flow.
2. Add one provider path first, preferably `bash` or `xbrowser`, behind a simple config key.
3. Add explicit UI status showing which provider handled the file.

If the goal is "complete product flow":

1. Add `vision` and `assets` config to settings manager.
2. Add Settings UI for those values.
3. Implement one real remote asset backend.
4. Implement provider execution contract and UI result states.
