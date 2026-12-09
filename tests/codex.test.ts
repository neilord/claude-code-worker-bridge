import { expect, test, mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const STREAM = (thread: string, answer: string) =>
  [
    { type: 'thread.started', thread_id: thread },
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { type: 'agent_message', text: answer } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } },
  ]
    .map(x => JSON.stringify(x))
    .join('\n') + '\n'

const MODELS = JSON.stringify({
  models: [
    { slug: 'gpt-6-luna', visibility: 'list' },
    { slug: 'gpt-5.6-luna', visibility: 'list' },
    { slug: 'gpt-7-luna', visibility: 'hide' },
    { slug: 'gpt-6.1-sol', visibility: 'list' },
  ],
})

type Row = { role: 'user' | 'assistant'; text: string; meta?: true }

// The host beneath the plugin: a store, the models cache, a transcript and a
// fake codex that answers from STREAM and records each argv. As in the engine,
// meta messages (reminders, nudges) are in the API form but not in the rows.
function host(on: On, transcript: Row[], exists: (path: string) => boolean = () => false, spawn?: (e: any) => AsyncGenerator<any, any>, starting?: () => void) {
  mock.clock(on)
  const store = new Map<string, unknown>()
  const runs: { argv: readonly string[]; input?: string; cwd?: string }[] = []
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', ($, e) => (store.set(e.key, e.value), { value: undefined }) as never)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }) as never)
  on('fs.read', () => ({ value: MODELS }) as never)
  on('fs.write', () => ({ value: undefined }) as never)
  on('fs.exists', ($, e) => ({ value: exists(e.path) }) as never)
  on('session.messages', ($, e) =>
    (e.as === 'api'
      ? { value: transcript.map(m => ({ role: m.role, content: [{ type: 'text', text: m.text }] })) }
      : { value: transcript.filter(m => !m.meta).map(m => ({ role: m.role, text: m.text, toolUses: [] })) }) as never,
  )
  on('agent.spawn', ($, e) => { starting?.(); return { model: 'inherit', agentId: 'agent-1' } })
  on('process.spawn', async function* ($, e) {
    if (spawn) return yield* spawn(e)
    runs.push({ argv: e.argv, input: e.input, cwd: e.cwd })
    yield { stream: 'stdout' as const, text: STREAM('thread-9', `answer ${runs.length}`) }
    return { value: { code: 0, signal: null } } as never
  })
  return { store, runs }
}

async function step($: Engine, index: number) {
  const stream = $.turn.step({ turnId: 'turn-1', index, model: 'claude', messageCount: 1, agentId: 'agent-1' })
  const chunks: unknown[] = []
  while (true) {
    const s = await stream.next()
    if (s.done) return { chunks, result: s.value }
    chunks.push(s.value)
  }
}

test('a codex:* subagent step is answered by codex exec on the newest family model', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  const { runs } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Count the files.' } as never)

  const { result } = await step($, 0)

  expect(result.answer).toBe('answer 1')
  expect(result.toolUses).toEqual([])
  expect(result.usage?.model).toBe('gpt-6-luna')
  expect(runs[0]?.argv[1]).toBe('exec')
  expect(runs[0]?.argv).toContain('gpt-6-luna')
  expect(runs[0]?.input).toBe('Count the files.')
})

test('the initial Agent prompt reaches the worker when the engine hides it from transcript rows', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: '<system-reminder>Environment</system-reminder>', meta: true }])
  await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Reply with smoke-ok.' } as never)

  await step($, 0)
  await step($, 1)

  expect(runs.map(run => run.input)).toEqual(['Reply with smoke-ok.'])
})

test("codex's work streams live as thinking, ahead of the answer", async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Count the files.' } as never)

  const { chunks } = await step($, 0)

  expect(chunks).toEqual([
    { kind: 'thinking', index: 0, text: '$ ls (exit ?)\n' },
    { kind: 'thinking', index: 0, text: 'answer 1\n' },
    { kind: 'text', index: 1, text: 'answer 1' },
    expect.objectContaining({ kind: 'stop', stopReason: 'end_turn' }),
  ])
})

