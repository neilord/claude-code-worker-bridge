# 0008 CLI version policy

- Status: Accepted
- Date: 2026-12-10

## Decision

Use one CLI resolver for launches, model discovery, Stop reviews, and health.
An explicit `cliPath` overrides search and must name an executable file. Cache
successful `--version` probes by path during the session. Refuse versions below
the minimum. Allow `0.0.0` source builds and unreadable versions with a log
note. Warn once per backend and version above the tested bound and persist
those warnings in the plugin store.

## Rationale

Workers and health need to agree on which installation they report and use.
The minimum protects the CLI contract the bridge depends on. A separate tested
bound lets newer releases run and makes their use visible. Probing again each
session accounts for Antigravity's in-place updates.

- **Codex 0.154.0.** This release introduced `codex exec --worktree`. The
  published binary exposes the other required exec flags and generates the
  app-server schema with thread start and resume, turn start with effort and
  output schema, steer with `expectedTurnId` and `clientUserMessageId`, the
  `userMessage.clientId` echo field, and turn interrupt. The tagged 0.153.x
  sources lack the exec worktree option. The existing live proof used 0.172.0.
  [Codex 0.154.0 release](https://github.com/openai/codex/releases/tag/rust-v0.154.0),
  [0.153.4 exec source](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/exec/src/cli.rs),
  [Live probes](../testing.md#070-live-probes)
- **Antigravity 1.5.20.** The public changelog dates stream JSON output to
  1.1.8 and input to 1.1.20. The first release with the full set of required
  flags and session sandbox settings could not be established. Use 1.5.20 as
  the fallback minimum. Existing live proofs used 1.5.27, and 1.5.28 passed
  the no-login flags and stream-format check.
  [Antigravity CLI changelog](https://antigravity.google/docs/changelog/?tab=cli),
  [Live probes](../testing.md#070-live-probes)

## Consequences

- Installations below the minimum need an upgrade before they can run a worker
  or review. The health log notes a version mismatch with the first `PATH`
  executable when using search. With `cliPath`, it notes a different `PATH`
  executable by path alone.
- The [weekly CLI contract](../testing.md#no-login-cli-contract) checks both
  vendor distributions without account access. Updating the tested bounds
  remains a maintainer decision.
