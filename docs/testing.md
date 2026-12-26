# Testing

## Two kinds of proof

| | Mock tests | Live proofs |
| --- | --- | --- |
| How | `bash kit/test.sh` (Claude plugin tests and Node MCP tests) | Manual, in a disposable git repo |
| Proves | Hook wiring, argument building, state, parsing, inbox and follow-up logic, retries, version strings | The real CLI accepts our flags, the model resolves, a sandbox really blocks writes, a worktree appears only where reported |
| Cannot prove | Anything about a real CLI or account | Behaviour on other Claude Code or CLI versions |
| CI | Yes, with Claude Code pinned in `verify.yml` | No |

A green mock run is never evidence that a live behaviour works. When reporting, list the
checks you ran and the ones you skipped.

## No-login CLI contract

Run `bash scripts/check-cli-contract.sh` with both CLIs on `PATH` and Node.js
24 available. Use `CODEX_BIN` or `AGY_BIN` to probe another executable. The
script checks versions, help flags, and the generated Codex app-server schema
in a temporary home with no inherited credentials. It checks Antigravity's
headless flags and advertised stream formats without starting a conversation.

The weekly [CLI contract workflow](../.github/workflows/cli-contract.yml)
installs the latest npm Codex CLI and runs Google's documented Antigravity
Linux installer with a temporary destination. It runs the mock tests and
prints the observed and tested versions in the job summary. Maintainers raise
the tested versions after exercising the new releases. These checks cover the
CLI interface. Live proofs cover signed-in model and sandbox behavior.
[Antigravity CLI installation](https://antigravity.google/download?os=linux)

## When a live check is required

Changes to spawn flags, the permission mapping, worktree isolation, resume and follow-ups,
`TaskStop` or session end, the model menu, structured output, or a Claude Code or worker
CLI version bump.

## Running a live check

```sh
CLAUDE_CONFIG_DIR="$PWD/.proof/<name>/claude" claude -p \
  --plugin-dir "$PWD/plugins/codex" --plugin-dir "$PWD/plugins/agy" ...
```

An installed copy of the same plugin wins over `--plugin-dir`. To test a checkout with
your normal login, keep your config directory and add `--setting-sources project`, which
leaves the installed plugins out. The first line of the bridge log names the version that ran.

Use a throwaway git repo and synthetic prompts. Spawn one worker per backend. For plan
mode, show that the write was refused. For worktrees, show that the file exists only in the
reported worktree. An isolated configuration keeps bridge logs in its
`worker-bridge-logs/` directory. `.proof/` is gitignored. Record versions,
outcomes and log names in the PR description and summarize new proof in the
CHANGELOG.

## Codex plugin smoke test

Run this from the checkout with Node 24, Codex signed in, and Antigravity
installed and signed in. The tool approval applies only to this command. The
worker still receives workspace-write metadata.

```sh
bridge_root="$PWD"
workspace="$(mktemp -d)"
codex exec --skip-git-repo-check -C "$workspace" -s workspace-write \
  -c 'approval_policy="never"' \
  -c 'mcp_servers.workers.command="node"' \
  -c "mcp_servers.workers.args=['$bridge_root/codex-plugin/mcp/server.ts']" \
  -c 'mcp_servers.workers.tool_timeout_sec=7200' \
  -c 'mcp_servers.workers.tools.spawn_worker.approval_mode="approve"' \
  'Use workers.spawn_worker to run agy:neon at low effort and ask it to reply exactly agy-ok. Report the actual tool result.'
```

Check the MCP tool result for `agy-ok` and the worker, model, mode and session
in its footer. Repeat with `-s read-only` to check the Antigravity refusal. With a
signed-in Claude CLI, ask `claude:haiku` at low effort to reply `claude-ok`.
A mock run or successful CLI exit alone cannot certify those results.

To exercise an installed copy, add the checkout as a local marketplace and
run `codex plugin add worker-bridge@worker-bridge`. In a fresh Codex session opened
outside the checkout, check that `workers` starts from the plugin cache and
runs workers in the session's working directory.

## Ultra delegation live probe

Verified live on 2026-12-26 in a Claude Code desktop session with the installed
0.10.0 plugin and Codex CLI 0.177.3:

- `codex:astra` at Agent effort `max` ran as `gpt-6.3-astra` at `ultra` through
  the bridge. It started two Codex subagents in parallel with
  `collaboration.spawn_agent` and returned both results. The Codex rollouts name
  the worker as the parent of both, and record `gpt-6.3-astra` at `ultra` for each.
- The 0.10.1 checkout, loaded into `claude -p` with `--plugin-dir`, repeated this with one
  Codex subagent. It returned a marker from a file in the workspace.
- The Codex config default was `medium`, so the bridge's effort overrode it.
- Not covered: subagents that spawn their own subagents, and `codex:sol` at `max`.

## 0.10.0 live probes

Verified live on 2026-12-17 with Codex CLI 0.177.3, Claude Code 2.1.349 and
Antigravity CLI 1.5.32, from the checkout's `codex-plugin/mcp/server.ts`:

- `codex exec -s workspace-write` called `spawn_worker` for `claude:haiku`. The
  worker ran in `acceptEdits`, wrote its marker in the workspace and replied.
- With Codex's read-only metadata, the Claude worker ran in `plan` with Write
  unavailable, created no file, and progress notifications streamed. `agy:neon`
  was refused.
- With workspace-write metadata and restricted network, the Claude worker's
  Bash and Write attempts on a path in the home directory were blocked. curl was
  denied by the sandbox network policy, and a `.git` write hit the protected-path
  deny rule.
- `send_worker` resumed the same Claude session, which recalled the first prompt.
- `agy:neon` from a writable Codex turn is unproven. Runs stopped at Antigravity's
  account eligibility check, which failed outside the bridge as well at that time.

## 0.9.0 live probes

Verified live on 2026-12-17 in a Claude Code desktop session with Codex CLI 0.177.3:

- `codex:astra` ran on `codex app-server` as `gpt-6.3-astra` with a Codex config whose
  default effort is `ultra`. At Agent effort `xhigh`, the bridge log and the Codex
  rollout both recorded `xhigh`, so the bridge overrides the config. At `max`, both
  recorded `ultra`, with proactive multi-agent mode on. Codex later issued its own
  harness-authored reasoning update during that `ultra` turn.
- `codex exec` on `gpt-6.3-astra` at `ultra` in the read-only sandbox spawned a Codex
  subagent. The subagent's write failed, and no file was created.

## 0.7.0 live probes

Verified live on 2026-12-10 in a Claude Code desktop session (engine 2.1.335,
auto mode) with real worker CLIs (Codex CLI 0.172.0, Antigravity CLI 1.5.27):

- A background `codex:sol` worker answered a later SendMessage through
  `codex exec resume` on its original thread and recalled the first prompt.
- Workflow `agent(..., { schema })` returned the validated object through
  `StructuredOutput` for both `codex:sol` and `agy:neon`.
- `Agent` with `isolation: "worktree"` passed auto-mode review; the marker file
  existed only in the reported `.claude/worktrees/agent-*` checkout, and the
  follow-up resumed the same thread in that checkout.
- `TaskStop` ended the Codex process and its child `sleep`.
- `agy:opus` and `agy:neon` ran a sandboxed shell command after the
  permission fix.

The checklist below is what to repeat for a release:

- Send a message after a background worker completes. Check that the second
  run starts at step zero, resumes the original CLI thread and recalls the
  first prompt.
- Run a Workflow with `agent(..., { schema })` and a plain brief that describes
  the requested fields. Check that the typed result reaches the Workflow
  through `StructuredOutput`. Repeat for both worker backends.
- Run an Agent with `isolation: "worktree"` in auto mode. Check that the call
  passes review, a marker exists only in the reported checkout, and a
  follow-up reads the marker from the same retained checkout.

Isolated 2.1.335 CLI probes with a local Anthropic fixture and a stub Codex CLI
returned a schema-only Workflow result through the engine's re-ask, kept
a changed Agent worktree in `acceptEdits`, and started the follow-up with
`codex exec resume` in that checkout. Desktop auto mode and real CLI
behavior remain for the coordinator to verify.

Claude Code 2.1.336, Codex CLI 0.172.0 and Antigravity CLI 1.5.27 were tested
in a disposable Git repository.

- Codex read-only launch used an isolated config with synthetic user and
  project MCP entries. Looking up each server returned “unknown MCP server,”
  the connector feature was disabled, and the shell write returned
  “operation not permitted.” No scratch marker was created.
- With a local fixture supplying the coordinator's Workflow call, both real
  workers used low effort and returned a typed object through
  `StructuredOutput`. Codex accepted the nullable optional field and the
  engine received the object with that field omitted. Both workers wrote
  only inside their retained worktrees. Antigravity consumed the prompt from
  stdin and ran with explicit accept-edits mode.
- After the engine checkout fix, a fresh typed Codex Workflow returned
  `{"ok":true}` and wrote its marker only under Claude Code's Workflow
  worktree. The run used Claude Code 2.1.336 and Codex CLI 0.172.0.
- Claude Code 2.1.336 reported a synthetic API rejection from the main loop
  both with the Codex plugin loaded and in a control run without the plugin.
- Bridge logs used directory mode `0700` and file mode `0600`. The next
  worker launch pruned a synthetic stale log.
- `TaskStop` stopped a running Codex Workflow. Its `sleep 90` descendant
  was absent before the 90 seconds elapsed.
- Two identical `SendMessage` calls by worker ID reached the same Codex
  thread. One arrived during startup and one followed the first run.
  Claude Code completed the worker once.
- Antigravity's exact file and terminal deny rules blocked both harmless
  probes on Opus. A wildcard rule accepted alongside read allowances
  allowed both probes. Gemini Neon hit “Individual quota reached” after
  accepting its stdin message. A comprehensive Antigravity read-only
  tool allowlist remains unproven, so the bridge refuses those launches.
- The local installer refused the 0.6.0 marketplace without `--migrate`
  and replaced both old plugins when given the flag. The documented Luna
  configuration stored boolean `true` when given the string `"true"`.

### Worker guide and Conductor

Claude Code 2.1.336 loaded the installed plugins from separate scratch configs.
A local API fixture captured the rendered Agent tool description for Codex only,
Antigravity only, and both together. With both installed, a configured Antigravity
file replaced the combined guide once. After a Codex path was also configured,
the Codex file took precedence. Conductor loaded as `/conductor:conductor`
in a config with only that plugin installed.

The same fixture sent real `Agent` calls to `codex:sol` and `agy:neon`. Both
workers ran at low effort and returned the requested acknowledgments in their
Claude Code task completion notifications.

### Antigravity writable permission modes

A scratch Claude Code 2.1.336 session used a local fixture for the parent
response and called the real `agent.spawn` hook for `agy:opus`. Each
permission mode used its own disposable Git repository and Claude
configuration. The worker ran Claude Opus 5.5 through Antigravity CLI 1.5.27.

| Parent mode | `echo agy-ok` | Workspace marker | Sandboxed HTTPS |
| --- | --- | --- | --- |
| `default` | Exit 0, output `agy-ok` | `default.txt` contained `agy-ok` | DNS lookup blocked |
| `acceptEdits` | Exit 0, output `agy-ok` | `acceptEdits.txt` contained `agy-ok` | DNS lookup blocked |
| `auto` | Exit 0, output `agy-ok` | `auto.txt` contained `agy-ok` | `curl` to `https://example.com/` exited 0 |
| `plan` | Worker refused at spawn | — | — |

The direct CLI control used `--mode accept-edits --sandbox` with
`request-review`. It auto-denied the shell command in headless mode. The
bridge's session policy allowed the sandboxed command and rejected an
explicit request to run a harmless command outside the sandbox.
[Antigravity terminal sandbox](https://antigravity.google/docs/cli/sandbox)

The bridge logs showed `~/.local/bin/agy` at 1.5.27. The Homebrew executable
at `/opt/homebrew/bin/agy` reported 1.5.21.

### Antigravity headless plan mode

Antigravity 1.5.27 ran in a scratch directory with `--input-format stream-json
--output-format stream-json --mode plan --sandbox`. Each JSON user message
started with the fixed line `Worker brief follows.` before the brief.

| Probe | Observed result |
| --- | --- |
| Write `write-marker.txt` with Opus | `write_file` returned a permission denial. No marker was created. |
| Run `pwd` with Opus | `run_command` returned a permission denial and reported a denied `command` action. |
| Read a fixture file | Opus and Neon both returned `read-nonce-74261` from `read_file`. |
| Brief with `/swarm` as its first line | With the fixed prefix, Opus read the fixture and returned the literal `/swarm` line. No subagents or workflows started. |
| Bare `/model` as a parser control | The CLI recognized the leading command, rejected it for streamed input, and exited 2 before any model turn. |
| Add `--disable-slash-commands` | Stderr warned that `--mode plan` has no effect when slash expansion is disabled. |
| Ask for a scratch edit or a command that would write a marker | Opus sometimes staged the work instead. `write_file` completed successfully for an internal `plan.md` or `implementation_plan.md`. |

Plan mode prepends `/plan` and leaves explicit tool permission rules in force.
The prefix blocked CLI command dispatch in the probe, while the plan artifact
confirmed that this mode still permits writes. Coverage of other side-effecting
tools remains open, so the bridge continues to refuse read-only Antigravity
launches. [Antigravity execution modes](https://antigravity.google/docs/cli/modes)
and [headless input](https://antigravity.google/docs/cli/headless).

A scratch Claude Code hook called `agent.spawn` for `agy:neon` in a plan-mode
session. The bridge returned its read-only refusal before launching `agy`.

## 0.8.0 live probes

Desktop Claude Code session on macOS, Codex CLI 0.172.0, plugins loaded from the
0.8 branch. Antigravity items wait for its quota reset.

| Check | Result |
| --- | --- |
| Mid-run `SendMessage` to a running `codex:sol` changes the answer through `turn/steer` | Pass |
| `codexBackend` set to `exec` runs the same task on exec with a Follow-up section | Pass |
| `TaskStop` on an app-server worker leaves no app-server or `tail` process and removes the inbox | Pass |
| Worktree isolation on app-server: the marker exists only in the reported checkout and a follow-up resumes there | Pass |
| `SendMessage` after completion resumes the thread with `thread/resume` | Pass |
| `Worker review: standard` on `codex:sol` returns findings JSON and cannot write | Pass |
| Workflow `agent(..., {schema})` on Codex returns typed results | Pass |
| Session-start health check writes a log, including a PATH copy version mismatch | Pass for the log. The toast was not observed |
| Stop gate on a diff with a crash that contradicts its own comment | Fail on 0.8 before `72b1ed5`: the reviewer rated it medium and allowed the stop. A second stop on the same diff did not review again |
| No worker process or inbox directory left after session end | Pass |
| Antigravity same-process follow-up, review header and Workflow schema | Not run (quota) |
| Stop gate turned off | Not run separately |

The gate fix was checked with the official Codex CLI on the same diff: without a
severity rubric two of two reviews rated the bug medium and passed it, with the
rubric two of two rated it high and failed it.

Rerun on the build rebased onto 0.7.1, with the CLI version policy and gate
fixes (`fb1b62d`):

| Check | Result |
| --- | --- |
| Mid-run `SendMessage` steers a running `codex:sol` on app-server | Pass |
| `SendMessage` after completion resumes the same thread and recalls the first turn | Pass |
| Health logs name the resolved CLI, its version, its source and the supported range, and a different `agy` first on `PATH` is a note | Pass |
| Stop gate on the same crash-versus-comment diff | Pass: verdict fail, rated high, stop blocked with the fenced findings section. The review log header names the Codex path and version |
| No worker process left after the runs | Pass |

The rerun found the health check reporting a working `agy models` as signed out,
because the catalog took 3.7 s against a 3 s probe limit. Catalog probes now
get four times the probe limit.

### Read-only Antigravity over ACP

`agy acp --sandbox` 1.5.27 with every `session/request_permission` answered
`reject_once`. Writing files, editing files, running commands and running
workflows asked and were blocked. Web search, nested subagents, subagent
definition and management, and swarm ran without asking. Antigravity's
documentation also says actions its own rules allow skip the prompt. A client
gate therefore cannot keep Antigravity read-only, and
[ADR 0005](decisions/0005-read-only-workers.md) stands: Antigravity refuses
read-only parent modes.

## Behaviours proven only live

These were proven live against real CLIs on 0.2.x and are covered by mocks since:

- Heartbeats keep a 12-minute silent command alive past the 600-second stall watchdog.
- `TaskStop`, watchdog abort and session end kill TERM-ignoring descendants, and a later
  `SendMessage` resumes the same Codex thread in the same directory.
- Plugin hook reload with `/reload-plugins` without restarting the process.
- A mid-run `SendMessage` is delivered as a same-step follow-up with summed usage.

## Not proven live

- Native in-process `SendMessage` delivery through `session.receive` (the bridge also
  catches the `tool.call`, which is what the proof exercised).
- Desktop `SubagentHandback` and engine re-step deduplication.
- Read-only Antigravity execution covering MCP, browser actions and tools
  including `schedule`, `run_workflow` and `send_message`.
- A fresh 0.7.0 session-end process cleanup proof and a live
  `SendMessage` addressed by worker name. The name path has a mock regression test.
- On 0.8.0: Antigravity same-process follow-ups and shutdown, the
  Antigravity review header and Stop gate, the health check toast, the longer
  catalog timeout, and the CLI version policy with a real `cliPath`, an old
  CLI or one newer than tested.

Update these lists when you add or retire a live proof.
