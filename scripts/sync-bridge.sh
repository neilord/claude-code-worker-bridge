#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
case "$#:${1-}" in
  0:|1:--check) ;;
  *) printf 'Usage: %s [--check]\n' "$0" >&2; exit 2 ;;
esac

status=0
for plugin in codex agy; do
  target="plugins/$plugin/hooks/bridge.ts"
  if [ "${1-}" = --check ]; then
    if ! cmp -s src/bridge.ts "$target"; then
      printf '%s differs from src/bridge.ts. Run bash scripts/sync-bridge.sh.\n' "$target" >&2
      status=1
    fi
  else
    cp src/bridge.ts "$target"
  fi
done
exit "$status"
