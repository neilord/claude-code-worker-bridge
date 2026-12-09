import type { EngineInterface } from 'claude-code'
import type { Run } from './backends/types'
import { backendOf, label, type Backend } from './families'
import { remember, type CodexAgent } from './state'
import { short } from './text'

export async function externalGitMetadata($: EngineInterface, cwd?: string): Promise<boolean> {
  const result = await $.process.run(
    ['git', 'rev-parse', '--show-toplevel', '--path-format=absolute', '--git-dir', '--git-common-dir'],
    { cwd, timeoutMs: 2000 },
  ).catch(() => undefined)
  if (result?.exitCode !== 0 || result.isStdoutTruncated) return false
  const [root, admin, common] = result.stdout.trimEnd().split('\n')
  return !!(root && admin && common && admin !== common &&
    [admin, common].some(path => !path.startsWith(root + '/')))
}

export function worktreeFailure(backend: string, diagnostic: string): Run {
  return {
    answer: '',
    usage: { input: 0, cached: 0, output: 0 },
    failure: `${backend} could not set up the requested worktree.${diagnostic.trim() ? ` ${short(diagnostic.trim())}` : ''}`,
    stopped: false,
  }
}

// Where Codex made a thread's worktree, and from which commit: the first line
// of the thread's rollout, its session_meta, records both.
export async function worktreeOf(
  $: EngineInterface,
  thread: string,
): Promise<{ worktreePath: string; repo?: string; base?: string } | undefined> {
  const config = await $.env.get('CODEX_HOME') || `${await $.env.get('HOME')}/.codex`
  const found = await $.process.run(['find', `${config}/sessions`, '-name', `rollout-*${thread}.jsonl`])
  const file = found.stdout.split('\n')[0]?.trim()
  if (!file) return undefined
  const head = await $.process.run(['head', '-n', '1', file])
  const meta = JSON.parse(head.stdout).payload as { cwd?: string; git?: { commit_hash?: string } }
  if (!meta.cwd) return undefined
  // Keep the resume directory even if Git metadata is not yet available.
  if (!meta.git?.commit_hash) return { worktreePath: meta.cwd }
  const common = await $.process.run(['git', '-C', meta.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (common.exitCode !== 0) return { worktreePath: meta.cwd }
  return { worktreePath: meta.cwd, repo: common.stdout.trim().replace(/\/\.git\/?$/, ''), base: meta.git.commit_hash }
}

// As a native worktree agent's: a worktree the run left as it found it (no
// changed or untracked files, no new commits) is removed; one with changes is
// kept, and the report says where. Returns that note, or '' once removed.
export async function settleWorktree($: EngineInterface, agent: CodexAgent): Promise<string> {
  const { worktreePath: path, repo, base } = agent
  if (!path || !repo) return ''
  const status = await $.process.run(['git', '-C', path, 'status', '--porcelain', '--ignored'])
  if (status.exitCode !== 0 || status.isStdoutTruncated) return `\n\nWorktree kept: ${path}`
  const head = (await $.process.run(['git', '-C', path, 'rev-parse', 'HEAD'])).stdout.trim()
  if (!status.stdout.trim() && head === base) {
    const removed = await $.process.run(['git', '-C', repo, 'worktree', 'remove', path])
    if (removed.exitCode === 0) {
      // Codex exec nests each worktree in a directory of its own.
      if (backendOf(agent) === 'codex' && !agent.manualWorktree)
        await $.process.run(['rmdir', path.replace(/\/[^/]+\/?$/, '')]).catch(() => undefined)
      return ''
    }
  }
  return `\n\nWorktree kept with changes: ${path}`
}

export async function observeEngineWorktree($: EngineInterface, agentId: string, agent: CodexAgent) {
  // The engine creates the checkout after agent.spawn and sets the
  // worker's cwd when dispatching its steps.
  const cwd = await $.session.cwd()
  if (cwd !== agent.cwd && cwd !== agent.workflowSpawnCwd) {
    const head = await $.process.run(['git', '-C', cwd, 'rev-parse', 'HEAD']).catch(() => undefined)
    agent.engineWorktree = cwd
    agent.base = head?.exitCode === 0 ? head.stdout.trim() : undefined
    await remember($, agentId, agent)
  }
}

export async function createManualWorktree($: EngineInterface, agentId: string, agent: CodexAgent, selected: Backend): Promise<Run | undefined> {
  const top = await $.process.run(['git', '-C', agent.cwd ?? '.', 'rev-parse', '--show-toplevel'])
  if (top.exitCode !== 0) return worktreeFailure(label(agent), top.stderr)
  const head = await $.process.run(['git', '-C', agent.cwd ?? '.', 'rev-parse', 'HEAD'])
  if (head.exitCode !== 0) return worktreeFailure(label(agent), head.stderr)
  const repo = top.stdout.trim()
  const exclude = await $.process.run(['git', '-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'])
  if (exclude.exitCode !== 0 || !exclude.stdout.trim()) return worktreeFailure(label(agent), exclude.stderr)
  const ignored = await $.process.run(['sh', '-c', 'set -eu\nmkdir -p "$(dirname "$1")"\nif ! grep -qxF "$2" "$1" 2>/dev/null; then printf "\\n%s\\n" "$2" >> "$1"; fi',
    'worker-bridge-worktree', exclude.stdout.trim(), `/.claude/worktrees/${selected}-*/`])
  if (ignored.exitCode !== 0) return worktreeFailure(label(agent), ignored.stderr)
  const path = `${repo}/.claude/worktrees/${selected}-${agentId.replace(/[^\w-]/g, '_')}`
  const made = await $.process.run(['git', '-C', repo, 'worktree', 'add', '--detach', path, head.stdout.trim()])
  if (made.exitCode !== 0) return worktreeFailure(label(agent), made.stderr)
  Object.assign(agent, { worktreePath: path, repo, base: head.stdout.trim(), manualWorktree: true })
  await remember($, agentId, agent)
}

export async function restoreWorktree($: EngineInterface, agent: CodexAgent, bridgeWorktree: boolean | undefined): Promise<Run | undefined> {
  if (agent.engineWorktree && agent.thread && !(await $.fs.exists(agent.engineWorktree).catch(() => false))) {
    if (!agent.base || !agent.cwd)
      return worktreeFailure(label(agent), 'The previous worktree directory is unavailable.')
    const made = await $.process.run(['git', '-C', agent.cwd, 'worktree', 'add', '--detach', agent.engineWorktree, agent.base])
    if (made.exitCode !== 0) return worktreeFailure(label(agent), made.stderr)
  }
  if (bridgeWorktree && (agent.thread || agent.manualWorktree) && agent.worktreePath && agent.repo && agent.base &&
      !(await $.fs.exists(agent.worktreePath).catch(() => false))) {
    const made = await $.process.run(['git', '-C', agent.repo, 'worktree', 'add', '--detach', agent.worktreePath, agent.base])
    if (made.exitCode !== 0) return worktreeFailure(label(agent), made.stderr)
  }
}