test('a later message to the same subagent resumes its codex thread', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  const { runs } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Count the files.' } as never)
  await step($, 0)

  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Now list them.' })
  const { result } = await step($, 0)

  expect(result.answer).toBe('answer 2')
  expect(runs[1]?.argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1]?.argv).toContain('thread-9')
  expect(runs[1]?.input).toBe('Now list them.')
})

test('the model comes from the refreshed catalog, not a stale cache, and a resume moves to it too', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  const { runs } = host(on, transcript)
  let catalog = { exitCode: 0, stdout: JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list' }] }) }
  const asked: string[] = []
  on('process.run', ($, e) => (asked.push(e.argv.slice(1).join(' ')), { value: { ...catalog, stderr: '' } }) as never)
  const spawned = await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Count the files.' } as never)
  expect(spawned.model).toBe('gpt-6.2-sol')
  await step($, 0)
  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Now list them.' })
  await step($, 1)
  expect(asked).toEqual(['debug models', 'debug models', 'debug models'])
  expect(runs.map(r => r.argv[r.argv.indexOf('-m') + 1])).toEqual(['gpt-6.2-sol', 'gpt-6.2-sol'])

  // Without the CLI's answer, the cache as it stands.
  catalog = { exitCode: 1, stdout: '' }
  transcript.push({ role: 'assistant', text: 'answer 2' }, { role: 'user', text: 'And sort them.' })
  await step($, 2)
  expect(runs[2]?.argv).toContain('gpt-6.1-sol')
})

test('a resumed Codex thread retains its spawn permission mode', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Edit a.txt.' }]
  const { runs } = host(on, transcript)
  for (const permissionMode of ['default', 'plan', 'bypassPermissions']) {
    transcript.splice(1)
    await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Edit a.txt.', permissionMode } as never)
    await step($, 0)
    transcript.push({ role: 'assistant', text: 'done' }, { role: 'user', text: 'Edit b.txt too.' })
    await step($, 1)
  }
  const resumes = runs.filter(r => r.argv[2] === 'resume')
  expect(resumes.length).toBe(3)
  expect(resumes[0]?.argv).toContain('sandbox_mode="workspace-write"')
  expect(resumes[1]?.argv).toContain('sandbox_mode="read-only"')
  expect(resumes[2]?.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
})

// A git and a Codex sessions dir for a `worktree` agent: the rollout names the
// worktree Codex made, `dirty` says whether the run left changes in it.
const WT = '/home/me/.codex/worktrees/ab12/repo'

function worktreeHost(on: On, state: { dirty: boolean; exists: boolean }, missingBase = false) {
  const git: string[] = []
  on('process.run', ($, e) => {
    const a = e.argv
    const out = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '' } }) as never
    if (a[0] === 'find') return out('/home/me/.codex/sessions/2026/10/10/rollout-x-thread-9.jsonl\n')
    if (a[0] === 'head')
      return out(JSON.stringify({ type: 'session_meta', payload: { cwd: WT, ...(missingBase ? {} : { git: { commit_hash: 'base1' } }) } }) + '\n')
    if (a[0] === 'rmdir') return (git.push(a.join(' ')), out(''))
    if (a.includes('--git-common-dir')) return out('/src/repo/.git\n')
    if (a.includes('status')) return out(state.dirty ? '?? NEW.md\n' : '')
    if (a.includes('HEAD')) return out('base1\n')
    if (a.includes('worktree')) {
      git.push(a.join(' '))
      state.exists = a.includes('add')
      return out('')
    }
    return out('', 1)
  })
  // The Agent call as the engine gets it; the test then spawns under its id.
  const calls: any[] = []
  on('tool.call', ($, e) => (calls.push(e), { result: { text: 'launched' } }) as never)
  return { git, calls }
}

