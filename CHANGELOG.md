# Changelog

## 0.10.1

Released 2026-12-26.

- **CLI contract check.** The weekly check crashed before it probed either CLI, because
  Node could not load the bridge module it reads versions from. The versions now live in
  a module with no imports, and the test suite runs the script against fixture CLIs.
- **Codex 0.177.3 is the tested version.** The health check no longer warns about it.
- **Tests.** The steering test passes on Claude Code 2.1.349, which gives hooks a longer
  time budget. The Codex MCP tests tolerate a busy machine.

## 0.10.0

Released 2026-12-17.

- **Codex plugin.** Codex can launch and resume Claude and Antigravity workers,
  collect parallel results, and stop workers through MCP. A routing skill helps
  choose a worker for implementation and independent review.
  ([ADR 0010](docs/decisions/0010-codex-plugin.md))
- **Recursion guard.** Worker CLI processes carry a depth marker that blocks
  nested launches through the Codex MCP server.

## 0.9.0

Released 2026-12-17.

- **Astra by default.** `codex:astra` joins the default menu and resolves to
  the newest Astra in the Codex catalog (GPT-6.3 Astra today). It is now
  described as the strongest Codex model for large-scope or high-stakes work:
  architecture, frontend and UI, cross-cutting changes and hard debugging.
  The `astra` plugin option is gone.
- **`max` runs `ultra`.** When the resolved Codex model lists the `ultra`
  effort, Agent or Workflow effort `max` sends `ultra`. The worker reasons at
  its maximum and may delegate to its own Codex subagents inside the same
  sandbox. Luna and the Antigravity workers are unchanged. The `persistent`
  effort is never sent.
  ([ADR 0009](docs/decisions/0009-astra-default-and-ultra-effort.md))
- **Health check.** A Codex account without a visible Astra model gets a
  warning.

## 0.8.1

Released 2026-12-10.

- **Health check.** Failed model catalog and Codex login checks retry once.
  If the retry fails, the health log records the exit status, elapsed time,
  and redacted output. The toast suggests signing in only when the CLI
  reports an authentication problem.

## 0.8.0

Released 2026-12-10.

- **Codex app-server.** Codex workers run on `codex app-server` by default. A
  mid-run `SendMessage` steers the running turn instead of waiting for a
  follow-up. Set the `codexBackend` option to `exec` to keep `codex exec`;
  the bridge falls back to exec on its own when app-server fails to start.
  Read-only parent modes stay on hardened exec.
- **Antigravity follow-ups.** A mid-run `SendMessage` reaches the same `agy`
  process as another turn over stream-json input. Workers get a clean end of
  input and five seconds to exit.
- **Reviews.** A first line `Worker review: standard` or `adversarial` asks any
  worker for a read-only review with findings JSON. A first line
  `Worker output schema: {json}` enforces structured output on a plain Agent
  call.
- **Stop review gate (off by default).** Set `reviewGate` to review the working
  tree before Claude stops. Critical or high findings, or a fail verdict,
  block the stop with untrusted-output framing. Each diff is reviewed once,
  Esc cancels the reviewer, and two reviewer failures in a row turn the gate
  off for the session.
- **Health check.** Each session checks the CLI, login, model catalog, legacy
  installs and the log directory. Problems appear in one toast and a log.
- **CLI version policy.** The bridge supports Codex 0.154.0 and Antigravity
  1.5.20 or newer, and has been tested through Codex 0.172.0 and Antigravity
  1.5.28. Older CLIs are refused with an upgrade command; newer ones run with
  one warning per version. The new `cliPath` option picks the executable, and
  logs record the resolved CLI path and version when available.
  ([ADR 0008](docs/decisions/0008-cli-version-policy.md))
- A weekly CI job installs the newest Codex and Antigravity CLIs and checks
  the flags and app-server schema the bridge uses, without signing in.
- The bridge is split into modules under `src/`, copied into each plugin.
  ([ADR 0006](docs/decisions/0006-shared-bridge-modules.md))
- Worker CLIs are never run from relative `PATH` entries.
- README covers Claude desktop SSH sessions: turn off the hookless `@inline`
  plugin copies on the host so its own install runs the workers.
- Read-only Antigravity over ACP was evaluated and does not ship: web search
  and nested subagents run without asking the client. Antigravity still
  refuses read-only parent modes.

## 0.7.1

Released 2026-12-10.

- One install: the new `worker-bridge` plugin depends on `codex`, `agy` and
  `conductor`, so `claude plugin install worker-bridge --marketplace
  neilord/claude-code-worker-bridge --scope user` adds the marketplace and
  installs everything. Single plugins still install alone.
  ([ADR 0007](docs/decisions/0007-bundle-plugin-and-release-policy.md))
- README covers updates, auto-update, and keeping several machines or a team
  on one setup through `settings.json`.
- Every plugin carries an icon and documentation and support links for directory
  listings.
- `main` now only takes release commits that raise the version.
- The Conductor skill lists the current worker menu (`codex:*`, `agy:*` and Claude
  models) with when to use each, and covers follow-ups, background results and
  Workflow fan-outs.
