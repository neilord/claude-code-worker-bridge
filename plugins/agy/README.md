# Antigravity workers for Claude Code

Run Gemini and Claude models through the Antigravity CLI as native Claude Code
agents. Install and sign in to `agy`, then run `agy models` to check access.

```sh
claude plugin marketplace add neilord/claude-code-worker-bridge
claude plugin install agy@worker-bridge --scope user
```

Restart Claude Code to use `agy:neon` and `agy:opus`. Plugin options enable
`agy:carbon`, `agy:hydrogen`, and `agy:sonnet`.
See the [repository README](https://github.com/neilord/claude-code-worker-bridge)
for setup, permissions, and worktrees.

[Migrating from 0.6.0](https://github.com/neilord/claude-code-worker-bridge#migrating-from-060)
