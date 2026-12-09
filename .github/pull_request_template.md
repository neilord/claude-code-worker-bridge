## What changed and why

## Checks

Mark what ran. Explain anything skipped.

- [ ] `bash kit/test.sh` (mock)
- [ ] `bash scripts/sync-bridge.sh --check` and `bash scripts/check-docs.sh`
- [ ] `claude plugin validate --strict` on the root and both plugins
- [ ] Live proof (needed for spawn, permission, worktree, follow-up or model changes):
      Claude Code version, worker CLI version, result

Skipped, and why:

## Proof type

- [ ] Mock only
- [ ] Mock and live

## Release impact

- [ ] Versions bumped together and CHANGELOG updated, if user-visible
