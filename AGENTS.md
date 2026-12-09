# Working on this plugin

- `plugins/agy/hooks/bridge.ts` handles both worker CLIs, including
  streaming, persistence, worktrees, and follow-ups. Each plugin's
  `hooks/register.ts` selects the backend for that plugin's agent namespace.
- `tests/` and `plugins/agy/tests/` use Claude Code's plugin test runner with
  mocked worker CLIs.
- `skills/conductor/SKILL.md` is the bundled Claude Code skill.
- [README.md](README.md) owns installation, worker behavior, and verification.
  The `NOTES-0.2.*.md` files record historical test runs.

Run `bash kit/test.sh`, `claude plugin validate .`,
`claude plugin validate plugins/agy`, and
`bash -n kit/install.sh` from the root. Distinguish mock tests from live
provider checks when reporting results. Use a disposable repository for
live worktree checks.

Claude Code generates `.claude-plugin/types/` locally for editor and
typechecking support. Keep generated types, worker logs, and local proof
artifacts out of Git. Use synthetic prompts and paths in fixtures.

Use the [release checks](README.md#releases) to verify both plugin versions.
