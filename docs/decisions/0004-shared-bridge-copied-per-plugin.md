# 0004 One shared bridge, copied per plugin

- Status: Superseded by [0006](0006-shared-bridge-modules.md)
- Date: 2026-12-09

## Decision

All logic lives in `src/bridge.ts`. `scripts/sync-bridge.sh` copies it to
`plugins/codex/hooks/bridge.ts` and `plugins/agy/hooks/bridge.ts`; each plugin's
`register.ts` selects its backend. The copies are never edited by hand, and CI runs
`sync-bridge.sh --check`.

## Rationale

A plugin is installed alone from its own directory, so it cannot import files outside it.
Alternatives: two forked bridges (they drift), an import across plugin directories (breaks
standalone installs), one combined plugin (users who want one CLI get both menus). A copy
step keeps one source and two self-contained packages.

## Consequences

- Every bridge change touches three files in a commit; CI catches a forgotten sync.
- Both plugin versions and the bridge `VERSION` are bumped together.
