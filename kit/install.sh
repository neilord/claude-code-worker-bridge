#!/usr/bin/env bash
# Install the plugin from this checkout as a directory marketplace.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

if ! command -v claude >/dev/null; then
  printf '%s\n' 'Claude Code is required. See README.md for prerequisites.' >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- codex agy
fi
for worker in "$@"; do
  case "$worker" in
    codex|agy) ;;
    *) printf 'Unknown plugin: %s. Choose codex or agy.\n' "$worker" >&2; exit 1 ;;
  esac
done

claude plugin validate "$ROOT"
claude plugin validate "$ROOT/plugins/agy"
claude plugin marketplace add "$ROOT" --scope user
for worker in "$@"; do
  plugin="$worker@codex-subagents"
  claude plugin install "$plugin" --scope user
  claude plugin update "$plugin" --scope user
  if ! enabled="$(claude plugin enable "$plugin" --scope user 2>&1)"; then
    case "$enabled" in
      *"already enabled"*) ;;
      *) printf '%s\n' "$enabled" >&2; exit 1 ;;
    esac
  fi
done
printf '%s\n' 'Start a fresh Claude Code session to load the workers.'
