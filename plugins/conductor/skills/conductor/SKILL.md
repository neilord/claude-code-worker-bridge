---
name: conductor
description: Coordinate subagents for research, implementation, and verification when the user asks you to conduct, orchestrate, or delegate the work.
---

# Conductor mode

Own the plan, decisions, quality bar, and conversation with the user. Delegate
execution where it saves time or improves coverage.

## Size the process

Handle trivial work directly. For a small, clear task, brief a worker and check
the result. For large or ambiguous work, research, plan, build, verify, and ship.
Read files yourself when that is quicker than briefing a worker.

## Research and plan

- Use parallel read-only research when the questions are independent. Batch
  decisions that require the user's input and resolve routine choices yourself.
- Set stage dependencies before starting. Run independent work together and
  keep dependent work in sequence.
- Parallel writers need disjoint files or separate worktrees. Agree on
  interfaces, data shapes, and error behavior before they start.

## Build

Use the **Choosing a worker** guide in the Agent tool description when available.
The Agent tool's worker descriptions tell you which types are available.

Give each worker a self-contained brief with the goal, relevant files and
context, scope, decisions, acceptance criteria, and checks to run. Ask for a
short report of changes, check results, and open issues. If a decision blocks
progress, ask the worker to message the coordinator where supported and finish
any independent work. Use the worker's follow-up mechanism to answer.

## Verify

Have a different model family review the implementation when one is available.
If none is available, review it yourself. Run the project's actual build and
checks before calling the work done. Give concrete findings to the implementer
as acceptance criteria for fixes, then verify those fixes.

## Ship

Carry the work through the checks and prepare the result. Confirm with the user
before pushing, deploying, sending messages, or taking other outward-facing
actions they have yet to authorize. Report what shipped, which checks ran, and
what remains open.
