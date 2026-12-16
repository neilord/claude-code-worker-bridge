# AGENTS.md

Claude Code plugin marketplace `worker-bridge` with `codex` (Codex CLI workers),
`agy` (Antigravity CLI workers), the standalone `conductor` skill, and the `worker-bridge`
bundle plugin that installs all three. The hooks bridge in `src/` intercepts `Agent`
spawns so the CLIs behave as native subagents.
The Codex plugin in `codex-plugin/` exposes Claude and Antigravity workers over
stdio MCP. Claude Code loads the TypeScript hooks directly and Node 24 runs the
Codex server directly.

## Commands (repo root)

| Task | Command |
| --- | --- |
| Claude Code and Codex tests (mocked worker CLIs) | `bash kit/test.sh` |
| Sync shared source into all plugins | `bash scripts/sync-bridge.sh` |
| Check the copies are in sync | `bash scripts/sync-bridge.sh --check` |
| Codex MCP tests only | `node --test codex-plugin/test/*.test.ts` |
| Docs and version checks | `bash scripts/check-docs.sh` |
| Validate manifests | `claude plugin validate --strict .`, then each folder in `plugins/` |
| Shell syntax | `for s in kit/*.sh scripts/*.sh; do bash -n "$s"; done` |
| Typecheck (local only) | `npx -y -p typescript tsc --noEmit` (needs locally generated `.claude-plugin/types/`) |
| Install a checkout locally | `bash kit/install.sh [--migrate] [worker-bridge\|codex\|agy\|conductor ...]` |

## Rules you cannot infer from the code

- **Offline is not live.** `kit/test.sh` mocks the worker CLIs. It never proves a real
  Codex or Antigravity run, a model, a sandbox or a worktree. Say which checks you ran
  and which you skipped. Changes to spawn, permissions, worktrees, follow-ups or the model
  menu need a live check ([docs/testing.md](docs/testing.md)).
- **Never hand-edit `plugins/*/hooks/bridge/`.** Edit `src/`, then run
  `bash scripts/sync-bridge.sh` ([ADR 0006](docs/decisions/0006-shared-bridge-modules.md)).
- **Versions move together.** All `plugin.json` versions equal `VERSION` in
  `src/families.ts`, and each bump has a CHANGELOG entry. `scripts/check-docs.sh` enforces it.
- **Permissions mirror the parent mode.** Never widen a worker's permissions beyond the
  mapping in the README. A change to the mapping needs an ADR
  ([ADR 0005](docs/decisions/0005-read-only-workers.md)).
- **The model menu is closed.** Defaults are `codex:sol`, `codex:astra`, `agy:neon`,
  `agy:opus`; the rest are opt-in. Effort `max` becomes Codex `ultra` where the model lists
  it; `persistent` and agy modes such as `/swarm` are never used
  ([ADR 0009](docs/decisions/0009-astra-default-and-ultra-effort.md)).
- **Owner-only actions:** tagging, releases and pushing. Do not run them.
- **Never commit** `.claude-plugin/types/` (generated), `.proof/` (local live-proof
  output) or bridge logs (`*-bridge-*.log`, which can contain task content).
- Fixtures and prompts are synthetic. No real paths, accounts or secrets.
- Code and CI outrank these files. If one disagrees with them, follow the code and fix
  the file in the same change.
- Comments explain why, not history. Open work goes in an issue, not a `TODO`.
- One home per fact: README owns usage, `docs/` owns design and testing, the CHANGELOG
  owns history. A new top-level doc needs an ADR.

## Where to look

| Need | Open |
| --- | --- |
| Install, menus, permissions, limitations | [README.md](README.md) |
| How a worker run works | [docs/architecture.md](docs/architecture.md) |
| Mock vs live proof, running a live check | [docs/testing.md](docs/testing.md) |
| Why it is built this way | [docs/decisions/](docs/decisions/) |
| Release history | [CHANGELOG.md](CHANGELOG.md) |
| Contributing, security reports | [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) |
| Bridge source | `src/` (entry `src/index.ts`, loaded through each plugin's `hooks/register.ts`) |
| Engine API types | `.claude-plugin/types/claude-code/index.d.ts` (generated, local) |
| Codex server and routing skill | `codex-plugin/mcp/`, `codex-plugin/skills/worker-bridge/SKILL.md` |
| Conductor skill | `plugins/conductor/skills/conductor/SKILL.md` |
