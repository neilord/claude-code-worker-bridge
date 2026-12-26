#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
codex_bin=${CODEX_BIN:-$(command -v codex)} || {
  echo 'Codex CLI (codex) was not found on PATH. Install it or set CODEX_BIN.' >&2
  exit 1
}
agy_bin=${AGY_BIN:-$(command -v agy)} || {
  echo 'Antigravity CLI (agy) was not found on PATH. Install it or set AGY_BIN.' >&2
  exit 1
}
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/home"

# Use an empty home, no inherited credentials, and no stdin for every CLI probe.
cli() {
  env -i HOME="$scratch/home" PATH="$PATH" "$@" </dev/null
}

flags() {
  local command=$1 help=$2 flag
  shift 2
  for flag; do
    if ! grep -Eq -- "[[:space:]]${flag}([[:space:],=]|$)" <<<"$help"; then
      echo "$command help is missing $flag" >&2
      return 1
    fi
  done
}

codex_version=$(cli "$codex_bin" --version 2>&1)
agy_version=$(cli "$agy_bin" --version 2>&1)
node --input-type=module - "$codex_version" "$agy_version" <<'NODE'
import { appendFileSync } from 'node:fs'
import { CLI_SUPPORT, parseCliVersion } from './src/cli-version.ts'

const rows = Object.entries(CLI_SUPPORT).map(([backend, { tested }], index) => {
  const output = process.argv[index + 2]
  const version = parseCliVersion(output)
  if (!version) process.exitCode = 1
  return `| ${backend} | ${version ?? 'unreadable'} | ${tested} |`
})
const summary = ['| CLI | Observed | Tested |', '| --- | --- | --- |', ...rows].join('\n') + '\n'
process.stdout.write(summary)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
NODE

server_help=$(cli "$codex_bin" app-server --help)
flags 'codex app-server' "$server_help" --stdio -c
exec_flags=(--json --skip-git-repo-check -m -c --output-schema --ignore-user-config --ignore-rules --disable --dangerously-bypass-approvals-and-sandbox)
flags 'codex exec' "$(cli "$codex_bin" exec --help)" "${exec_flags[@]}" --worktree
flags 'codex exec resume' "$(cli "$codex_bin" exec resume --help)" "${exec_flags[@]}"

# The generator works without initializing an app-server connection.
cli "$codex_bin" app-server generate-json-schema --out "$scratch/schema"
node --input-type=module - "$scratch/schema" <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = name => JSON.parse(readFileSync(join(process.argv[2], `${name}.json`), 'utf8'))
const methods = (schema, names) => {
  for (const name of names) {
    assert(schema.oneOf.some(entry => entry.properties.method.enum.includes(name)), `Missing method ${name}`)
  }
}
const fields = (label, schema, names) => {
  for (const name of names) assert(schema?.properties?.[name], `${label} is missing ${name}`)
}
const variant = (schema, type) => schema.oneOf.find(entry => entry.properties.type.enum.includes(type))

const requests = {
  'thread/start': ['ThreadStartParams', 'model', 'cwd', 'approvalPolicy', 'sandbox'],
  'thread/resume': ['ThreadResumeParams', 'model', 'cwd', 'approvalPolicy', 'sandbox', 'threadId', 'excludeTurns'],
  'turn/start': ['TurnStartParams', 'threadId', 'input', 'effort', 'outputSchema'],
  'turn/steer': ['TurnSteerParams', 'threadId', 'expectedTurnId', 'clientUserMessageId', 'input'],
  'turn/interrupt': ['TurnInterruptParams', 'threadId', 'turnId'],
}
methods(read('ClientRequest'), ['initialize', ...Object.keys(requests)])
methods(read('ClientNotification'), ['initialized'])
methods(read('ServerNotification'), [
  'turn/started', 'turn/completed', 'thread/tokenUsage/updated', 'error', 'item/started', 'item/completed',
])
for (const [method, [schema, ...required]] of Object.entries(requests)) {
  fields(method, read(`v2/${schema}`), required)
}
for (const name of ['ThreadStartResponse', 'ThreadResumeResponse']) {
  const schema = read(`v2/${name}`)
  fields(name, schema, ['thread', 'approvalPolicy', 'sandbox'])
  fields(`${name}.thread`, schema.definitions.Thread, ['id'])
  fields(`${name}.sandbox.workspaceWrite`, variant(schema.definitions.SandboxPolicy, 'workspaceWrite'), ['networkAccess'])
  assert(variant(schema.definitions.SandboxPolicy, 'dangerFullAccess'), `${name} is missing the dangerFullAccess sandbox type`)
}
fields('turn/start response', read('v2/TurnStartResponse').definitions.Turn, ['id'])
fields('turn/steer response', read('v2/TurnSteerResponse'), ['turnId'])
fields('turn/completed', read('v2/TurnCompletedNotification').definitions.Turn, ['id', 'status', 'error'])
for (const name of ['ItemStartedNotification', 'ItemCompletedNotification']) {
  const item = read(`v2/${name}`).definitions.ThreadItem
  fields(`${name}.userMessage`, variant(item, 'userMessage'), ['clientId'])
}
fields('item/completed.agentMessage', variant(read('v2/ItemCompletedNotification').definitions.ThreadItem, 'agentMessage'), ['text', 'phase'])
NODE
echo 'Codex exec flags and app-server schema passed.'

agy_help=$(cli "$agy_bin" --help 2>&1)
flags 'agy' "$agy_help" --input-format --output-format --disable-slash-commands --model --conversation \
  --sandbox --mode --settings --dangerously-skip-permissions --json-schema
for option in input output; do
  grep -Eq -- "--${option}-format[[:space:]].*stream-json" <<<"$agy_help" || {
    echo "agy --${option}-format help is missing stream-json" >&2
    exit 1
  }
done
echo 'Antigravity flags and stream-json options passed.'
