# 0001 Hook interception instead of MCP or wrapper agents

- Status: Accepted
- Date: 2026-12-09

## Decision

Workers are exposed by a Claude Code hooks module that intercepts `Agent` spawns (and
`SendMessage`) and runs the Codex or Antigravity CLI itself. The worker is a real
subagent, not a tool and not a prompt-driven wrapper.

## Rationale

Native subagents get the tasks pane, background runs, `SendMessage` resume, `TaskStop`,
worktree isolation, Workflow agents and permission-mode inheritance for free. Alternatives:
an MCP server or slash command (workers are tool calls in the main thread, no tasks
pane, no resume, no stop), and a Sonnet wrapper agent that shells out (pays model tokens
to relay, may answer itself, cannot be a plugin agent with its own permission mode).
Hooks cost a dependency on engine internals; the benefit is the whole native surface.

## Consequences

- Coupled to Claude Code's hook API: pin and test a CLI version in CI and state the minimum
  supported version in the README.
- Needs live proofs for engine-facing behaviour ([docs/testing.md](../testing.md)).
- Adds no tools to the model's context.
