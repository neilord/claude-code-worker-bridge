# 0010 Codex plugin for Claude and Antigravity workers

- Status: Accepted
- Date: 2026-12-17

## Decision

Ship a Codex plugin with a dependency-free Node.js stdio MCP server and a short
worker-routing skill. The server keeps a registry in memory for the lifetime of
its MCP connection. It launches worker CLIs in separate process groups and
sends queued follow-ups in order using the CLI's own session or conversation ID.

Codex 0.177.3 resolves the MCP configuration's relative `cwd` against the
installed plugin root. Set it to `.` and run `./mcp/server.ts` from there.
`PLUGIN_ROOT` substitution is available to plugin hooks. Worker execution uses
the turn's `sandboxCwd` independently of how Codex starts the MCP server.
The CLI runs outside `codex sandbox` so it can reach its provider and save its
session. Its tool permissions come from the Codex turn's sandbox mode and
permission profile. Missing, contradictory, or unsupported metadata grants
read-only access. A follow-up takes the stricter authority from the spawn and
follow-up calls. See the [user-facing mapping](../../README.md#codex-plugin).

Workspace-write workers run in the reported workspace, with protected paths
passed into the worker CLI's permission rules. The bridge grants no extra
writable roots. Claude uses the CLI's required Bash sandbox, excludes user
and project settings and MCP configurations, and blocks shell egress for
network-restricted turns. With network enabled, Claude still uses its
sandbox's domain policy. Antigravity uses the shared terminal-sandbox policy
with MCP and protected-path denies. Restricted network mode also denies
browser navigation and downloads. Its native sandbox controls system mounts
and caches. Read-only Antigravity remains unavailable under the rationale in
[ADR 0005](0005-read-only-workers.md). Codex hosting extends that decision.
Claude-hosted permission mappings are unchanged.

The MCP server rejects spawn and send calls when `WORKER_BRIDGE_DEPTH` is 1 or
higher. Codex forwards that variable to the MCP server. The server sets it in
both worker CLIs' environments and disables the Worker Bridge Claude plugins
via Claude session settings. The Claude engine supports child environment
overrides, so Claude-hosted conversational and review spawns set it as well.

## Rationale

Codex custom agents inherit the host's model provider. Codex hooks can reject
or rewrite a native `spawn_agent` request, but cannot return the external
worker's answer in place of that tool. MCP provides a tool result, progress
notifications and controls over worker lifetimes. A routing skill uses those
tools and leaves planning and orchestration to the Codex host.

## Consequences

Each blocking tool call delivers one final answer, with progress for clients
that provide a progress token. A worker can resume while its registry entry
exists. Session teardown kills worker process groups. Per-worker logs record
CLI identity, effective settings and turn status. Prompts, tool arguments,
answers, and raw provider diagnostics stay out of bridge logs.

Model selection and Antigravity sandbox argument construction are shared with
the Claude Code hooks via the sync script. The MCP server parses its own stream
events because it consumes one turn per process and has a separate reporting
contract.