test('worktree isolation: an unchanged worktree is removed, a changed one kept and named, a follow-up resumes inside it', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look around.' }]
  const state = { dirty: false, exists: true }
  const { runs } = host(on, transcript, path => path === WT && state.exists)
  const { git, calls } = worktreeHost(on, state)
  await $.tool.call({ tool: 'Agent', subagent_type: 'codex:luna', description: 'd', prompt: 'Look around.', isolation: 'worktree' } as never)
  // Codex makes the worktree itself: the engine is not asked for one.
  expect(calls[0]?.isolation).toBeUndefined()
  await $.agent.spawn({ tool_use_id: calls[0]?.tool_use_id, subagentType: 'codex:luna', prompt: 'Look around.' } as never)

  const first = await step($, 0)
  expect(runs[0]?.argv).toContain('--worktree')
  expect(first.result.answer).toBe('answer 1')
  expect(git).toEqual([`git -C /src/repo worktree remove ${WT}`, 'rmdir /home/me/.codex/worktrees/ab12'])

  // A follow-up makes the worktree again, at the same path and commit, and runs there.
  state.dirty = true
  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Now add NEW.md.' })
  const second = await step($, 1)
  expect(git[2]).toBe(`git -C /src/repo worktree add --detach ${WT} base1`)
  expect(runs[1]?.argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1]?.argv).not.toContain('--worktree')
  expect(runs[1]?.cwd).toBe(WT)
  expect(second.result.answer).toBe(`answer 2\n\nWorktree kept with changes: ${WT}`)
  expect(git.length).toBe(3)
})

test('other subagents reach the model as usual', async ($, on) => {
  host(on, [])
  on('turn.step', async function* ($, e) {
    yield { kind: 'text' as const, index: 0, text: 'claude' }
    return { turnId: e.turnId, index: e.index, answer: 'claude', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('agent.list', () => ({ value: [] }) as never)
  const { result } = await step($, 0)
  expect(result.answer).toBe('claude')
})

test('when the session asks for SubagentHandback the answer goes through it, nudges never reach codex', async ($, on) => {
  const transcript: Row[] = [
    { role: 'user', text: 'Count the files.' },
    { role: 'user', text: '<system-reminder>\nCall SubagentHandback({message: <report>}) when done.\n</system-reminder>', meta: true },
  ]
  const { runs } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Count the files.' } as never)

  const first = await step($, 0)
  expect(runs[0]?.input).toBe('Count the files.')
  expect(first.result.stopReason).toBe('tool_use')
  expect(first.result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'answer 1' } }])

  // The engine nudges again: the same answer is handed back, codex not rerun.
  transcript.push({ role: 'assistant', text: '' }, { role: 'user', text: '[handback-send-enforce] Your report has not been delivered. Call SubagentHandback({message: <report>}) now.', meta: true })
  const again = await step($, 1)
  expect(runs.length).toBe(1)
  expect(again.result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'answer 1' } }])
  await expect(step($, 2)).rejects.toThrow('no implementation for turn.step')
  expect(runs.length).toBe(1)
})

test('Codex uses the workspace sandbox by default and reserves full access for explicit bypass', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Write ~/x.txt.' }]
  const { runs } = host(on, transcript)
  const BYPASS = '--dangerously-bypass-approvals-and-sandbox'
  for (const permissionMode of ['auto', 'bypassPermissions', 'default', 'acceptEdits', 'plan', undefined]) {
    await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Write ~/x.txt.', permissionMode } as never)
    await step($, 0)
  }
  expect(runs.length).toBe(6)
  expect(runs.map(r => r.argv.find(a => a === BYPASS || a.startsWith('sandbox_mode=')))).toEqual([
    'sandbox_mode="workspace-write"', BYPASS, 'sandbox_mode="workspace-write"',
    'sandbox_mode="workspace-write"', 'sandbox_mode="read-only"', 'sandbox_mode="workspace-write"',
  ])
  expect(runs.filter(r => r.argv.includes('approval_policy="never"'))).toHaveLength(5)
})

