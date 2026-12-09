# Antigravity workers for Claude Code

Run Gemini and Claude models through the Antigravity CLI as native Claude Code
agents. Install and sign in to `agy`, then run `agy models` to check access.

```sh
claude plugin marketplace add neilord/claude-code-worker-bridge
claude plugin install agy@codex-subagents --scope user
```

Restart Claude Code to use `agy:neon`, `agy:carbon`, `agy:hydrogen`,
`agy:sonnet`, and `agy:opus`. See the
[repository README](https://github.com/neilord/claude-code-worker-bridge)
for permissions, worktrees, and migration from earlier releases.
