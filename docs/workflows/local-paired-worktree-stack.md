# Local Worktree Dev Stack

> 历史说明：本文档原名 "Local Paired Worktree Stack"，描述 app worktree + pi-momo-fork
> paired worktree + yalc 的双仓开发栈。运行时已切换为上游 npm 依赖
> `@earendil-works/pi-coding-agent`（精确版本，随 `bun install` 安装），paired fork
> worktree、`.yalc` 链接和 `PI_CLI_PATH` 派生都已删除；文件名保留，内容已更新为
> app-only worktree stack。

Use this workflow when a local development task needs an isolated app worktree next to the main checkout:

```text
pi-agent-chat worktree
  -> isolated ports / .env / app config / logs / registry entry
```

The goal is not only a separate Git checkout. A usable worktree stack also needs isolated ports, runtime env, app config, dependency strategy, build output, logs, and a registry entry that explains which parts belong together.

## When To Use

Use a worktree stack when:

- A change must run next to the main dev server without touching its ports or config.
- Debugging needs a realistic UI config but must not write into the main app config.
- Parallel issues/agents each need their own stack.

Do not treat `git worktree add` alone as sufficient. Always decide how the stack handles the dimensions below.

## Dimensions Checklist

### 1. Dependency Install Strategy

| Strategy  | Meaning                                                 | Use When                                    |
| --------- | ------------------------------------------------------- | ------------------------------------------- |
| `link`    | Symlink `node_modules` from the main checkout (default) | Fast local testing without dependency edits |
| `install` | Run `bun install` in the worktree                       | Package deps or lockfiles may change        |
| `skip`    | Leave dependencies untouched                            | Caller manages dependencies manually        |

The pi runtime (`@earendil-works/pi-*`) is a normal npm dependency. Changing runtime behavior means changing the app-side adapter (`src/shared/agent/**`) or repo-root `extensions/` — there is no fork source to edit and nothing to `yalc push`.

### 2. Env Layers

Keep these env classes distinct:

| Env Class         | Examples                                          | Owner        |
| ----------------- | ------------------------------------------------- | ------------ |
| Server env        | `AUTH_TOKEN`, `PORT`, `PI_BACKEND`, `LOG_DIR`     | Bun server   |
| Frontend dev env  | `VITE_API_TARGET`, `VITE_AUTH_TOKEN`, `VITE_PORT` | Vite/browser |
| Agent runtime env | `PI_CODING_AGENT_DIR`, model/proxy env, tool dirs | spawned CLI  |

The scripts generate `.env` from the main `.env`, override `PORT` and `PI_CODING_AGENT_DIR`, and re-apply stack-only switches (`PI_BACKEND`, `PI_WARM_POOL`) from the existing worktree `.env`. Legacy values are dropped with a comment: `PI_BACKEND=pi` (fork backend removed; default is `upstream`) and any `PI_CLI_PATH` pointing at the removed fork dist. `PI_CLI_PATH` itself is an optional override — the app resolves the bundled CLI by default.

### 3. App Config

`<PI_APP_CONFIG_DIR>/config.json` stores app UI indexes such as recent projects, tabs, favorites, and UI preferences. A worktree stack should not write those changes to the main app config by default.

The local scripts use:

```text
~/.pi/chat/worktrees/<worktree-id>/config.json
```

On first start, the script seeds this file from `~/.pi/chat/config.json`. After seeding, the worktree config is independent.

### 4. Agent Global State

The spawned CLI reads and writes agent state under `PI_CODING_AGENT_DIR` (default per-stack `~/.pi/chat/worktrees/<worktree-id>/agent`, seeded by symlinking non-secret files from `~/.pi/agent`).

| Policy     | Meaning                                                                    |
| ---------- | -------------------------------------------------------------------------- |
| `shared`   | Use the normal user agent dir; closest to real app behavior                |
| `isolated` | Use a per-stack agent dir (current script default); safest for experiments |
| `seed`     | Copy selected non-secret settings/resources once, then isolate writes      |

Add an explicit mode before testing changes that may rewrite agent settings, sessions, memory, trust, permissions, model auth, MCP, hooks, or plugin state.

### 5. Ports And Registry

Port allocation must account for running processes and reserved worktree stacks. The local scripts write stack metadata under:

```text
~/.pi/chat/worktrees/registry/<worktree-id>.env
~/.pi/chat/worktrees/<worktree-id>/manifest.json
```

