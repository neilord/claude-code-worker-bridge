#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
claude plugin test plugins/codex
claude plugin test plugins/agy
