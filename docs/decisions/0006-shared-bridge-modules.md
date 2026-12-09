# 0006 Shared bridge modules copied per plugin

- Status: Accepted
- Date: 2026-12-10

## Decision

The shared bridge lives in `src/` and supersedes the layout in
[0004](0004-shared-bridge-copied-per-plugin.md). Run `bash scripts/sync-bridge.sh`
to copy the tree into the `hooks/bridge/` directory of each worker plugin. Edit
only `src/`. Each plugin's `hooks/register.ts` selects its backend and imports
the bundled `bridge/index` using an extensionless relative import.

## Rationale

As the bridge adds more transports, separate modules let transport-specific
code evolve independently of shared hook, process and state logic. Copying
the source tree keeps both plugins independently installable and lets Claude
Code load the TypeScript directly. A build step or shared runtime dependency
would add packaging work to each release.

## Consequences

- Sync replaces each generated tree, removing stale files. CI runs
  `bash scripts/sync-bridge.sh --check` to compare contents recursively and
  flag missing or extra files.
- Each plugin copy has its own module state. Hooks within that copy share it.
