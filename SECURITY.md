# Security policy

## Reporting a vulnerability

Please report privately through GitHub's "Report a vulnerability" form on this repository's
Security tab. Do not open a public issue. Expect an acknowledgement within a few days.

Only the latest released version is supported.

## What this project runs

The plugins spawn the Codex CLI and the Antigravity CLI on your machine, using your own
accounts and quota. Depending on the parent session's permission mode, those CLIs can run
with their approval prompts and sandbox turned off:

- `bypassPermissions` starts Codex with `--dangerously-bypass-approvals-and-sandbox` and
  Antigravity with `--dangerously-skip-permissions` and its terminal sandbox disabled.
- `CLAUDE_WORKER_BYPASS_PERMISSIONS=1` forces bypass in writable modes.
- See the [worker permissions table](README.md#worker-permissions) for read-only
  and workspace-write behavior.

[Bridge logs](README.md#troubleshooting) can contain task content and tool output.
Review them before sharing.

## In scope

- A worker running with more permission than the parent mode allows, especially a writing
  or bypass worker under `plan`.
- Command or argument injection through prompts, model names or paths passed to a CLI.
- Worktree or directory escape, and process cleanup that leaves workers running.
- Logs or state leaking data beyond what the README documents, and installer behaviour.

## Out of scope

Vulnerabilities in Claude Code, the Codex CLI or the Antigravity CLI themselves; report
those to their vendors.
