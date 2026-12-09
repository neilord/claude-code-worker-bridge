# 0005 Read-only workers and fail-closed permission mapping

- Status: Accepted
- Date: 2026-12-10

## Decision

Treat `plan`, `dontAsk`, absent modes and unknown modes as read-only. Codex uses
its read-only sandbox with approval disabled. It skips user configuration and
exec rules, clears the MCP table and disables connectors, plugins, hooks, browser
tools, image generation, skill MCP installation and web search. The legacy
bypass applies only to writable modes.

Refuse Antigravity launches in read-only modes. Map Claude Code `default`,
`acceptEdits`, and `auto` to Antigravity's `accept-edits` mode with the
terminal sandbox and the `proceed-in-sandbox` policy. Deny unsandboxed
commands. Grant outbound access through Antigravity's network policy in
`auto`. Keep the original spawn mode for continuations.

## Rationale

The Codex filesystem sandbox alone cannot govern external tools. Codex also
forbids combining `--ignore-user-config` with `--worktree`, so the bridge
creates the requested read-only checkout itself.

Antigravity's headless plan flag depends on slash expansion. The mode still
permits planning artifact writes and applies the CLI's configured permissions.
Refusing to launch enforces the parent permission boundary until a restriction
can cover the side-effecting tools. See [testing](../testing.md) for the probe
results.

Antigravity's account-gated auto mode can fall back to command review, which
denies commands in a headless session. Accept-edits grants workspace edits.
The separate sandbox policy approves sandboxed commands without the broader
approval that a `command(...)` allow rule can grant.

## Consequences

Users can choose Codex for a read-only worker. Enable Antigravity in a read-only
mode only after proving a restriction against filesystem writes, shell commands,
MCP and connector calls, browser actions, and background or messaging tools.
