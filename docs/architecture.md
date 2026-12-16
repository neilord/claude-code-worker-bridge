# Architecture

This page describes the Claude Code hooks bridge. The Codex MCP server is
described in [ADR 0010](decisions/0010-codex-plugin.md).

The bridge makes the Codex CLI and the Antigravity CLI (`agy`) behave as native
Claude Code subagents. It is a hooks module, not an MCP server and not a wrapper agent
([ADR 0001](decisions/0001-hook-interception.md)).

## Components

| Path | Role |
| --- | --- |
| `src/` | Shared source tree. `index.ts` registers hooks, `step.ts` handles worker turns, `process.ts` runs child streams, and `backends/` holds CLI transports. |
| `plugins/{codex,agy}/hooks/bridge/` | Generated copies of the `src/` tree ([ADR 0006](decisions/0006-shared-bridge-modules.md)). |
| `plugins/*/hooks/register.ts` | Entry point; selects the backend (`'codex'` or `'agy'`). |
| `plugins/*/hooks/hooks.json` | Points Claude Code at `register.ts`. |
| `plugins/*/.claude-plugin/plugin.json` | Plugin manifests, versions and worker options. |
| `plugins/conductor/skills/conductor/` | Standalone backend-agnostic orchestration skill. |
| `plugins/*/tests/` | Tests run by `claude plugin test`, with mocked worker CLIs. |
| `kit/`, `scripts/` | Local install and test, bridge sync, docs checks. |

## Worker registration and guidance

`session.start` registers each enabled type. Its description supplies the same
role, effort range, and budget used in the Agent tool's **Choosing a worker**
guide. The two `tool.describe` hooks compose through their shared dispatch.
The outer hook renders one guide from the active plugins' contributions and
checks for a Markdown override before returning the description. Claude Code
caches the resulting tool description for the session.

## CLI lookup and version policy

Model discovery, worker turns, Stop reviews, and startup health use the same
resolver. It checks the plugin's explicit `cliPath` first, then the usual
installation directories, then absolute `PATH` entries. An explicit path must
pass the executable file check before the bridge uses it. The resolver runs
`--version` and shares the result by path within the session. A new session
probes again so it can observe an in-place CLI update.

The health log records the chosen path, version, lookup source, and support
bounds. A different first `PATH` version is a log note. The plugin store keeps
the warning marker for each backend and version above the tested bound.
See [ADR 0008](decisions/0008-cli-version-policy.md) for the choice of minimums.

## Lifecycle of a worker run

1. **Spawn.** The hook observes enabled workers' `Agent` inputs and forwards
   them intact. It records model, effort, permission mode, directory and
   worktree isolation. It validates worker headers before launching. A startup
   barrier stops the first worker step racing the hook.
   Workflow steps provide effort and can expose isolation through their active
   working directory. Worker registrations have an empty tool allowlist.
2. **Policy.** The parent permission mode becomes CLI flags or thread overrides
   ([ADR 0005](decisions/0005-read-only-workers.md)). The bridge denies owned
   Agent calls and spawns that fail in the bridge before reaching core. Owned
   step failures return terminal text. For other steps, Claude Code receives
   the original stream and its result or error. A review lowers Codex to
   hardened read-only exec. Antigravity reviews require a writable parent and
   always use the terminal sandbox, even with permission bypass. The brief
   forbids edits and the result reports how that ban is applied. Resumes retain
   the review permissions.
3. **Run.** The CLI runs as a child process. Its JSON event stream is mapped to
   progress. A `thinking` heartbeat every 60 seconds keeps the engine's stall watchdog
   from firing during silent commands.
4. **Persist.** The thread id and, for isolated runs, the worktree path are saved in the
   plugin store as soon as they are known, so a stopped run can be resumed.
5. **Follow-ups.** `SendMessage` resolves worker IDs and names. The inbox assigns
   identity by tool call or inbound delivery occurrence. Captured deliveries
   steer a Codex app-server turn, queue another Antigravity turn in the same
   process, or wait in the bridge inbox for the current run to finish.
   Transcript-only deliveries are tracked by position,
   so independently sent messages with identical text remain distinct. After a
   successful run, the bridge drains the inbox and resumes the same conversation
   in the same step, appending `**Follow-up:**` sections. When the final drain
   finds an empty inbox, Claude Code handles later messages. Its resume spawn
   points at the original agent ID, so the worker uses its saved state when
   Claude Code starts the next turn at step zero.
6. **Stop.** `TaskStop`, an abort or session end closes the native process
   stream and records a stop marker. The app server also receives a best-effort
   turn interrupt. Isolated checkouts survive interruption.
7. **Report.** Usage is summed across runs. Antigravity reports cumulative
   usage within a process, so the bridge uses that process's last result.
   The bridge cleans up an unchanged worktree it created. It keeps worktrees
   with changes, including ignored files, and reports their paths.
   Antigravity, read-only Codex and Codex app-server use detached worktrees under
   the repository's `.claude/worktrees/` with a local Git exclude entry. Writable
   Codex configured to use exec uses Codex-managed worktrees.
   Agent and Workflow steps use the engine's worktree when exposed. The
   bridge records the path and starting commit, and Claude Code decides
   whether to clean up. For typed results the path appears in progress.
