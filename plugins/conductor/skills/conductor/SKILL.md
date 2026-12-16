---
name: conductor
description: Coordinate subagents for research, implementation, and verification when the user asks you to conduct, orchestrate, or delegate the work.
---

# Conductor mode

The user has asked you to conduct this task, which is their explicit request
to use subagents. Own the plan, decisions, quality bar, and conversation with
the user. Workers own the execution.

## Size the process

Use the least orchestration that gets the job done.

- **Trivial task:** do it yourself. A brief would cost more than the work.
- **Small, clear task:** brief one worker, or a few, then check the result.
- **Large or ambiguous task:** research, plan, build, verify, ship, and
  delegate each phase where that helps.

Read files yourself when that is quicker than briefing a worker.

## Pick a worker

Each worker type draws on its own budget. Claude usage is usually the scarcest,
so most delegated work goes to Codex or Antigravity. Use only the types the
Agent tool lists in this session. If its description has a **Choosing a
worker** section, follow that section: it reflects the user's own setup and
wins over the defaults below.

| Worker | Budget | Use it for |
| --- | --- | --- |
| `codex:sol` | Codex | Default for implementation, debugging, tests, refactors, scripts, research, and code review. Effort `low` for chores, `medium` for routine changes, `high` or `xhigh` for hard problems. |
| `codex:luna` | Codex | High-volume mechanical edits and lookups. |
| `codex:astra` | Codex | Strongest Codex model: large-scope or high-stakes implementation, architecture, frontend and UI, hard debugging, plans and second opinions. Effort `max` runs `ultra`, where it splits a large, separable task across its own Codex subagents. |
| `agy:neon` | Antigravity | Top Gemini model: an independent view from another model family, review of Codex or Claude work, or when Codex is rate-limited. |
| `agy:carbon`, `agy:hydrogen` | Antigravity | Routine Gemini work, and fast lookups or mechanical edits. |
| `agy:sonnet`, `agy:opus` | Antigravity | Claude Sonnet for UI and general work, Claude Opus for architecture, subtle bugs, and critical review, when Claude usage is tight. Effort tops out at `high`. |
| Claude, `model: "sonnet"` | Claude | Frontend, UI/UX, and visual design. |
| Claude, `model: "opus"` | Claude | The hardest work: architecture, subtle cross-cutting bugs, high-stakes changes, critical review, or a task Sol already failed. |
| Claude, `model: "haiku"` | Claude | Quick read-only lookups where a Codex worker's startup costs more than the task. |
| Claude, `model: "fable"` | Claude | Rare read-only second opinion or plan on an exceptionally hard problem. Never to implement. |

Set `model` on every Claude worker: one left unset inherits your own model.
`codex:*` and `agy:*` workers resolve their own model and honor `effort`.
Some types are opt-in and may not be listed. Spread a wide parallel stage
across budgets when one is rate-limited.

## Research and plan

- Use parallel read-only research when the questions are independent.
- Put the questions that matter to the user up front, ideally in one batch,
  before building starts. Settle routine choices yourself.
- Write the plan as stages, and say for each whether it runs in parallel or in
  sequence and what it depends on.
- Parallel writers need disjoint files or `isolation: "worktree"`. Fix the
  interfaces between pieces (signatures, data shapes, error behavior) before
  they start.

## Delegate

Each worker starts cold. Give it a self-contained brief: the goal, relevant
files and context, constraints and decisions already made, what "done" means
and how to check it, and what to return. Ask for a short report of changes,
check results, and open issues; long reports crowd your context.

- Launch independent pieces in one message so they run together.
- Tell Claude workers: "If you're blocked on a decision only the conductor or
  user can make, load SendMessage via ToolSearch and send the question to
  `main`. Finish what you can, then stop. The reply will resume you."
- Codex and Antigravity workers cannot take input mid-run. A follow-up
  message is delivered when the current run ends, and resumes the same thread.
- Background workers notify you when they finish. Do not poll them, and never
  report a result before it arrives.
- For a large fan-out the user has opted into, such as a broad audit or a
  migration over many files, a Workflow script can run the stages
  deterministically. Otherwise use the Agent tool.

## Verify

- No worker verifies its own work. Review with a different model family than
  the one that built it: for example, Codex builds and `agy:neon` or Claude
  reviews. If no other family is available, review it yourself.
- Run the project's real build, lint, and tests before calling anything done.
  A worker saying "done" is not evidence.
- Give concrete findings to an implementer as the spec for the fix, then
  verify the fix. Resume the original worker when its context still helps.

## Ship

Carry the work through every stage without stopping for permission between
them. Pause only for a real decision. Confirm with the user before
committing, pushing, deploying, sending messages, or any other outward-facing
action they have not authorized. Report what shipped, which checks ran, and
what remains open.