test('with the hand-back request hidden from every message, the tool or a re-ask still routes the report through SubagentHandback', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  const { runs } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Count the files.' } as never)
  const first = await step($, 0)
  expect(first.result.stopReason).toBe('end_turn')

  // The engine asks again with a nudge no message shows: nothing new for codex.
  transcript.push({ role: 'assistant', text: 'answer 1' })
  const again = await step($, 1)
  expect(runs.length).toBe(1)
  expect(again.result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'answer 1' } }])
})

test('a session offering the SubagentHandback tool gets the report through it on the first step', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'Count the files.' }])
  on('tool.list', () => ({ value: [{ name: 'SubagentHandback', description: '', mcp: false }] }) as never)
  await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Count the files.' } as never)
  const { result } = await step($, 0)
  expect(runs.length).toBe(1)
  expect(result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'answer 1' } }])
})

test('an interrupted worktree run stores its thread and directory before yielding, then resumes there', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Long command.' }]
  const runs: any[] = []
  const { store } = host(on, transcript, path => path === WT, async function* (e) {
    runs.push(e)
    if (runs.length === 1) {
      yield { stream: 'stdout' as const, text: JSON.stringify({ type: 'thread.started', thread_id: 'thread-9' }) + '\n' + JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'sleep 745' } }) + '\n' }
      throw new Error('interrupted child read')
    }
    yield { stream: 'stdout' as const, text: STREAM('thread-9', 'memory retained') }
    return { value: { code: 0, signal: null } } as never
  })
  const { calls, git } = worktreeHost(on, { dirty: false, exists: true })
  await $.tool.call({ tool: 'Agent', subagent_type: 'codex:luna', description: 'd', prompt: 'Long command.', isolation: 'worktree' } as never)
  await $.agent.spawn({ tool_use_id: calls[0]?.tool_use_id, subagentType: 'codex:luna', cwd: '/src/repo', prompt: 'Long command.' } as never)
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, model: 'claude', messageCount: 1, agentId: 'agent-1' })
  expect((await stream.next()).value).toEqual({ kind: 'thinking', index: 0, text: '$ sleep 745 (running)\n' })
  expect(store.get('agent:agent-1')).toEqual(expect.objectContaining({ thread: 'thread-9', worktreePath: WT, cwd: '/src/repo' }))
  while (!(await stream.next()).done) {}
  expect(git.length).toBe(0)
  transcript.push({ role: 'assistant', text: 'stopped' }, { role: 'user', text: 'Recall the prior task.' })
  const resumed = await step($, 1)
  expect(runs[1].argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1].argv).toContain('thread-9')
  expect(runs[1].cwd).toBe(WT)
  expect(runs[1].argv).not.toContain('--worktree')
  expect(resumed.result.answer).toBe('memory retained')
})


test('a first turn racing agent.spawn waits for its model, sandbox and directory', async ($, on) => {
  let racing: ReturnType<typeof step> | undefined
  const { runs } = host(on, [{ role: 'user', text: 'Look around.' }], () => false, undefined, () => { racing = step($, 0) })
  await $.agent.spawn({ subagentType: 'codex:astra', prompt: 'Look around.', cwd: '/scratch/repo', permissionMode: 'bypassPermissions' } as never)
  await racing
  expect(runs[0]?.argv).toContain('gpt-6-astra')
  expect(runs[0]?.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(runs[0]?.cwd).toBe('/scratch/repo')
})

test('a thread retains its initial session directory when a later default directory changes', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Remember this location.' }]
  const { runs, store } = host(on, transcript)
  let cwd = '/scratch/initial'
  on('session.cwd', () => ({ value: cwd }) as never)
  await $.agent.spawn({ subagentType: 'codex:luna', prompt: 'Remember this location.' } as never)
  await step($, 0)
  expect(store.get('agent:agent-1')).toEqual(expect.objectContaining({ cwd: '/scratch/initial', thread: 'thread-9' }))
  cwd = '/scratch/other'
  transcript.push({ role: 'assistant', text: 'done' }, { role: 'user', text: 'Continue here.' })
  await step($, 1)
  expect(runs.map(r => r.cwd)).toEqual(['/scratch/initial', '/scratch/initial'])
})