8. **Structured results.** The bridge strips the review and schema headers
   before sending the brief to a worker. A review adds instructions for its
   mode and defaults to the Stop gate's findings schema. An ordinary Agent
   returns the JSON as text or in `SubagentHandback`. A subsequent engine turn
   starts without a schema unless the new brief supplies a header. The last
   result from a schema turn and its queued follow-ups is returned.
9. **Workflow agents.** The bridge uses the input schema when a host exposes
   it with the `StructuredOutput` tool, with a prompt header as an explicit
   schema source for hosts that keep it private. Codex's strict conversion
   closes objects, requires nullable optional fields and omits their `null`
   values on handback. If a private loop re-asks with neither schema source,
   the bridge submits an existing JSON object or asks the CLI to return
   one in a string field. Claude Code validates the decoded object against
   its original schema. When neither spawn nor transcript exposes the
   brief, the bridge ends the step with an error.

## Codex app-server

The app-server transport initializes over JSON-RPC stdio and starts or resumes
a persisted thread. It maps item notifications to progress and uses differences
in cumulative token usage to account for each turn. Schema runs send
`outputSchema` with `turn/start`. The transport declines approval requests and
returns an error for any other server request.

The reader stays active while the engine consumes progress so it can resolve
`turn/steer` requests. The inbox lock serializes steering, tool ID deduplication
and the final inbox check. Time spent waiting for that lock reduces the steer
deadline. An expired deadline before writing, or a definite turn-mismatch or
no-active-turn rejection, queues a follow-up. A matching `turnId` in the
`turn/steer` response confirms delivery. The `userMessage.clientId` echo
drives progress and logging. An ambiguous response surfaces a delivery warning.
Drained follow-ups get a **Follow-up:** section in text answers. During schema runs the bridge queues
messages for a separate `turn/start` so each request carries `outputSchema`.

Initialization failures, unsupported methods and process exits before a
`turn/start` request can fall back to exec. The bridge ends the run after an
ambiguous start or a mismatch in the server's returned permissions.

TaskStop closes worker delivery before requesting a turn interrupt. On
session end, app-server cleanup attempts a bounded interrupt, rejects
outstanding RPCs, removes the inbox and records the stop before signaling the
process group. The session can exit while that process group is shutting down.

## Private stdin transport

Claude Code closes the spawned child's stdin after the initial input. Codex
app-server and unstructured Antigravity runs use `tail -n +1 -f` to feed
serialized NDJSON appends from a mode `0600` file in a mode `0700` directory.
The append timeout starts at two seconds and scales with the byte count,
independently of the caller's deadline. A failed or incomplete append
ends the connection so later writes cannot extend a partial line. The bridge
closes the process group and removes the file and directory on shutdown.

Antigravity runs one turn for each user line. Once every sent line has a
result, the bridge checks the inbox under the delivery lock and appends any
pending messages. An empty inbox closes delivery and sends an EOF sentinel to
the stdin reader so Antigravity can finish persisting the conversation. The
bridge waits up to five seconds for exit before closing the process group.
Each follow-up result gets a section in the answer. With
`--json-schema`, the schema applies to the invocation's final result, so
follow-ups use separate invocations.

The Antigravity sandbox is rooted at the worker's checkout. A linked Git
worktree keeps its admin data in the main repository, so a denied Git command
can surface this layout in the failure diagnostic. The bridge grants no
additional workspace paths for Git.

## Stop review gate

An enabled `classic.Stop` hook inspects the main session's Git worktree after
downstream Stop hooks allow continuation. It skips follow-up stops marked
`stop_hook_active` and stops with background work in flight. Antigravity checks
the configured Codex family against the agent types the engine reports for
the Agent tool before giving Codex precedence.

The bridge streams a fingerprint over the full patch while retaining at most
96 KiB for the review brief. Binary changes contribute full blob hashes.
Untracked files over 256 KiB contribute a path and blob hash. The bridge stores
attempted fingerprints under the session ID. The reviewer runs through a
cancellable process stream with a JSON schema and an eight-minute cap.
Codex uses the hardened read-only exec flags.
Antigravity keeps the sandbox even when the parent allows permission bypass.
Valid critical and high findings block a stop with an untrusted-output label.
The bridge logs reviewer failures, skips their fingerprints, and toasts once
when two consecutive failures disable the gate for the session.

## State and logs

Persistent state lives in the plugin store (thread, directory, worktree and inbox).
Worker and Stop review logs begin with the bridge `VERSION` and the CLI path
and version used for the run. These logs can contain task content.
The version is defined in `src/families.ts`.
The bridge keeps a bounded, periodically flushed log in `worker-bridge-logs/`
under the Claude configuration directory. It creates the directory with mode
`0700` and each log with mode `0600`, and prunes logs older than seven days.
It also prunes stale input directories on that schedule.

## Glossary

- **Worker**: a CLI process doing a subagent's job. **Backend**: `codex` or `agy`.
- **Family**: a model line that the bridge resolves to a concrete model (`sol`, `neon`).
- **Mirroring**: deriving the worker's sandbox from the parent's permission mode.
- **Bridge**: the modules in `src/` and their per-plugin copies.
