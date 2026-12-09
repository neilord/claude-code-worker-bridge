# 0003 Permission-mode mirroring

- Status: Superseded by [0005](0005-read-only-workers.md)
- Date: 2026-12-09

## Decision

A worker's sandbox is derived from the parent's permission mode, and follow-ups keep the
mode of the original spawn. `plan` is read-only; `bypassPermissions` bypasses approvals and
sandbox; every other mode gets a workspace-write sandbox (`auto` adds network on Codex). The
table lives in the README. The legacy `CLAUDE_WORKER_BYPASS_PERMISSIONS=1` override never
applies in plan mode.

## Rationale

Native subagents inherit the parent's mode, so a plan-mode session must not get a writing
worker. Alternatives: always bypass (unsafe, the old behaviour), a fixed sandbox (ignores
what the user chose), forwarding per-tool rules (the CLIs cannot take them headlessly).
Antigravity's plan mode is implemented through slash expansion, which is disabled in print
mode, so the bridge adds explicit tool denials.

## Consequences

- The mapping is security-relevant: changing it needs a new ADR, a README update and a live
  proof.
- Bypass mode removes sandboxing; SECURITY.md says so.