test('a worktree directory is persisted even before rollout Git metadata is available', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look around.' }]
  const { runs, store } = host(on, transcript, path => path === WT)
  const { calls } = worktreeHost(on, { dirty: true, exists: true }, true)
  await $.tool.call({ tool: 'Agent', subagent_type: 'codex:luna', description: 'd', prompt: 'Look around.', isolation: 'worktree' } as never)
  await $.agent.spawn({ tool_use_id: calls[0]?.tool_use_id, subagentType: 'codex:luna', prompt: 'Look around.' } as never)
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, model: 'claude', messageCount: 1, agentId: 'agent-1' })
  await stream.next()
  expect(store.get('agent:agent-1')).toEqual(expect.objectContaining({ thread: 'thread-9', worktreePath: WT }))
  await stream.return(undefined as never)
  transcript.push({ role: 'assistant', text: 'stopped' }, { role: 'user', text: 'Continue.' })
  await step($, 1)
  expect(runs[1]?.argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1]?.cwd).toBe(WT)
})


test('same-step follow-ups resume the new thread inside its worktree and settle only at the end', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look around.' }]
  const state = { dirty: false, exists: true }, runs: any[] = []
  let git: string[] = []
  host(on, transcript, path => path === WT && state.exists, async function* (e) {
    runs.push(e)
    if (runs.length === 1) {
      await $.session.receive({ agentId: 'agent-1', origin: { kind: 'coordinator' }, text: 'Make a change.' })
    } else {
      // An unchanged first run must not remove the worktree before this resume.
      expect(git.length).toBe(0)
      state.dirty = true
    }
    yield { stream: 'stdout' as const, text: STREAM('thread-9', `answer ${runs.length}`) }
    return { value: { code: 0, signal: null } } as never
  })
  on('session.receive', ($, e) => ({ text: e.text }))
  const wt = worktreeHost(on, state); git = wt.git
  await $.tool.call({ tool: 'Agent', subagent_type: 'codex:luna', description: 'd', prompt: 'Look around.', isolation: 'worktree', effort: 'low' } as never)
  await $.agent.spawn({ tool_use_id: wt.calls[0]?.tool_use_id, subagentType: 'codex:luna', prompt: 'Look around.', cwd: '/src/repo', permissionMode: 'bypassPermissions' } as never)
  const { result } = await step($, 0)
  expect(runs.length).toBe(2)
  expect(runs[0].argv).toContain('--worktree')
  expect(runs[1].argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1].argv).toContain('thread-9')
  expect(runs[1].argv).toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(runs[1].argv).toContain('model_reasoning_effort="low"')
  expect(runs[1].argv).not.toContain('--worktree')
  expect(runs[1].cwd).toBe(WT)
  expect(result.answer).toBe(`answer 1\n\n---\n\n**Follow-up:** Make a change.\n\nanswer 2\n\nWorktree kept with changes: ${WT}`)
  expect(result.usage).toEqual(expect.objectContaining({ input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 14 }))
  expect(git.length).toBe(0)
})

test("the Agent tool's description gains the worker routing, after the engine's own text", async ($, on) => {
  on('tool.describe', ($, e) => ({ description: e.description }))
  const agent = await $.tool.describe({ tool: 'Agent', description: 'Launch a new agent.', provider: { plugin: 'engine', tier: 'core' } } as never)
  const bash = await $.tool.describe({ tool: 'Bash', description: 'Run a command.', provider: { plugin: 'engine', tier: 'core' } } as never)

  expect(agent.description.startsWith('Launch a new agent.\n\n## Choosing a worker')).toBe(true)
  expect(agent.description).toContain('`codex:sol` handles general implementation and review')
  expect(bash.description).toBe('Run a command.')
})
