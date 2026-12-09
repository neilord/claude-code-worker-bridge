# Codex and Antigravity subagents for Claude Code

Run OpenAI, Gemini, and Claude models through Claude Code's native `Agent`
tool. Workers participate in background tasks, `SendMessage` follow-ups,
`TaskStop`, and worktree isolation. Install the Codex and Antigravity plugins
independently or together. The Codex plugin includes the `codex:conductor` skill.

## Install

Requires Claude Code 2.1.336 or newer and at least one signed-in worker CLI.
Use a Codex CLI with `codex exec --worktree` for isolated Codex runs and Git
for isolated Antigravity runs.

- **OpenAI** — install the [Codex CLI](https://github.com/openai/codex),
  then run `codex login` and check `codex login status`.
- **Gemini and Claude via Antigravity** — install and sign in to the
  Antigravity CLI, then run `agy models` to check access.

Add the GitHub repository as a Claude Code marketplace, then install the
plugins you want to use.

```sh
claude plugin marketplace add neilord/claude-code-worker-bridge
claude plugin install codex@codex-subagents --scope user
claude plugin install agy@codex-subagents --scope user
```

For a local checkout, use its absolute path in place of
`neilord/claude-code-worker-bridge`. Keep the checkout in a permanent location.
`bash kit/install.sh` registers the current checkout and installs or refreshes
both plugins. Pass `codex` or `agy` to install only one.

If a previous installation points to the standalone kit, check the source
with `claude plugin marketplace list`. Remove the old marketplace with
`claude plugin marketplace remove codex-subagents`, then install from the
source you want to use. Update prompts and workflows from `codex:agy-<family>`
to `agy:<family>`. The bundled skill is available as `/codex:conductor`.
An independently installed `/conductor` is a separate skill.

To update a GitHub-backed installation:

```sh
claude plugin marketplace update codex-subagents
claude plugin update codex@codex-subagents --scope user
claude plugin update agy@codex-subagents --scope user
```

For a checkout-backed installation, pull the checkout first, then run the
plugin update command. Start a fresh Claude Code session after installation
or update.

## Workers

| Agent type | Runtime | Model |
| --- | --- | --- |
| `codex:sol`, `codex:luna`, `codex:astra` | Codex CLI | Newest available model in the selected family |
| `agy:neon`, `agy:carbon`, `agy:hydrogen` | Antigravity CLI | Gemini 4 variant selected by effort |
| `agy:sonnet`, `agy:opus` | Antigravity CLI | Newest listed Claude model in the selected family |

In a fresh session, ask Claude to use `codex:luna` with low effort to reply
`codex-ok`, or `agy:hydrogen` with low effort to reply `agy-ok`.
You can also invoke `/codex:conductor` to delegate a larger task.

The plugin selects the model from the worker type and uses the Agent call's
`effort` setting. For Antigravity, `max` maps to the highest supported
variant. Each worker uses the quota of its own CLI account.

**Worker permissions.** Codex uses its workspace sandbox and Antigravity
uses its CLI sandbox. Claude Code plan mode maps to Codex read-only and
Antigravity plan mode. Antigravity also honors Claude Code's automatic
approval mode. Explicit Claude Code `bypassPermissions` enables the
backend's bypass, and follow-ups retain the original mode. Set
`CLAUDE_WORKER_BYPASS_PERMISSIONS=1` in the Claude Code process environment
to restore the legacy bypass in every mode, including plan.
Claude Code's individual tool rules are not forwarded.
`agy` may deny a tool that requires approval in a headless run. Configure
the needed permission in Antigravity before delegating that task.
`isolation: "worktree"` gives the worker a separate Git
checkout. A successful run cleans up an unchanged worktree or reports where
it retained a changed one. Follow-ups resume the worker's conversation.

The bridge returns text and supports Claude Code's `SubagentHandback` path.
Workflow jobs that require a typed `schema` result are currently unsupported.

## Troubleshooting

- Check `claude plugin list` and restart Claude Code if the worker types are
  missing.
- The bridge looks for each worker binary in `~/.local/bin`,
  `/opt/homebrew/bin`, `/usr/local/bin`, and `~/.npm-global/bin` before
  searching `PATH`. Verify the CLI is visible from the environment that
  launches Claude Code.
- Look for `codex-bridge-*.log` or `agy-bridge-*.log` under `${TMPDIR:-/tmp}`
  when diagnosing a worker run. Logs can include task content and tool output.
- To remove the plugin, run `claude plugin uninstall codex@codex-subagents`
  or `claude plugin uninstall agy@codex-subagents`. Remove the marketplace
  with `claude plugin marketplace remove codex-subagents`.

## Development

```sh
bash kit/test.sh
claude plugin validate .
claude plugin validate plugins/agy
bash -n kit/install.sh
```

The tests mock the worker CLIs. For a live check, start Claude Code in a
disposable Git repository with `--plugin-dir /absolute/path/to/this/checkout`
and `--plugin-dir /absolute/path/to/this/checkout/plugins/agy`, then ask it
to spawn one worker from each backend. For isolation changes,
have the worker write a test file and verify it only appears in the
reported worktree.

## Releases

Run the verification checks above and keep both manifest versions in sync
with the version written to bridge logs. On a clean release commit, run
`claude plugin tag . --dry-run` and `claude plugin tag plugins/agy --dry-run`
to check the tags. Run each command without `--dry-run` to create its tag.
Push the release commit and both tags. Marketplace updates read from the
default branch, and Git tags identify the released snapshots.