Registry entries include `APP_PATH`, `APP_BRANCH`, `API_PORT`, `VITE_PORT`, `CONFIG_DIR`, `AGENT_DIR`. The `.env` registry file is optimized for shell scripts and port reuse; `manifest.json` is the structured stack view for leaders, workers, and UI panels.

Rules:

- Reuse a registered port only if it is free or owned by the same worktree's recorded pids.
- Skip ports reserved by another registry entry.
- Skip ports owned by unrelated system processes.

### 6. Commands And Binaries

Avoid relying on global CLIs when a worktree-local binary exists. Prefer `./node_modules/.bin/vite` over a global `vite`; a system `dotenv` may not be `dotenv-cli` and can interpret `-e` differently.

### 7. Logs, Pids, And Cleanup

Each stack keeps local runtime files in the app worktree:

```text
logs/dev.log
.worktree-dev.pid
.worktree-dev.children
.worktree-deps.json
```

These files are ignored by git. Stop a running stack with the command printed at startup (`xargs -n1 launchctl remove < .worktree-dev.labels` on macOS launchd stacks, otherwise `kill $(cat .worktree-dev.pid)`).

### 8. Sensitive State

Do not blindly copy secrets into stack-specific directories. Treat these as sensitive:

```text
auth.json
oauth.json
models.json
MCP config
hooks
private memory
SSH profiles and keys
```

For local web dev, passing `AUTH_TOKEN` from ignored `.env` into `VITE_AUTH_TOKEN` is acceptable because it is dev-only and not written into tracked files.

## Commands

```bash
# Create a new stack (deps linked from main repo)
./scripts/worktree-create.sh <branch> --dev

# Create + start immediately
./scripts/worktree-create.sh <branch> --dev --start

# Install dependencies in the worktree instead of linking
./scripts/worktree-create.sh <branch> --dev --install

# Start or repair an existing stack
./scripts/worktree-dev.sh <app-worktree>

# Prepare env and registry without starting
./scripts/worktree-dev.sh <app-worktree> --no-start

# List all known worktrees and registered stacks
./scripts/worktree-dev.sh list
```

## Verification

After creating or repairing a stack:

```bash
bash -n scripts/worktree-common.sh scripts/worktree-create.sh scripts/worktree-dev.sh
git diff --check
curl http://localhost:<api-port>/health
```

Then verify the browser:

- Open `http://localhost:<vite-port>/`.
- Confirm `logs/dev.log` shows the expected `PORT`, `PI_APP_CONFIG_DIR`, and (if overridden) `PI_CLI_PATH`.
- Confirm `<PI_APP_CONFIG_DIR>/config.json` is the stack config, not the main app config.

## Parallel Development Guidance

Multiple people or agents can work at the same time if every stack owns its own paths and ports. Treat the stack id as the coordination handle.

- Each concurrent stack owns its app worktree path, `PI_APP_CONFIG_DIR`, logs/pids, and registry entry.
- Use the registry instead of hard-coding ports; restart through `worktree-dev.sh` so registry and `.env` stay aligned.
- Prefer `link` for app-source-only changes; prefer `install` when `package.json`, lockfiles, or native deps may change.
- Each browser automation run should receive the stack Vite URL, not just `localhost:5173`.

### White Screen Troubleshooting

If the stack appears to be "half connected", verify the registry before trusting whatever ports happen to be open globally. Confirm the actual pairing from `./scripts/worktree-dev.sh list`, the stack registry file, the Vite process environment (`VITE_API_TARGET`), and `curl http://localhost:<vite-port>/health`.

If the page shows a blank root instead of a loading state, check browser runtime errors first. A known failure mode with symlinked `node_modules`: two dev servers sharing `node_modules/.vite` overwrite each other's prebundled React chunks, and `react-i18next` sees a different React instance (`Cannot read properties of null (reading 'useContext')`). The worktree-safe mitigation is per-port Vite cache + React dedupe:

```ts
cacheDir: `../../.vite/vite-${VITE_PORT}`,
resolve: {
  dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
}
```

After changing this, restart the stack through `scripts/worktree-dev.sh` so Vite rebuilds a per-worktree cache.

### Cleanup

Before removing a stack:

- Stop the stack process.
- Save or commit useful changes in the app worktree.
- Remove stale registry entries only after the worktrees are no longer needed.
