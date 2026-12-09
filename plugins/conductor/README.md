# Conductor for Claude Code

Conductor is a standalone skill for planning, delegating, and verifying work
with whichever subagents are available in your Claude Code session.

```sh
claude plugin marketplace add neilord/claude-code-worker-bridge
claude plugin install conductor@worker-bridge --scope user
```

Restart Claude Code and invoke `/conductor:conductor`. Install the Codex or
Antigravity plugin separately if you want those workers. See the
[repository README](https://github.com/neilord/claude-code-worker-bridge).
