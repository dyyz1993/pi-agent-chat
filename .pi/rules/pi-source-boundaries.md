---
description: Preserve pi-agent-chat and pi-coding-agent source boundaries.
severity: critical
---

# Pi Source Boundaries

- The agent runtime is the upstream npm dependency `@earendil-works/pi-coding-agent` (exact pin in `package.json`, installed with `bun install`). There is no local fork and no yalc.
- Never edit `node_modules/@earendil-works/pi-coding-agent/` in place, and never import fork packages (`@dyyz1993/pi-*`) or deep paths into the upstream package's `dist/`. ESLint `no-restricted-imports` and `test/unit/utils/no-fork-dependency.test.ts` enforce this.
- App code references upstream types only through `src/shared/agent/protocol/**`; runtime adaptation lives in `src/shared/agent/upstream-backend/**`. Change runtime behavior there or in repo-root `extensions/`, not in installed packages.
- To upgrade the runtime: bump the exact `@earendil-works/pi-*` versions in `package.json`, run `bun install --registry https://registry.npmjs.org`, then re-run the `scripts/pi-contract/` contract capture and diff the RPC shapes.
- Treat unrelated dirty files as user-owned. Do not revert, stage, or mix them into a change set without explicit approval.
