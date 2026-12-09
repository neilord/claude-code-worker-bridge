#!/usr/bin/env bash
# Install plugins from this checkout as a directory marketplace.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

if ! command -v claude >/dev/null; then
  printf '%s\n' 'Claude Code is required. See README.md for prerequisites.' >&2
  exit 1
fi
if ! command -v node >/dev/null; then
  printf '%s\n' 'Node.js is required to read the Claude Code plugin inventory.' >&2
  exit 1
fi

migrate=false
if [ "${1:-}" = --migrate ]; then
  migrate=true
  shift
fi
if [ "$#" -eq 0 ]; then
  set -- codex agy conductor worker-bridge
fi
for name in "$@"; do
  case "$name" in
    codex|agy|conductor|worker-bridge) ;;
    *) printf 'Usage: bash kit/install.sh [--migrate] [codex|agy|conductor|worker-bridge ...]\n' >&2; exit 1 ;;
  esac
done

legacy=codex-subagents
marketplaces="$(claude plugin marketplace list --json)"
installed="$(claude plugin list --json)"
# A stale marketplace and an orphaned plugin are separate inventory entries.
old_marketplace="$(node -e 'console.log(JSON.parse(process.argv[1]).some(m => m.name === process.argv[2]))' "$marketplaces" "$legacy")"
old_plugins="$(node -e '
  for (const { id, scope } of JSON.parse(process.argv[1])) {
    if (typeof id === "string" && id.endsWith("@" + process.argv[2])) console.log(scope + " " + id)
  }
' "$installed" "$legacy")"
if [ "$old_marketplace" = true ] || [ -n "$old_plugins" ]; then
  if [ "$migrate" != true ]; then
    printf '%s\n' 'Found the old codex-subagents marketplace or plugins. Re-run bash kit/install.sh --migrate to remove them and install worker-bridge.' >&2
    exit 1
  fi
fi
# The bundle plugin brings its dependencies, so it covers them for migration.
selection=" $* "
case "$selection" in *" worker-bridge "*) selection="$selection codex agy conductor " ;; esac
if [ -n "$old_plugins" ]; then
  while read -r scope plugin; do
    case "$selection" in
      *" ${plugin%@*} "*) ;;
      *) printf 'Migration selection omits %s (scope: %s). Include it before migrating.\n' "$plugin" "$scope" >&2; exit 1 ;;
    esac
  done <<< "$old_plugins"
fi

claude plugin validate "$ROOT"
for name in "$@"; do
  claude plugin validate "$ROOT/plugins/$name"
done
claude plugin marketplace add "$ROOT" --scope user
if [ -n "$old_plugins" ]; then
  while read -r scope plugin; do
    claude plugin uninstall "$plugin" --scope "$scope" --keep-data
  done <<< "$old_plugins"
fi
if [ "$old_marketplace" = true ]; then
  claude plugin marketplace remove "$legacy"
fi
for name in "$@"; do
  plugin="$name@worker-bridge"
  claude plugin install "$plugin" --scope user
  claude plugin update "$plugin" --scope user
  if ! enabled="$(claude plugin enable "$plugin" --scope user 2>&1)"; then
    case "$enabled" in
      *"already enabled"*) ;;
      *) printf '%s\n' "$enabled" >&2; exit 1 ;;
    esac
  fi
done
printf '%s\n' 'Start a fresh Claude Code session to load the plugins.'
