# Codex workers for Claude Code

Run OpenAI models through the Codex CLI as native Claude Code agents.
Install Codex and confirm you are signed in with `codex login status`.

```sh
claude plugin marketplace add neilord/claude-code-worker-bridge
claude plugin install codex@worker-bridge --scope user
```

Restart Claude Code to use `codex:sol`.
Plugin options enable `codex:luna` and `codex:astra`.
See the repository README for worker settings, permissions, and worktrees.
[Repository README](https://github.com/neilord/claude-code-worker-bridge)

[Migrating from 0.6.0](https://github.com/neilord/claude-code-worker-bridge#migrating-from-060)
