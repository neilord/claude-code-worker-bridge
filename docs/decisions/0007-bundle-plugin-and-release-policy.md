# 0007 Bundle plugin and release policy

- Status: Accepted
- Date: 2026-12-10

## Decision

The marketplace ships a `worker-bridge` plugin with no code of its own whose
`plugin.json` lists `codex`, `agy` and `conductor` under `dependencies`. The
documented install is that one plugin. The three plugins stay separate and can
be installed alone.

`main` only receives release commits. Every commit on `main` that changes what
users run raises `version` in all four `plugin.json` files and `VERSION` in
`src/families.ts`, adds a CHANGELOG entry, gets `<plugin>--v<version>` tags from
`claude plugin tag`, and gets a GitHub release. Development happens on branches.

## Rationale

Claude Code prefixes every agent with the name of the plugin that registers it,
so one merged plugin would rename `codex:sol` and `agy:neon` and break the
curated names ([0002](0002-curated-model-menu.md)). Dependencies give one install
command without renaming anything; Claude Code installs and enables them in the
same scope, and `claude plugin install worker-bridge --marketplace <repo>` also
adds the marketplace. A shell installer or Homebrew formula was rejected: plugins
install through Claude Code, and a second channel would drift from it.

Claude Code decides whether an install is out of date by comparing `version`.
A commit on `main` without a bump would never reach existing installs, while new
installs would get it under the old number, so two installs of "0.7.0" could run
different code. Releasing only through version bumps keeps the number honest.

## Consequences

- Installing the bundle also installs `agy` for people without the Antigravity
  CLI. Those types appear but fail at spawn until the CLI is installed.
- `scripts/check-docs.sh`, `kit/install.sh` and CI cover four plugins.
- Directory-listing fields (`icon`, `documentationUrl`, `supportUrl`) live in
  each `plugin.json`; Claude Code ignores them at load.
