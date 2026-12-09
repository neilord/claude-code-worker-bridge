# Contributing

Thanks for helping. Start with [AGENTS.md](AGENTS.md): it has the commands and the rules
that apply to people and coding agents alike.

## Setup

- Claude Code 2.1.336 or newer (the CI-pinned version).
- The Codex CLI and the Antigravity CLI are optional. The tests mock them; only live
  checks need them.
- Clone, then run `bash kit/test.sh`.

## Changing the bridge

1. Edit `src/bridge.ts`, never `plugins/*/hooks/bridge.ts`.
2. Run `bash scripts/sync-bridge.sh`.
3. Add or update a test in `plugins/codex/tests/` or `plugins/agy/tests/`.
4. Run the checks below. For changes to spawn flags, permissions, worktrees, follow-ups or
   the model menu, also do a live check ([docs/testing.md](docs/testing.md)) and put the
   result in the PR.

```sh
bash kit/test.sh
bash scripts/sync-bridge.sh --check
bash scripts/check-docs.sh
claude plugin validate --strict . && claude plugin validate --strict plugins/codex \
  && claude plugin validate --strict plugins/agy
```

With the locally generated `.claude-plugin/types/` present, also run
`npx -y -p typescript tsc --noEmit`. Typechecking is local-only because the
pinned CLI's headless plugin test and validation commands do not emit these
declarations.

## Pull requests

Use conventional commit subjects (`feat:`, `fix:`, `docs:`, `chore:`). The PR template asks
what changed, which checks ran, which were skipped, and whether proof is mock or live.
Decisions that are hard to reverse need an ADR ([docs/decisions/](docs/decisions/)).
Coding agents are welcome; keep the `Co-Authored-By` trailer.

## Releases (maintainer only)

Bump both `plugin.json` versions and `VERSION` in `src/bridge.ts` together, sync the bridge,
add a CHANGELOG entry, and run the checks. On a clean release commit:

```sh
claude plugin tag plugins/codex --dry-run
claude plugin tag plugins/agy --dry-run
```

Then tag without `--dry-run`, and push the commit and both tags. Tagging, releases and
pushing are owner-only.
