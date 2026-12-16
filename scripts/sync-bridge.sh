#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
case "$#:${1-}" in
  0:|1:--check) ;;
  *) printf 'Usage: %s [--check]\n' "$0" >&2; exit 2 ;;
esac

if [ ! -d src ] || [ -L src ]; then
  printf 'src/ directory not found.\n' >&2
  exit 1
fi

status=0
for plugin in codex agy; do
  target="plugins/$plugin/hooks/bridge"
  if [ "${1-}" = --check ]; then
    if [ -L "$target" ] || [ ! -d "$target" ] || ! diff -qr src "$target" >&2; then
      printf '%s differs from src/. Run bash scripts/sync-bridge.sh.\n' "$target" >&2
      status=1
    fi
  else
    rm -rf "$target"
    cp -R src "$target"
  fi
done
target="codex-plugin/mcp/agy.ts"
if [ "${1-}" = --check ]; then
  if ! cmp -s src/agy.ts "$target"; then
    printf '%s differs from src/agy.ts. Run bash scripts/sync-bridge.sh.\n' "$target" >&2
    status=1
  fi
else
  cp src/agy.ts "$target"
fi
exit "$status"
