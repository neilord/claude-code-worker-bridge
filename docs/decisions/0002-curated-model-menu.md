# 0002 Curated model menu

- Status: Superseded by 0009
- Date: 2026-12-09

## Decision

Agent types are a small fixed menu of families. Defaults: `codex:sol`, `agy:neon`,
`agy:opus`. Opt-in through plugin `userConfig`: `codex:luna`, `codex:astra`, `agy:sonnet`,
`agy:carbon`, `agy:hydrogen`. There is no Orchestrator model and no agy modes such as
`/swarm` or `/teamwork`. Adding or removing a type is a change to this record.

Keep the role, effort range, and account budget in each worker description.
Reuse those notes in one short Agent tool guide for the enabled menu. The guide
asks for verification by a different model family and explains when workers can
process follow-ups. Users can replace the guide with their own Markdown policy.
Conductor uses the guide when available and ships independently of the workers.

## Rationale

The Agent tool offers only a type, a model hint and an effort level, so names must stay
usable in a picker and survive model releases; the bridge resolves each family to a current
model. Alternatives: pass free-text model ids (breaks on every release, bloats the menu).
Orchestrator models and modes are excluded because:

- **Nested orchestration hides work from Claude.** The worker spawns its own agents that
  Claude cannot see, steer, stop or bill to a task.
- **Quota is unpredictable.** One call can fan out into many model calls on the user's
  own account.
- **Same-family verifier.** A Gemini orchestrator checking Gemini workers is not an
  independent check; Claude reviewing a worker's single, visible result is.

## Consequences

- Fewer choices by default; users enable extras in plugin options.
- Resolution of families to models needs a live check after CLI updates.
- Guide copy reflects the effort supported through the bridge and the CLI catalog.
