---
name: worker-bridge
description: Delegate cross-family work from Codex. Use Claude for frontend and UI work or architecture review, Claude or Gemini to independently verify Codex work, or Antigravity and Claude to spread load when Codex is rate-limited.
---

| Worker | Use | Budget |
| --- | --- | --- |
| `claude:opus` | Architecture, subtle bugs, critical review | Claude |
| `claude:sonnet` | Frontend, UI, general work | Claude |
| `claude:fable` | Rare read-only second opinion on exceptionally hard problems | Claude |
| `claude:haiku` | Quick lookups | Claude |
| `agy:neon` | Independent Gemini verification, hard problems | Antigravity |
| `agy:opus`, `agy:sonnet` | Claude architecture or UI work when Claude usage is tight | Antigravity |
| `agy:carbon`, `agy:hydrogen` | Routine Gemini work or fast lookups | Antigravity |

1. Plan the work and give each worker a bounded brief with expected output and checks.
2. Delegate with `spawn_worker` and always set `effort`. Use low for quick tasks and high or above for hard problems. Claude models served through Antigravity top out at high.
3. Verify implementation with a different model family. Review the worker's changes and run the relevant tests.

Each blocking call returns the worker's final answer in one result. For parallel tasks,
spawn each worker with `wait: false`, then collect their IDs with `wait_workers`.
Use `send_worker` for follow-ups in the same session. Codex `ultra` already handles
same-family fan-out.
