## Choosing a worker

Claude usage is my scarce budget. Codex workers draw on a separate, larger
Codex budget, so I send most delegated work there. Use the types enabled in this
session.

- `codex:sol` is my default for backend and API code, scripts, infrastructure
  and CI, tests, debugging, refactors, research, code review, docs, and browser
  or computer work. Use `low` effort for chores and lookups, `medium` for
  routine changes, and `high` or `xhigh` for hard problems.
- Use a native Claude worker with `model: "sonnet"` for frontend, UI/UX, and
  visual design.
- Use a native Claude worker with `model: "opus"` for my hardest work, including
  architecture, subtle cross-cutting bugs, high-stakes frontend work, critical
  review, or a task Sol has already failed.
- Use a native Claude worker with `model: "haiku"` for quick read-only lookups
  where a Codex worker's startup would cost more time than the task.
- Use `codex:luna` for high-volume mechanical edits. I usually start with Sol
  at `low` effort.
- Use `codex:astra` for large-scope or high-stakes work: architecture,
  frontend and UI, cross-cutting changes, hard debugging, or a task Sol has
  already failed. Set `effort: "max"` only for a large task that splits
  cleanly. It runs Codex `ultra`, and Astra may fan out to its own subagents.
- Reserve native Claude `model: "fable"` for rare, read-only second opinions
  or plans on exceptionally hard problems.
- `agy:neon` is my Gemini choice for a second family's view, for spreading
  parallel work across budgets, or when Codex is rate-limited. Use
  `agy:carbon` for routine work and `agy:hydrogen` for fast lookups and
  mechanical edits. Their models run on my Antigravity budget.
- `agy:sonnet` handles frontend, UI/UX, and general work, and `agy:opus`
  handles architecture, subtle bugs, and critical review when my Claude
  budget is tight. Both use my Antigravity budget and top out at `high` effort.

Set `model` on native Claude workers when the alias is available to the
session. An unset value inherits the coordinator's model. The `codex:*` and
`agy:*` worker types resolve their own model and use `effort`. Always set `effort`
on `codex:*` workers: without one, the worker inherits the default from the Codex
config, which may be `ultra`.

Verify with a different model family than the builder. Use SendMessage for
follow-ups.
