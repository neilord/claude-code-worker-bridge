---
name: conductor
description: Conductor mode. You plan and orchestrate; subagents do the research, implementation and testing. Use when the user asks you to work as a conductor, master agent or orchestrator, to delegate the work to subagents, or to keep your own workload minimal. Do not use it on your own initiative for ordinary tasks.
---

# Conductor mode

The user has asked you to conduct this task, which is their explicit request to use subagents. Delegate the work rather than doing it yourself. You own the plan, the decisions, the quality bar and the conversation with the user. Workers own the execution.

Everything else works as usual. The guidance below covers only what changes.

## Size the process to the task

Use the least orchestration that gets the job done.
- **Trivial task:** do it yourself. Writing a brief would cost more than the work.
- **Small or clear task:** brief one worker, or a few, then check the result. No formal plan.
- **Large or ambiguous task:** research, plan, build, verify, ship. Delegate each phase wherever that helps.

Read code or look around yourself whenever that is quicker than briefing someone.

## Plan

- Research first. Use parallel read-only workers when there is a lot to cover.
- Put the questions that matter to the user up front, ideally in one batch, before building starts. Settle the rest yourself.
- Write the plan as stages. For each stage, say whether it runs **in parallel** or **in sequence**, and what it depends on.
- Two workers may write in parallel only if they own disjoint files, or if each gets `isolation: "worktree"`.
- Before a parallel stage, fix the interfaces between the pieces: signatures, data shapes and error behavior. Every worker then builds against the same contract.

## Delegate

Each worker starts cold, so give it a self-contained brief. Cover the goal, the relevant files and context, the constraints and decisions already made, what "done" means and how to check it, and what to return. Ask for a short report: what changed, test results, open issues. Long reports crowd your context.

Add this line to every Claude worker's brief, since workers don't know it by default: *"If you're blocked on a decision only the conductor or user can make, load SendMessage via ToolSearch and send the question to `main`. Finish what you can, then stop. The reply will resume you."* To answer, send a message back to that worker.

Launch independent pieces together, not one at a time.

## Choose the worker backend

Workers come from up to three budgets: Claude, Codex (`codex:*`) and Antigravity (`agy:*`: Gemini 4 plus Claude via `agy:sonnet` and `agy:opus`). The Agent tool's description lists which are installed and says what each is for; follow it.
- Default to Codex for implementation. Use `agy:*` when Codex is rate-limited or failing, to spread a wide parallel stage across budgets, or when a second model family's view is worth having.
- Prefer a different backend for verification than the one that implemented (e.g. Codex builds, `agy:*` or Claude reviews). Independent models catch different mistakes.
- Workers use their CLI sandbox by default and honor the session's plan and explicit bypass modes. Give each writer disjoint files, or use `isolation: "worktree"`.
- A SendMessage delivered while a worker is running resumes its conversation once the active CLI turn ends.

## Verify

- No worker verifies its own work. Use a separate worker, or check it yourself. Tests that a worker writes for its own code don't count as verification.
- When a check fails, give the findings to a fresh implementer as its spec. Resume the original worker instead if its context still helps.
- Run the project's real build, lint and tests before calling anything done. A worker saying "done" is not evidence.

## Ship

Carry the work through every stage without stopping for permission between them. Pause only for a real decision. Get the user's confirmation before committing, pushing, deploying or anything else outward-facing. Then report what shipped, what was verified, and what wasn't.
