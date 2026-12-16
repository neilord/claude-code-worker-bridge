# 0009 Astra in the default menu and the `ultra` effort

- Status: Accepted
- Date: 2026-12-17

## Decision

This record replaces [0002](0002-curated-model-menu.md). Agent types stay a small, fixed
menu of families. The bridge resolves each family to the newest listed model.
The defaults are `codex:sol`, `codex:astra`, `agy:neon` and `agy:opus`.
These are opt-in through plugin `userConfig`: `codex:luna`, `agy:sonnet`, `agy:carbon` and
`agy:hydrogen`. Adding or removing a type is a change to this record.

The Agent tool's top effort is `max`. When the resolved Codex catalog entry lists the
`ultra` effort, the bridge sends `ultra` for `max`. `ultra` is maximum reasoning plus
automatic delegation to Codex subagents. On other models, `max` is sent unchanged. Today
that rule covers Astra and Sol. It does not cover Luna. The bridge never sends the
`persistent` effort, and the menu has no agy modes such as `/swarm` or `/teamwork`.

Each worker description keeps its role, effort range and account budget. The generated
Agent tool guide is built from those descriptions. Users can replace it with their own
Markdown.

## Rationale

GPT-6.3 Astra is on par with Claude Fable on public coding benchmarks. It scores
64 against 65 on the Artificial Analysis Intelligence Index, and Fable is narrowly
ahead in each vendor's own agent harness. It costs far less per task on the separate
Codex budget. A "rare second opinion" opt-in left that strength unused. Sol stays the
default for routine work because it is faster and cheaper.

Record 0002 excluded orchestrators for three reasons. Each still applies, so `ultra` is
reached only on purpose:

- **Hidden nested work.** Codex subagents run inside the worker's own sandbox and
  permission mode ([0005](0005-read-only-workers.md)). Claude still sees one result. It
  takes `max`, which the coordinator sets only when its guide asks for it.
- **Unpredictable quota.** A fan-out runs on the user's Codex account. `persistent`
  stays excluded because it gives a turn a self-renewing 24-hour budget.
- **Same-family verifier.** Claude, or another family, still verifies the worker's
  result.

A separate `codex:astra-ultra` type was rejected. It doubles the menu for one setting, and
the type name would not survive a model release. A plugin option that turns
`max` into `ultra` would hide the choice from Claude for each call.

## Consequences

- Health checks expect a visible Astra model. Accounts without Astra see a
  warning until they disable or remove the type.
- The mapping follows each model's `supported_reasoning_levels`. A new Codex
  family that lists `ultra` gets the mapping without a code change, and live
  checks must cover it.
- With no effort set, the bridge sends none, so the CLI's configured default applies.
  If that default is `ultra`, unset calls delegate as well. Guides should ask for an
  explicit effort on every Codex worker.
- `max` on Sol now delegates too. Guides should keep Sol at `high` or `xhigh` for
  single-agent work.
