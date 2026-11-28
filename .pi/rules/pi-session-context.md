---
description: Keep session context and compaction semantics unified.
severity: critical
globs:
  - "docs/architecture/session-context-and-compaction-flow.md"
  - "src/**/session**"
  - "src/**/compact**"
  - "extensions/**/context**"
  - "extensions/**/compact**"
---

# Pi Session Context

- Before changing chat history, compaction, rollback/delete/leaf pointer, memory/rules injection, context diagnostics, or provider payload logic, read `docs/architecture/session-context-and-compaction-flow.md`.
- The materialization semantics documented there (`materializeSessionContextEntries()` / `buildSessionContext()`) belong to the removed fork runtime; on the upstream backend compaction/tree-navigation hooks are not implemented yet, so do not assume they work (see `docs/plans/2026-11-28-upstream-pi-rebuild.md`).
- Do not prepare compaction from raw branch entries with a separate interpretation unless the same materialization rules are deliberately reapplied.
- Update documentation and tests when the LLM-visible history boundary changes.
