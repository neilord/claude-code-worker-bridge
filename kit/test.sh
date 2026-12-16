#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
claude plugin test plugins/codex
claude plugin test plugins/agy
node --test codex-plugin/test/*.test.ts

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
ln -s "$(command -v dirname)" "$scratch/dirname"
bash_bin=$(command -v bash)

check_missing_cli() {
  local cli=$1 expected=$2 output status=0
  shift 2
  output=$(env -i PATH="$scratch" "$@" "$bash_bin" scripts/check-cli-contract.sh 2>&1) || status=$?
  if [[ $status != 1 || $output != "$expected" ]]; then
    printf 'Expected a missing %s diagnostic (exit 1), got exit %s: %s\n' "$cli" "$status" "$output" >&2
    exit 1
  fi
}

check_missing_cli codex 'Codex CLI (codex) was not found on PATH. Install it or set CODEX_BIN.'
check_missing_cli agy 'Antigravity CLI (agy) was not found on PATH. Install it or set AGY_BIN.' CODEX_BIN=/fixture/codex
echo 'Missing CLI diagnostics passed (2 cases).'
