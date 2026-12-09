#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
test_root="$(mktemp -d)"
trap 'rm -rf "$test_root"' EXIT

# Claude Code recursively discovers every test below the plugin root. Keep
# the Antigravity suite out of the Codex run while preserving its bridge import.
mkdir -p "$test_root/.claude-plugin" "$test_root/plugins/agy"
cp .claude-plugin/plugin.json "$test_root/.claude-plugin/"
cp -R hooks tests "$test_root/"
cp -R plugins/agy/hooks "$test_root/plugins/agy/"

claude plugin test "$test_root"
claude plugin test plugins/agy
