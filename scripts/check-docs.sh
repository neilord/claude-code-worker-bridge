#!/usr/bin/env bash
# Mechanical doc checks: relative links resolve, versions agree, AGENTS.md stays short.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
status=0
fail() { printf 'check-docs: %s\n' "$1" >&2; status=1; }

# AGENTS.md is a map: at most 100 lines.
lines=$(wc -l < AGENTS.md | tr -d ' ')
[ "$lines" -le 100 ] || fail "AGENTS.md has $lines lines (max 100)"

# CLAUDE.md only points at AGENTS.md.
[ "$(cat CLAUDE.md)" = '@AGENTS.md' ] || fail "CLAUDE.md must contain exactly '@AGENTS.md'"

# All plugin versions equal the bridge VERSION.
bridge=$(sed -n "s/^export const VERSION = '\(.*\)'$/\1/p" src/families.ts)
[ -n "$bridge" ] || fail "no VERSION constant in src/families.ts"
for plugin in worker-bridge codex agy conductor; do
  v=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "plugins/$plugin/.claude-plugin/plugin.json")
  [ "$v" = "$bridge" ] || fail "plugins/$plugin version '$v' differs from bridge VERSION '$bridge'"
done
node scripts/check-codex-plugin.mjs "$bridge" || fail "Codex marketplace or plugin validation failed"
grep -q "^## $bridge\$" CHANGELOG.md || fail "CHANGELOG.md has no '## $bridge' entry"

# Relative links in markdown files resolve.
while IFS= read -r file; do
  [ -f "$file" ] || continue
  dir=$(dirname "$file")
  while IFS= read -r target; do
    target=${target%%#*}
    case "$target" in ''|http://*|https://*|mailto:*|@*) continue ;; esac
    [ -e "$dir/$target" ] || fail "$file links to missing '$target'"
  done < <(grep -oE '\]\([^)[:space:]]+\)' "$file" | sed -E 's/^\]\((.*)\)$/\1/')
done < <(git ls-files '*.md'; git ls-files --others --exclude-standard '*.md')

[ "$status" -eq 0 ] && echo "check-docs: ok"
exit "$status"