- **Security** — Codex workers in `default` and `acceptEdits` now turn network
  access off explicitly. Before, a `sandbox_workspace_write.network_access`
  setting in `~/.codex/config.toml` could give them network access the
  permission mapping does not allow. Verified live with Codex CLI 0.172.0.

## 0.7.0

Released 2026-12-10.

- **Breaking** — The marketplace is now `worker-bridge`. Install
  `codex@worker-bridge` and `agy@worker-bridge` from the new marketplace.
- **Breaking** — The default menu contains `codex:sol`, `agy:neon`, and
  `agy:opus`. Enable Luna, Astra, Sonnet, Carbon, and Hydrogen through the
  corresponding Claude Code plugin options.
- The worker plugins ship as standalone packages with synchronized copies of the
  bridge. Conductor moves to `conductor@worker-bridge` and works with any
  available subagent backend. Invoke it with `/conductor:conductor`.
- Worker descriptions now include roles, effort ranges, and budgets. The Agent
  tool combines enabled workers into one guide with a Markdown override.
- Worker hook failures fail closed. Claude Code's own step errors propagate.
- Completed workers reuse their CLI thread when Claude Code re-enters the
  spawn hook for `SendMessage`.
- Workflows can submit typed results on the engine's re-ask when the schema
  stays private. A prompt header enables exact CLI schema enforcement.
- Agent worktree isolation preserves auto-mode-reviewed inputs and uses
  Claude Code's checkout for the initial run and follow-ups.
- Workflow workers honor worktree isolation and effort. A live Codex probe
  returned typed output and wrote only in Claude Code's Workflow worktree.
  Codex converts optional fields for strict structured output and bounds
  handback retries.
- Codex read-only workers disable MCP and connectors. Antigravity refuses
  read-only launches.
- Antigravity workspace edits and sandboxed commands now work in Claude Code
  `default`, `acceptEdits`, and `auto` without account access to Antigravity
  auto mode. The bridge logs the Antigravity executable and version. Live
  Opus probes verified all three mappings and plan-mode refusal.
- Running workers accept messages addressed by name as well as ID and deliver
  repeated text when it was sent more than once.
- Antigravity reads briefs from stdin and keeps changed worktrees under the
  repository. Both backends use private logs with seven-day retention.
- Verified live in a Claude Code desktop session: thread resume, typed
  Workflow results on both backends, auto-mode worktrees with follow-ups,
  TaskStop and sandboxed Antigravity commands. [Live checks](docs/testing.md)

### Migrating from 0.6.0

Run `bash kit/install.sh --migrate` from a permanent checkout, or follow the
[remote migration steps](README.md#migrating-from-060). This replaces old
`codex-subagents` registrations with `worker-bridge`.

## 0.6.0

- Split Codex and Antigravity into independently installable plugins under the
  `codex-subagents` marketplace. Antigravity workers use the `agy:*` namespace.

## Earlier releases (historical, from the pre-split Codex plugin)

These entries predate the `worker-bridge` marketplace. They record the then-current
`codex-subagents` plugin, versioned 0.2.x. Proof logs were local and are not kept.

### 0.2.11

- `SendMessage` to a running worker is caught at `tool.call`, queued in a per-agent inbox
  and woken as `thinking`. After each successful run the bridge drains the inbox and
  resumes the same Codex thread in the same step, appending `**Follow-up:**` sections.
  Usage is summed over all runs. Failed or stopped runs do not drain the inbox.
- The step is split into `runOnce` and `relay`; each run gets its own log suffix.
- Checks: mock suite passed. Live: a background `codex:luna` run received a mid-run
  message and returned a combined answer with one resumed thread. Desktop
  `SubagentHandback`, live `TaskStop` and live worktrees were not re-tested.

### 0.2.10

- `session.receive` records deliveries to the plugin's agents in a persisted inbox and
  always calls `next(e)`. A step consumes the inbox before its run; an active run yields
  "Message received; it will be sent when the current run finishes."
- Checks: 29 mock tests passed. Not proven live: the native engine did not invoke
  `session.receive` in the scripted runs, which led to the `tool.call` catch in 0.2.11.

### 0.2.9

- A `thinking` heartbeat every 60 seconds keeps the engine's stall watchdog from firing
  during silent commands. Progress events are clipped and summarised; the final answer is
  the full last agent message.
- The thread and managed worktree are saved as soon as `thread.started` arrives, so a
  stopped run can be resumed with `codex exec resume`.
- Process cleanup kills the process group and descendants (TERM, then KILL) on abort,
  stream return and session end.
- Logs are flushed incrementally and bounded; failures take precedence over partial
  answers; a startup barrier stops the first subagent turn racing the spawn hook.
- Checks: 24 mock tests passed. Live on Claude Code 2.1.284 and 2.1.295: `TaskStop`,
  watchdog abort and session end left no descendants and resumed the same thread; a
  745-second silent command completed with 12 heartbeats; `/reload-plugins` applied a
  hook change without a restart.
