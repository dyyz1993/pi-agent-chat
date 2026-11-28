---
name: pi-worktree-dev
description: Run pi-agent-chat isolated worktree development. Use when creating, starting, diagnosing, validating, or reporting app worktrees, ports, env, or isolated issue development.
---

# Pi Worktree Development

Use the project scripts for isolated app worktrees. Do not guess ports.

## Startup And Discovery

- List stacks with `scripts/worktree-dev.sh list`.
- Read the stack manifest under `~/.pi/chat/worktrees/<worktree-id>/manifest.json`.
- Read registry env files under `~/.pi/chat/worktrees/registry/`.
- Start or repair existing stacks with `scripts/worktree-dev.sh <app-worktree>`.
- Create new stacks with `scripts/worktree-create.sh <slug> --dev --start`.

## Runtime Boundary

- The runtime is the upstream npm dependency `@earendil-works/pi-coding-agent` (exact pin in `package.json`, installed with `bun install`); there is no fork repo, no yalc, and no paired fork worktree.
- Change runtime behavior in the app-side adapter (`src/shared/agent/**`) or repo-root `extensions/`; never edit `node_modules/` in place.
- Upgrading the runtime means bumping the exact `@earendil-works/pi-*` versions, `bun install --registry https://registry.npmjs.org`, then re-running `scripts/pi-contract/` capture + diff.
- Restart or reload already-running Agent sessions when runtime adapter code changes.

## Reporting

Always report:

- app worktree path
- API port
- Vite port
- `PI_APP_CONFIG_DIR`
- `PI_CODING_AGENT_DIR`
- validation commands and results

## Safety

- Do not merge, delete worktrees, reset branches, or stage unrelated files without explicit user approval.
- Keep each issue or slice in its own coherent change set.
