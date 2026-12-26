# Worker Bridge: Codex and Antigravity as native Claude Code subagents

Run OpenAI models through the Codex CLI and Gemini or Claude models through the
Antigravity CLI (`agy`) as real Claude Code subagents. A hooks bridge intercepts
`Agent` spawns, so workers get background runs, the tasks pane, `SendMessage`
follow-ups, `TaskStop`, worktree isolation and Workflow agents with typed results,
and they mirror the parent session's permission mode. One install brings the
`codex` and `agy` worker plugins and the `conductor` orchestration skill;
each can also be installed on its own.

Using Codex as the host? See [Codex plugin](#codex-plugin).

Using version 0.6.0? See [Migrating from 0.6.0](#migrating-from-060).

## Why native subagents

Other integrations expose a worker as a slash command, an MCP tool or a wrapper
agent. Those run inside the main thread or relay through a model that spends
tokens and may answer on its own. A native subagent is visible and controllable
by Claude itself.

| | Worker Bridge | [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) | MCP servers | Wrapper agents |
| --- | --- | --- | --- | --- |
| Mechanism | Hook intercepts `Agent` | Slash commands and a rescue agent | Tool calls | Prompted agent shells out |
| Tasks pane, `TaskStop` | Yes | No | No | No |
| `SendMessage` resume | Yes | Own `--resume-last` | Typically no | Typically no |
| Worktree isolation | Yes | No | No | No |
| Permission mode mirrored | Yes | Fixed mapping | No | Varies |
| Relay token cost | None | Wrapper turn | Tool result | Wrapper turns |
| Gemini and Claude via `agy` | Yes | No | Varies | Varies |

The official Codex plugin and Worker Bridge share the `codex:` namespace.
Use `codex@worker-bridge` in plugin management commands so Claude Code can
identify this installation.

## Requirements

Requires Claude Code 2.1.336 or newer. Each worker plugin also needs its
signed-in CLI. Git is required for worktree isolation.

| CLI | Minimum | Tested through |
| --- | --- | --- |
| Codex | 0.154.0 | 0.177.3 |
| Antigravity (`agy`) | 1.5.20 | 1.5.28 |

The bridge refuses a CLI below its minimum. A prerelease ranks below the
release with the same version number. A CLI above the tested version runs
with one health warning per version. A CLI whose version cannot be read also
runs, with a note in the health log. Set [`cliPath`](#worker-plugin-options)
to select a particular installation.

## Install

- **OpenAI**: install the [Codex CLI](https://github.com/openai/codex),
  then run `codex login` and check `codex login status`.
- **Gemini and Claude via Antigravity**: install and sign in to the
  Antigravity CLI, then run `agy models` to check access.

One command adds the marketplace and installs everything: the `codex` and
`agy` worker plugins and the `conductor` skill, through the `worker-bridge`
bundle plugin, which declares them as dependencies.

```sh
claude plugin install worker-bridge --marketplace neilord/claude-code-worker-bridge --scope user
```

Restart Claude Code. To install only some parts, add the marketplace and
install single plugins instead:

```sh
claude plugin marketplace add neilord/claude-code-worker-bridge
claude plugin install codex@worker-bridge --scope user
```

For a local checkout, use its absolute path in place of
`neilord/claude-code-worker-bridge`, keep the checkout in a permanent location, and
run `bash kit/install.sh` with Node.js available. Pass any of `worker-bridge`,
`codex`, `agy` or `conductor` to select which plugins to install.

### Updates and versions

A release is a commit on `main` that raises `version` in every `plugin.json`.
Claude Code compares that field for installs from GitHub, so commits without a
version bump never reach them. A local checkout install loads the folder in
place: edits take effect after `/reload-plugins` or a restart. Each release also gets `<plugin>--v<version>` git tags and a
GitHub release with notes from the [CHANGELOG](CHANGELOG.md).

Claude Code does not auto-update third-party marketplaces unless you turn it
on. Turn it on in `/plugin` under **Marketplaces**; Claude Code then checks in
the background and applies a downloaded release on `/reload-plugins` or the
next launch. To update by hand, refresh the marketplace and update each plugin
you have installed:

```sh
claude plugin marketplace update worker-bridge
claude plugin update codex@worker-bridge --scope user
claude plugin update agy@worker-bridge --scope user
claude plugin update conductor@worker-bridge --scope user
```

Installed the three plugins one by one with 0.7.0? Adopt the bundle with
`claude plugin install worker-bridge@worker-bridge --scope user`, then update it
like the others.

### Several machines or a team

To keep several machines on the same setup, put this in
`~/.claude/settings.json` on each one (or sync that file). Claude Code adds the
marketplace, installs the enabled plugins on the next start, and with
`autoUpdate` picks up each release by itself:

```json
{
  "extraKnownMarketplaces": {
    "worker-bridge": {
      "source": { "source": "github", "repo": "neilord/claude-code-worker-bridge" },
      "autoUpdate": true
    }
  },
  "enabledPlugins": {
    "worker-bridge@worker-bridge": true,
    "codex@worker-bridge": true,
    "agy@worker-bridge": true,
    "conductor@worker-bridge": true
  }
}
```

For a team repository, commit the same keys to `.claude/settings.json`. Each
person then trusts the folder and installs once. To hold everyone on one
release, add `"ref": "codex--v0.7.1"` (or any tag or commit) to the `source`
object. Copy `~/.config/worker-bridge/guide.md` too if you use a personal
worker guide. The worker CLIs are separate installs: Codex and Antigravity
update through their own installers.

### Claude desktop SSH sessions

In an SSH session, the desktop app copies the plugins installed on your local
machine to the host and loads them as `<name>@inline` without their hooks
([anthropics/claude-code#83643](https://github.com/anthropics/claude-code/issues/83643)).
If the host also has Worker Bridge, the hookless copies can replace its workers,
and the session reports that `agy` runs without hooks on the server.

Install Worker Bridge and the Codex and Antigravity CLIs on the host, then turn
off the inline copies in the host's `~/.claude/settings.json`:

```json
{
  "enabledPlugins": {
    "worker-bridge@inline": false,
    "codex@inline": false,
    "agy@inline": false,
    "conductor@inline": false
  }
}
```

Workers then run on the host with its CLIs and sign-ins.

### Migrating from 0.6.0

0.6.0 used the `codex-subagents` marketplace. Switch the marketplace before
updating. In a permanent checkout, run `bash kit/install.sh --migrate` to
add the new marketplace, uninstall the old entries, remove the old marketplace
and install the new plugins. If you specify plugin names, include every plugin
installed from the old marketplace. For a remote install, run the following
commands for the plugins you have installed. Adjust the uninstall scope if
you installed at project or local scope.

```sh
claude plugin marketplace add neilord/claude-code-worker-bridge
claude plugin uninstall codex@codex-subagents --scope user --keep-data
claude plugin uninstall agy@codex-subagents --scope user --keep-data
claude plugin marketplace remove codex-subagents
claude plugin install codex@worker-bridge --scope user
claude plugin install agy@worker-bridge --scope user
claude plugin install conductor@worker-bridge --scope user
```

0.7.0 also narrows the default menu. Re-enable any opt-in workers you used.
If you have prompts from the earlier combined plugin, update
`codex:agy-<family>` to `agy:<family>` and `/codex:conductor` to
`/conductor:conductor`.
See the [CHANGELOG](CHANGELOG.md).

## Codex plugin

Install Worker Bridge in Codex to delegate from Codex to Claude or Antigravity.
Use Node.js 22.18, 23.6 or newer on `PATH`; the server runs its TypeScript directly. Install and sign in to the Claude CLI (`claude auth login`),
Antigravity (`agy login`), or both, depending on which workers you plan to use.
Codex CLI 0.177.3 and Claude Code 2.1.336 or newer are tested.

```sh
codex plugin marketplace add neilord/claude-code-worker-bridge
codex plugin add worker-bridge@worker-bridge
```

Start a fresh Codex session. Ask it to delegate a UI task to `claude:sonnet` or
verify a change with `agy:neon`. The `worker-bridge` skill describes the full
worker menu and how to route cross-family work. Workers use their own CLI
accounts' budgets.

| Tool | Use |
| --- | --- |
| `spawn_worker` | Start a worker with a prompt, effort and optional timeout. Set `wait: false` to get its ID immediately. |
| `wait_workers` | Collect worker results by ID. Workers still running at the wait deadline continue in the background. |
| `send_worker` | Resume a worker's session with a follow-up. A busy worker queues it. |
| `stop_worker` | Stop the worker and clear queued follow-ups. Resume it if a session ID is available. |
| `list_workers` | Show worker IDs, status and short prompts for this session. |

| Codex mode | Claude CLI | Antigravity CLI |
| --- | --- | --- |
| `read-only`, missing or unsupported metadata | Plan mode with read-only tools | Launch refused |
| `workspace-write` | Accept edits with Bash confined to the Claude sandbox | Workspace edits and sandboxed shell commands, with network access under Antigravity's policy when Codex enables it |
| `danger-full-access` with an unrestricted profile | Permission bypass | Permission and terminal sandbox bypass |

Fable always uses plan mode. Follow-ups use the stricter of the original and
current permissions. Claude's network access in workspace-write also depends on
the Claude sandbox's domain policy. See [testing](docs/testing.md#codex-plugin-smoke-test)
for a local checkout and a noninteractive smoke test.

## Conductor

Install `conductor@worker-bridge` and invoke `/conductor:conductor` to delegate
a task through research, planning, implementation, and independent verification.
The skill works with the subagents available in the session, including native
Claude subagents. See the [Conductor plugin](plugins/conductor/README.md).

## Workers

| Plugin | Available by default | Opt-in |
| --- | --- | --- |
| Codex | `codex:sol`, `codex:astra` | `codex:luna` |
| Antigravity | `agy:neon`, `agy:opus` | `agy:sonnet`, `agy:carbon`, `agy:hydrogen` |

The menu is deliberately small, with no agy modes such as `/swarm` or `/teamwork`
([why](docs/decisions/0009-astra-default-and-ultra-effort.md)). `codex:sol` is the
fast default for everyday work. `codex:astra` is the strongest Codex model, for
large-scope or high-stakes work such as architecture, frontend and UI,
cross-cutting changes and hard debugging.
`agy:neon`, `agy:carbon` and `agy:hydrogen` are the Gemini route;
`agy:sonnet` and `agy:opus` run Claude models through Antigravity.

### Worker plugin options

Set `cliPath` on either worker plugin to the absolute path of an executable
file. Symlinks are supported. The blank default searches `~/.local/bin`,
`/opt/homebrew/bin`, `/usr/local/bin`, `~/.npm-global/bin`, then absolute
directories on `PATH`. An invalid `cliPath` prevents the worker from starting.

```sh
printf '%s\n' '{"cliPath":"/opt/homebrew/bin/codex"}' | claude plugin configure codex@worker-bridge --values-stdin
```

### Enabling opt-in workers

Use Claude Code's plugin options, or `claude plugin configure`. Each option is the name
after the namespace. These enable Luna and Sonnet:

```sh
printf '%s\n' '{"luna":"true"}' | claude plugin configure codex@worker-bridge --values-stdin
printf '%s\n' '{"sonnet":"true"}' | claude plugin configure agy@worker-bridge --values-stdin
```

Changing a plugin option in a running session reloads that plugin and stops
its in-flight workers. In a fresh session, ask Claude to use
`codex:sol` with low effort to reply `codex-ok`, or `agy:neon` to reply `agy-ok`.

The plugin selects the model from the worker type and uses the Agent or
Workflow `effort` setting. For Antigravity, `max` maps to the highest supported
variant. For a Codex model that lists the `ultra` effort (Astra and Sol today),
`max` runs `ultra`: maximum reasoning, and the worker may delegate to its own
Codex subagents inside the same sandbox. Those subagents also run at `ultra`, so
a fan-out uses more of your Codex quota. Claude sees only the worker's final
result. Without an effort, Codex uses `model_reasoning_effort` from your Codex
config, which may itself be `ultra`. The bridge never sends Codex's `persistent` effort. Each worker uses
the quota of its own CLI account.

### Choosing a worker

The Agent tool description includes one **Choosing a worker** guide covering
the installed worker plugins and their enabled models. The worker picker also
shows each model's role, effort range, and budget.

To replace the guide, save Markdown at `~/.config/worker-bridge/guide.md`, or
set the `guidePath` string option on either worker plugin. Use an absolute
path or a path starting with `~/`.

```sh
printf '%s\n' '{"guidePath":"~/my-worker-guide.md"}' | claude plugin configure codex@worker-bridge --values-stdin
```

The bridge tries the explicit Codex path first, then the explicit Antigravity
path, then `~/.config/worker-bridge/guide.md`. Missing, unreadable, empty and
whitespace-only files are skipped. The bridge generates the guide if it finds
no usable file or encounters a file larger than 32 KiB. Restart Claude Code
after editing the file so it rebuilds the cached description. The bridge
supplies the heading if the file starts with other text.
See the [example personal guide](docs/guide.example.md).

### Worker permissions

| Claude Code mode | Codex CLI | Antigravity CLI |
| --- | --- | --- |
| `plan`, `dontAsk`, unset or unknown | Read-only sandbox with MCP, connectors and other side-effecting integrations disabled | Worker launch refused |
| `auto` | Workspace-write sandbox with network access enabled | Workspace edits and sandboxed shell commands approved, with outbound access through Antigravity's network policy |
| `default`, `acceptEdits` | Workspace-write sandbox | Workspace edits and sandboxed shell commands approved, with outbound access blocked |
| `bypassPermissions` | Approval and sandbox bypass | Permission bypass with the terminal sandbox disabled |

Codex non-bypass runs use `approval_policy="never"`. Read-only runs skip user
configuration and command rules. Workers retain the spawn mode on follow-ups.
The legacy `CLAUDE_WORKER_BYPASS_PERMISSIONS=1` override applies to writable modes.

With the default `codexBackend: "auto"`, writable Codex runs use app-server,
which lets `SendMessage` steer an active turn. If the app server is unavailable
before the bridge submits the turn, the bridge falls back to `codex exec`.
Set `codexBackend: "exec"` to use exec for every Codex run. Read-only workers
always use exec. In exec, messages received mid-run are sent after the current run.

For Antigravity, `SendMessage` queues another turn in the same session. The
current turn finishes before the follow-up runs, and each follow-up gets its
own section in the answer. Structured-output runs resume in a separate
invocation for each follow-up.

Antigravity workers always disable slash-command and skill expansion. The three
sandboxed mappings use `--mode accept-edits --sandbox` with the session policy
`proceed-in-sandbox`, independent of account access to Antigravity auto mode.
The bridge denies unsandboxed requests and replaces the global allow rules for
these sessions. It retains configured global ask and deny rules. In Claude Code
`auto`, it grants `read_url(*)` for outbound access under Antigravity's sandbox
network policy. The bridge log records the executable and version.
[Antigravity terminal sandbox](https://antigravity.google/docs/cli/sandbox)

`isolation: "worktree"` on Agent and Workflow calls gives the worker a separate
Git checkout. Claude Code creates the Agent worktree and retains it when it
contains changes. The worker reports the directory it ran in, and follow-ups
resume the conversation there. If Claude Code removes a clean checkout, the
bridge can recreate it at its original path and commit. The bridge also uses
the engine checkout for Workflows when Claude Code exposes it.

### Review before Claude stops

Set `reviewGate` to an enabled family name on either worker plugin. The default
is `""` (off). For example, enable `codex:sol` as the reviewer:

```sh
printf '%s\n' '{"reviewGate":"sol"}' | claude plugin configure codex@worker-bridge --values-stdin
```

The gate waits for background tasks to finish before reviewing a bounded Git
patch. Untracked files over 256 KiB are listed by path and blob hash. A fail
verdict or any critical or high finding sends Claude back to verify the findings
and address confirmed issues. Overlapping stops in one session wait their turn.
Later stops reuse the recorded outcome for the same diff. If the reviewer
fails to run or return a verdict, Claude can stop and the same changes are skipped
on later stops. After two consecutive reviewer failures, the gate is disabled for
the rest of the session. CLI configuration problems show a warning once per
session and leave the diff eligible for review after the CLI is fixed.

Codex takes precedence when both plugins have an enabled reviewer. Codex reviews
read-only. Antigravity reviews only in writable parent modes, using its terminal
sandbox. Choose `agy:neon` for a review by a different model family from Claude.

### Structured output and worker reviews

Pass `schema` in the Workflow options to have Claude Code validate the
worker's JSON result. Claude Code 2.1.335 and 2.1.336 keep the resolved schema
inside the engine. When the engine re-asks for a result, the bridge can
submit an existing JSON answer or resume the worker with an object-output
instruction based on the brief. Include the expected fields and types in
the brief when using this fallback.

For CLI schema enforcement from the first step, put `Worker output schema: {json}`
at the start of an Agent or Workflow brief. Leading whitespace is allowed.
Use a single-line JSON schema with an object root. The bridge strips the header and passes the schema to
the CLI. An ordinary Agent returns the object as compact JSON text, including
when Claude Code requests `SubagentHandback`. A typed Workflow receives the
object through `StructuredOutput`.

```js
const schema = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
}
const result = await agent(
  `Worker output schema: ${JSON.stringify(schema)}\n\nReturn ok=true.`,
  { agentType: "codex:sol", schema },
)
```

Use `agy:neon` or another enabled Antigravity agent type with the same
pattern. Both backends require an object root. Codex closes objects and makes
optional properties nullable, then omits optional fields returned as `null`.
It rejects keywords outside the bridge's supported strict subset before launch.
Antigravity uses the schema as supplied. A follow-up sent after an ordinary
Agent finishes returns to text unless it starts with a new schema or review
header. Messages sent during a schema run queue for a separate CLI turn with
the current schema. The last result is returned as the schema answer.

Start the brief with `Worker review: standard` to ask for correctness and
security bugs with a concrete failure scenario for each finding. Use
`Worker review: adversarial` to challenge the approach, design choices,
assumptions and tradeoffs under real conditions. Put the scope, base ref,
files and focus in the rest of the brief. Reviews return a `verdict` and
`findings` with `severity`, `file`, `line`, `title` and `body`. Use line `0`
for file-level findings. To choose a different schema, put
`Worker output schema: {json}` after the review header, with optional blank lines
between them.

Codex reviews use hardened read-only exec regardless of the parent mode.
Antigravity refuses reviews in read-only parent modes. In writable modes it
uses the terminal sandbox, with the default sandbox policy for bypass mode.
Its brief forbids edits and its Agent answer includes a note explaining that
the edit ban is instructional. Review permissions carry over to follow-ups.

## Known limitations

- Hooks depend on Claude Code's engine API, so the supported Claude Code version is
  pinned in CI ([ADR 0001](docs/decisions/0001-hook-interception.md)).
- Workers apply their CLI's own tool rules; individual Claude Code tool rules are not
  forwarded.
- A headless Antigravity run denies actions that need an interactive prompt.
- If Claude Code exposes the isolation request without a Workflow worktree
  directory, the bridge creates a detached checkout. Writable Codex runs
  configured to use exec create their checkout through `codex exec --worktree`.
  The retained path appears in progress output for typed results. Workflow code
  receives the schema fields.
- See [docs/testing.md](docs/testing.md) for the tested CLI versions and live proof.
- Bridge logs can contain task content.

## Troubleshooting

- Check `claude plugin list` and restart Claude Code if the worker types are
  missing.
- If only one plugin's types are missing in the Claude desktop app, look for
  another plugin with the same name (for example an older `codex` uploaded to
  your claude.ai account). The desktop app loads account plugins from folders
  under `~/.claude/remote/plugins/`, and a folder-loaded plugin replaces a
  marketplace plugin of the same name. Remove the old one from your account.
- Look for `codex-bridge-*.log` or `agy-bridge-*.log` in `worker-bridge-logs/`
  under `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`. The health log records the
  selected binary and version. Worker logs can include task content and tool
  output. The bridge prunes logs older than seven days.
- To remove everything installed through the bundle, run
  `claude plugin uninstall worker-bridge@worker-bridge`, then `claude plugin prune`
  to remove the dependencies it brought. Remove a single plugin with
  `claude plugin uninstall codex@worker-bridge` (or `agy@`, `conductor@`), and
  the marketplace with `claude plugin marketplace remove worker-bridge`.

## Documentation

- [docs/architecture.md](docs/architecture.md): how a worker run works
- [docs/testing.md](docs/testing.md): mock tests and live proofs
- [docs/decisions/](docs/decisions/): why it is built this way
- [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CHANGELOG.md](CHANGELOG.md)

Licensed under MIT.
