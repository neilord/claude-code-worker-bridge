import { CLI_SUPPORT, VERSION } from '../hooks/bridge/families'
import { expect, test, mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { EngineInterface, EventOf, Hook, Next, On, PluginOptions, ToolDescribeInput, ToolDescribeResult } from 'claude-code'
import { registerBridge } from '../hooks/bridge/index'
import { hasWorkerHeader, REVIEW_SCHEMA, workerPrompt } from '../hooks/bridge/schema'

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

test('worker headers accept a BOM and whitespace before and between headers', () => {
  const schema = { type: 'object', properties: {} }
  const brief = `\ufeff\n  Worker review: adversarial\n\n  Worker output schema: ${JSON.stringify(schema)}\n\n  Check the diff.`
  expect(hasWorkerHeader(brief)).toBe(true)
  expect(workerPrompt('codex', brief)).toMatchObject({ prompt: 'Check the diff.', review: 'adversarial', originalSchema: schema })
  const schemaOnly = `\ufeff\n  Worker output schema: ${JSON.stringify(schema)}\n  Return JSON.`
  expect(hasWorkerHeader(schemaOnly)).toBe(true)
  expect(workerPrompt('codex', schemaOnly)).toMatchObject({ prompt: 'Return JSON.', originalSchema: schema })
  expect(workerPrompt('codex', '  plain prompt')).toEqual({ prompt: '  plain prompt' })
})

type Row = { role: 'user' | 'assistant'; text: string; meta?: true }
type Processes = { run?: (e: EventOf['process.run']) => Awaited<ReturnType<Hook<'process.run'>>> | undefined }

// The host beneath the plugin: a store, the models cache, a transcript and a
// fake codex that answers from STREAM and records each argv. As in the engine,
// meta messages (reminders, nudges) are in the API form but not in the rows.
function host(on: On, transcript: Row[] | null, exists: (path: string) => boolean = () => false, spawn?: (e: any) => AsyncGenerator<any, any>, starting?: () => void, cwd = () => '/src/repo', checkTranscript = () => {}) {
  mock.clock(on)
  const store = new Map<string, unknown>()
  const runs: { argv: readonly string[]; input?: string; cwd?: string }[] = []
  const writes = new Map<string, string>()
  const spawnPrompts: string[] = []
  const processes: Processes = {}
  const modelCache: { contents?: string } = { contents: MODELS }
  const env: Record<string, string | undefined> = { HOME: '/home/me' }
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', ($, e) => (store.set(e.key, e.value), { value: undefined }) as never)
  on('env.get', ($, e) => ({ value: env[e.name] }) as never)
  on('session.cwd', () => ({ value: cwd() }) as never)
  on('fs.read', () => modelCache.contents === undefined ? { deny: 'No cached catalog' } : { value: modelCache.contents })
  on('fs.write', ($, e) => (writes.set(e.path, e.text), { value: undefined }) as never)
  on('fs.exists', ($, e) => ({ value: exists(e.path) }) as never)
  on('process.run', ($, e, next) => {
    if (e.argv[3] === 'worker-bridge-path') return { value: { exitCode: 0, stdout: `${e.argv[5]}\0`, stderr: '' } } as never
    return processes.run?.(e) ?? next(e)
  })
  on('session.messages', ($, e) => {
    checkTranscript()
    if (!transcript) return { deny: 'Workflow conversations are private to the loop' }
    return (e.as === 'api'
      ? { value: transcript.map(m => ({ role: m.role, content: [{ type: 'text', text: m.text }] })) }
      : { value: transcript.filter(m => !m.meta).map(m => ({ role: m.role, text: m.text, toolUses: [] })) }) as never
  })
  on('agent.spawn', ($, e) => {
    spawnPrompts.push(e.prompt)
    starting?.()
    return { model: 'inherit', agentId: 'agent-1' }
  })
  on('process.spawn', async function* ($, e) {
    if (spawn) return yield* spawn(e)
    runs.push({ argv: e.argv, input: e.input, cwd: e.cwd })
    yield { stream: 'stdout' as const, text: STREAM('thread-9', `answer ${runs.length}`) }
    return { value: { code: 0, signal: null } } as never
  })
  return { store, runs, writes, spawnPrompts, env, processes, modelCache }
}

async function step($: Engine, index: number, turnId = 'turn-1') {
  const stream = $.turn.step({ turnId, index, model: 'claude', messageCount: 1, agentId: 'agent-1' })
  const chunks: unknown[] = []
  while (true) {
    const s = await stream.next()
    if (s.done) return { chunks, result: s.value }
    chunks.push(s.value)
  }
}

test('a codex:* subagent step is answered by codex exec on the newest family model', { options: { luna: true } }, async ($, on) => {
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
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Reply with smoke-ok.' } as never)

  await step($, 0)
  await step($, 1)

  expect(runs.map(run => run.input)).toEqual(['Reply with smoke-ok.'])
})

test("codex's work streams live as thinking, ahead of the answer", async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Count the files.' } as never)

  const { chunks } = await step($, 0)

  expect(chunks).toEqual([
    { kind: 'thinking', index: 0, text: '$ ls (exit ?)\n' },
    { kind: 'thinking', index: 0, text: 'answer 1\n' },
    { kind: 'text', index: 1, text: 'answer 1' },
    expect.objectContaining({ kind: 'stop', stopReason: 'end_turn' }),
  ])
})

test('a later message to the same subagent resumes its codex thread', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Remember the word tangerine.' }]
  const { runs, store } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: transcript[0]!.text, permissionMode: 'auto' } as never)
  await step($, 0)

  // Core announces the resume as a spawn with the original id, then restarts
  // the step index. The coordinator delivery is a meta row in its transcript.
  await $.agent.spawn({
    subagentType: 'codex:sol', prompt: 'What word did I ask you to remember?',
    resume: { agentId: 'agent-1' }, permissionMode: 'auto',
  } as never)
  expect(store.get('agent:agent-1')).toEqual(expect.objectContaining({ thread: 'thread-9', permissionMode: 'auto' }))
  transcript.push({ role: 'assistant', text: 'answer 1' }, {
    role: 'user', meta: true,
    text: 'The coordinator sent a message while you were working:\nWhat word did I ask you to remember?\n\nAddress this before completing your current task.',
  })
  const { result } = await step($, 0, 'turn-2')

  expect(result.answer).toBe('answer 2')
  expect(runs[1]?.argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1]?.argv).toContain('thread-9')
  expect(runs[1]?.input).toBe('What word did I ask you to remember?')
})

test('the model comes from the refreshed catalog, not a stale cache, and a resume moves to it too', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  const { runs, processes } = host(on, transcript)
  let catalog = { exitCode: 0, stdout: JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list' }] }) }
  const asked: string[] = []
  processes.run = e => {
    if (e.argv[1] !== 'debug') return
    asked.push(e.argv.slice(1).join(' '))
    return { value: { ...catalog, stderr: '' } } as never
  }
  const spawned = await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Count the files.' } as never)
  expect(spawned.model).toBe('gpt-6.2-sol')
  await step($, 0)
  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Now list them.' })
  await step($, 1)
  expect(asked.filter(command => command === 'debug models')).toHaveLength(3)
  expect(runs.map(r => r.argv[r.argv.indexOf('-m') + 1])).toEqual(['gpt-6.2-sol', 'gpt-6.2-sol'])

  // Without the CLI's answer, the cache as it stands.
  catalog = { exitCode: 1, stdout: '' }
  transcript.push({ role: 'assistant', text: 'answer 2' }, { role: 'user', text: 'And sort them.' })
  await step($, 2)
  expect(runs[2]?.argv).toContain('gpt-6.1-sol')
})

test('a resumed Codex thread retains its spawn permission mode', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Edit a.txt.' }]
  const { runs } = host(on, transcript)
  for (const permissionMode of ['default', 'plan', 'bypassPermissions', 'auto']) {
    transcript.splice(1)
    await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Edit a.txt.', permissionMode } as never)
    await step($, 0)
    transcript.push({ role: 'assistant', text: 'done' }, { role: 'user', text: 'Edit b.txt too.' })
    await step($, 1)
  }
  const resumes = runs.filter(r => r.argv[2] === 'resume')
  expect(resumes.length).toBe(4)
  expect(resumes[0]?.argv).toContain('sandbox_mode="workspace-write"')
  expect(resumes[1]?.argv).toContain('sandbox_mode="read-only"')
  expect(resumes[2]?.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(resumes[3]?.argv).toContain('sandbox_workspace_write.network_access=true')
})

// A git and a Codex sessions dir for a `worktree` agent: the rollout names the
// worktree Codex made, `dirty` says whether the run left changes in it.
const WT = '/home/me/.codex/worktrees/ab12/repo'

function worktreeHost(processes: Processes, state: { dirty: boolean; exists: boolean }, missingBase = false, permissionMode = 'default') {
  const git: string[] = []
  processes.run = e => {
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
  }
  const spawn = ($: Engine, prompt: string) => $.agent.spawn({
    subagentType: 'codex:sol', prompt, cwd: '/src/repo', permissionMode,
    isolation: 'worktree', workflow: WORKFLOW,
  } as never)
  return { git, spawn }
}

test('worktree isolation: an unchanged worktree is removed, a changed one kept and named, a follow-up resumes inside it', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look around.' }]
  const state = { dirty: false, exists: true }
  const { runs, processes } = host(on, transcript, path => path === WT && state.exists)
  const { git, spawn } = worktreeHost(processes, state)
  await spawn($, 'Look around.')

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

test('Agent passes reviewed input unchanged and resumes in the engine worktree', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const worktree = '/src/repo/.claude/worktrees/agent-fixture'
  const transcript: Row[] = [{ role: 'user', text: 'Write a marker.' }]
  let cwd = '/src/repo'
  let exists = true
  const { runs, store, processes } = host(on, transcript, path => path === worktree && exists, undefined, undefined, () => cwd)
  const git: string[][] = []
  processes.run = e => {
    if (e.argv[0] === 'git') git.push([...e.argv])
    return { value: { exitCode: 0, stdout: e.argv[0] === 'git' ? 'base1\n' : MODELS, stderr: '' } } as never
  }
  const input = {
    tool: 'Agent', subagent_type: 'codex:sol', description: 'Write marker',
    prompt: 'Write a marker.', isolation: 'worktree', model: 'haiku', effort: 'low',
  }
  let receive!: (call: typeof input & { tool_use_id: string }) => void
  let release!: () => void
  const received = new Promise<typeof input & { tool_use_id: string }>(resolve => { receive = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  on('tool.call', { tool: 'Agent' }, async ($, e) => {
    receive(e as never)
    await released
    return { result: { text: 'launched' } } as never
  })
  const calling = $.tool.call(input as never)
  try {
    const call = await received
    expect(call).toEqual(expect.objectContaining(input))
    await $.agent.spawn({
      tool_use_id: call.tool_use_id, subagentType: input.subagent_type, prompt: input.prompt,
      model: input.model, permissionMode: 'auto',
    } as never)
  } finally {
    release()
    await calling
  }
  cwd = worktree
  expect((await step($, 0)).result.answer).toContain(worktree)
  expect(store.get('agent:agent-1')).toEqual(expect.objectContaining({ engineWorktree: worktree }))
  cwd = '/src/repo'
  await $.agent.spawn({
    subagentType: input.subagent_type, prompt: 'Read it back.', resume: { agentId: 'agent-1' },
  } as never)
  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Read it back.' })
  await step($, 0, 'turn-2')

  expect(runs.map(run => run.cwd)).toEqual([worktree, worktree])
  expect(runs[0]?.argv).not.toContain('--worktree')
  expect(runs[1]?.argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1]?.argv).toContain('thread-9')
  expect(runs[1]?.argv).toContain('model_reasoning_effort="low"')
  expect(git).toEqual([['git', '-C', worktree, 'rev-parse', 'HEAD']])

  exists = false
  transcript.push({ role: 'assistant', text: 'answer 2' }, { role: 'user', text: 'Check the base commit.' })
  await step($, 0, 'turn-3')
  expect(runs[2]?.cwd).toBe(worktree)
  expect(git[1]).toEqual(['git', '-C', '/src/repo', 'worktree', 'add', '--detach', worktree, 'base1'])
})

test('other subagents reach the model as usual', async ($, on) => {
  mock.clock(on)
  on('turn.step', async function* ($, e) {
    yield { kind: 'text' as const, index: 0, text: 'claude' }
    return { turnId: e.turnId, index: e.index, answer: 'claude', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('agent.list', () => ({ value: [{ id: 'agent-1', type: 'general-purpose', name: 'native', status: 'running' }] }) as never)
  on('store.get', () => { throw new Error('store unavailable') })
  const { result } = await step($, 0)
  expect(result.answer).toBe('claude')
})

for (const [name, agentId] of [['main loop', undefined], ['native subagent', 'native-1']] as const) {
  test(`${name} propagates downstream step errors without replaying text`, async ($, on) => {
    mock.clock(on)
    on('agent.list', () => ({ value: [{ id: 'native-1', type: 'general-purpose', name: 'native', status: 'running' }] }) as never)
    on('turn.step', async function* () {
      yield { kind: 'text', index: 0, text: 'partial' }
      throw new Error('API overloaded 529')
    })
    const stream = $.turn.step({ turnId: 'error-turn', index: 0, model: 'claude', messageCount: 1, agentId })
    const chunks: unknown[] = []
    let error: unknown
    try {
      for await (const chunk of stream) chunks.push(chunk)
    } catch (caught) {
      error = caught
    }
    // The harness wraps the fixture's throw as a HooksError.
    expect(String(error)).toContain('HooksError')
    expect(chunks).toEqual([{ kind: 'text', index: 0, text: 'partial' }])
  })
}

test('an owned agent fails closed when its stored state is unavailable', async ($, on) => {
  mock.clock(on)
  on('agent.list', () => ({ value: [{ id: 'agent-1', type: 'codex:sol', name: 'worker', status: 'running' }] }) as never)
  on('store.get', () => { throw new Error('store unavailable') })
  const { result } = await step($, 0)
  expect(result.answer).toContain('Codex worker bridge failed: no implementation for store.get')
})

test('when the session asks for SubagentHandback the answer goes through it, nudges never reach codex', async ($, on) => {
  const transcript: Row[] = [
    { role: 'user', text: 'Count the files.' },
    { role: 'user', text: '<system-reminder>\nCall SubagentHandback({message: <report>}) when done.\n</system-reminder>', meta: true },
  ]
  const { runs } = host(on, transcript)
  let claudeCalls = 0
  on('turn.step', async function* ($, e) {
    claudeCalls++
    return { turnId: e.turnId, index: e.index, answer: 'CORE', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Count the files.' } as never)

  const first = await step($, 0)
  expect(runs[0]?.input).toBe('Count the files.')
  expect(first.result.stopReason).toBe('tool_use')
  expect(first.result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'answer 1' } }])

  // The engine nudges again: the same answer is handed back, codex not rerun.
  transcript.push({ role: 'assistant', text: '' }, { role: 'user', text: '[handback-send-enforce] Your report has not been delivered. Call SubagentHandback({message: <report>}) now.', meta: true })
  const again = await step($, 1)
  expect(runs.length).toBe(1)
  expect(again.result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'answer 1' } }])
  expect((await step($, 2)).result.answer).toContain('Claude Code did not accept the worker handback')
  expect(claudeCalls).toBe(0)
  expect(runs.length).toBe(1)
})

test('Codex uses the workspace sandbox by default and reserves full access for explicit bypass', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Write ~/x.txt.' }]
  const { runs } = host(on, transcript)
  const BYPASS = '--dangerously-bypass-approvals-and-sandbox'
  for (const permissionMode of ['auto', 'bypassPermissions', 'default', 'acceptEdits', 'plan', 'dontAsk', 'unknown', undefined]) {
    await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Write ~/x.txt.', permissionMode } as never)
    await step($, 0)
  }
  expect(runs.length).toBe(8)
  expect(runs.map(r => r.argv.find(a => a === BYPASS || a.startsWith('sandbox_mode=')))).toEqual([
    'sandbox_mode="workspace-write"', BYPASS, 'sandbox_mode="workspace-write"',
    'sandbox_mode="workspace-write"', 'sandbox_mode="read-only"', 'sandbox_mode="read-only"',
    'sandbox_mode="read-only"', 'sandbox_mode="read-only"',
  ])
  expect(runs.filter(r => r.argv.includes('approval_policy="never"'))).toHaveLength(7)
  for (const run of runs.slice(4))
    expect(run.argv).toEqual(expect.arrayContaining(['--ignore-user-config', '--ignore-rules', 'mcp_servers={}', 'apps', 'hooks']))
  expect(runs.map(r => r.argv.filter(arg => arg.startsWith('sandbox_workspace_write.network_access=')))).toEqual([
    ['sandbox_workspace_write.network_access=true'], [], ['sandbox_workspace_write.network_access=false'],
    ['sandbox_workspace_write.network_access=false'], [], [], [], [],
  ])
})

test('with the hand-back request hidden from every message, the tool or a re-ask still routes the report through SubagentHandback', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Count the files.' }]
  const { runs } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Count the files.' } as never)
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
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Count the files.' } as never)
  const { result } = await step($, 0)
  expect(runs.length).toBe(1)
  expect(result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'answer 1' } }])
})

test('an interrupted worktree run stores its thread and directory before yielding, then resumes there', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Long command.' }]
  const runs: any[] = []
  const { store, processes } = host(on, transcript, path => path === WT, async function* (e) {
    runs.push(e)
    if (runs.length === 1) {
      yield { stream: 'stdout' as const, text: JSON.stringify({ type: 'thread.started', thread_id: 'thread-9' }) + '\n' + JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'sleep 745' } }) + '\n' }
      throw new Error('interrupted child read')
    }
    yield { stream: 'stdout' as const, text: STREAM('thread-9', 'memory retained') }
    return { value: { code: 0, signal: null } } as never
  })
  const { git, spawn } = worktreeHost(processes, { dirty: false, exists: true })
  await spawn($, 'Long command.')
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


test('a first turn racing agent.spawn waits for its model, sandbox and directory', { options: { codexBackend: 'exec' } }, async ($, on) => {
  let racing: ReturnType<typeof step> | undefined
  const { runs } = host(on, [{ role: 'user', text: 'Look around.' }], () => false, undefined, () => { racing = step($, 0) })
  on('agent.list', () => ({ value: [{ id: 'agent-1', type: 'codex:astra', name: 'racing', status: 'running' }] }) as never)
  await $.agent.spawn({ subagentType: 'codex:astra', prompt: 'Look around.', cwd: '/scratch/repo', permissionMode: 'bypassPermissions' } as never)
  await racing
  expect(runs[0]?.argv).toContain('gpt-6.3-astra')
  expect(runs[0]?.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(runs[0]?.cwd).toBe('/scratch/repo')
})

test('a thread retains its initial session directory when a later default directory changes', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Remember this location.' }]
  let cwd = '/scratch/initial'
  const { runs, store } = host(on, transcript, undefined, undefined, undefined, () => cwd)
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Remember this location.' } as never)
  await step($, 0)
  expect(store.get('agent:agent-1')).toEqual(expect.objectContaining({ cwd: '/scratch/initial', thread: 'thread-9' }))
  cwd = '/scratch/other'
  transcript.push({ role: 'assistant', text: 'done' }, { role: 'user', text: 'Continue here.' })
  await step($, 1)
  expect(runs.map(r => r.cwd)).toEqual(['/scratch/initial', '/scratch/initial'])
})


test('a worktree directory is persisted even before rollout Git metadata is available', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look around.' }]
  const { runs, store, processes } = host(on, transcript, path => path === WT)
  const { spawn } = worktreeHost(processes, { dirty: true, exists: true }, true)
  await spawn($, 'Look around.')
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, model: 'claude', messageCount: 1, agentId: 'agent-1' })
  await stream.next()
  expect(store.get('agent:agent-1')).toEqual(expect.objectContaining({ thread: 'thread-9', worktreePath: WT }))
  await stream.return(undefined as never)
  transcript.push({ role: 'assistant', text: 'stopped' }, { role: 'user', text: 'Continue.' })
  await step($, 1)
  expect(runs[1]?.argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1]?.cwd).toBe(WT)
})


test('same-step follow-ups resume the new thread inside its worktree and settle only at the end', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look around.' }]
  const state = { dirty: false, exists: true }, runs: any[] = []
  let git: string[] = []
  const { processes } = host(on, transcript, path => path === WT && state.exists, async function* (e) {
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
  const wt = worktreeHost(processes, state, false, 'bypassPermissions'); git = wt.git
  await wt.spawn($, 'Look around.')
  const { result } = await step($, 0)
  expect(runs.length).toBe(2)
  expect(runs[0].argv).toContain('--worktree')
  expect(runs[1].argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(runs[1].argv).toContain('thread-9')
  expect(runs[1].argv).toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(runs[1].argv).not.toContain('--worktree')
  expect(runs[1].cwd).toBe(WT)
  expect(result.answer).toBe(`answer 1\n\n---\n\n**Follow-up:** Make a change.\n\nanswer 2\n\nWorktree kept with changes: ${WT}`)
  expect(result.usage).toEqual(expect.objectContaining({ input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 14 }))
  expect(git.length).toBe(0)
})

const AGENT_DESCRIPTION = { tool: 'Agent', description: 'Launch an agent.', provider: { plugin: 'engine', tier: 'core' } } as const
const GUIDE_HEADING = 'Launch an agent.\n\n## Choosing a worker\n\n'
const SOL_GUIDANCE = '- `codex:sol` — Default for implementation, debugging, tests, refactors, scripts, research, and code review. Codex budget, low–max effort (low for chores, high/xhigh for hard problems; max runs ultra, which delegates to Codex subagents).'
const NEON_GUIDANCE = '- `agy:neon` — Top Gemini model for an independent view, especially reviewing Codex or Claude work. Use when Codex is rate-limited. Antigravity budget, low–xhigh effort.'
const ASTRA_GUIDANCE = '- `codex:astra` — Strongest Codex model for large-scope or high-stakes work: architecture, frontend and UI, cross-cutting changes, hard debugging, plans and second opinions. Effort max runs ultra, where Astra delegates to its own Codex subagents. Codex budget, low–max effort.'
const OPUS_GUIDANCE = '- `agy:opus` — Claude Opus for architecture, subtle bugs, and critical review when Claude usage is tight. Antigravity budget, low–high effort.'
const GUIDE_RULES = [
  '\n\nVerify with a different model family than the builder. Use SendMessage for follow-ups.',
  'First line `Worker review: standard|adversarial` requests read-only review (agy: edit ban) and findings JSON.',
  'First line `Worker output schema: {json}` enforces structured JSON on any worker call.',
].join('\n')

function guideHost(on: On, read: (path: string) => string | undefined = () => undefined, decorate = (description: string) => description) {
  on('tool.describe', ($, e) => ({ description: decorate(e.description), isDeferred: true }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/fixture/home' : undefined }))
  on('fs.stat', ($, e) => {
    const value = read(e.path)
    return { value: { kind: value === undefined ? 'other' : 'file', size: value?.length ?? 0, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', ($, e) => {
    const value = read(e.path)
    if (value === undefined) throw new Error('Missing fixture file')
    return { value }
  })
}

test("the Agent tool keeps the core description and only offers the installed worker's guidance", async ($, on) => {
  guideHost(on)
  const agent = await $.tool.describe(AGENT_DESCRIPTION)
  const bash = await $.tool.describe({ ...AGENT_DESCRIPTION, tool: 'Bash', description: 'Run a command.' })

  expect(agent).toEqual({ description: GUIDE_HEADING + SOL_GUIDANCE + '\n' + ASTRA_GUIDANCE + GUIDE_RULES, isDeferred: true })
  expect(bash.description).toBe('Run a command.')
})

function combinedGuide(backends: ['codex' | 'agy', PluginOptions][], files: Record<string, string> = {}) {
  const hooks: Hook<'tool.describe'>[] = []
  const on = ((name: string, _matcher: unknown, hook?: Hook<'tool.describe'>) => {
    if (name === 'tool.describe' && hook) hooks.push(hook)
    return { catch() {} }
  }) as On
  for (const [backend, options] of backends) registerBridge(on, backend, options)

  const engine = {
    env: { async get() { return '/fixture/home' } },
    fs: { async stat(path: string) {
      return { kind: files[path] === undefined ? 'other' : 'file', size: files[path]?.length ?? 0 }
    }, async read(path: string) {
      if (files[path] === undefined) throw new Error('Missing fixture file')
      return files[path]
    } },
  } as unknown as EngineInterface
  const describe = hooks.reduceRight<(e: ToolDescribeInput) => Promise<ToolDescribeResult>>(
    (next, hook) => async e => hook(engine, e, next as Next<'tool.describe'>),
    async e => ({ description: e.description }),
  )
  return describe(AGENT_DESCRIPTION)
}

test('both default menus render as one guide in either hook order', async () => {
  const expected = GUIDE_HEADING + [SOL_GUIDANCE, ASTRA_GUIDANCE, NEON_GUIDANCE, OPUS_GUIDANCE].join('\n') + GUIDE_RULES
  expect((await combinedGuide([['codex', {}], ['agy', {}]])).description).toBe(expected)
  expect((await combinedGuide([['agy', {}], ['codex', {}]])).description).toBe(expected)
})

test('an explicit Antigravity guide replaces all generated guidance once', async () => {
  const { description } = await combinedGuide([['codex', {}], ['agy', { guidePath: '~/personal.md' }]], {
    '/fixture/home/personal.md': '## Choosing a worker\n\nPersonal policy.\n',
  })
  expect(description).toBe(GUIDE_HEADING + 'Personal policy.')
})

test('a readable explicit Codex guide wins over competing paths with both plugins', async () => {
  const { description } = await combinedGuide([['agy', { guidePath: '/fixture/agy.md' }], ['codex', { guidePath: '/fixture/codex.md' }]], {
    '/fixture/codex.md': 'Codex policy.',
    '/fixture/agy.md': 'Agy policy.',
  })
  expect(description).toBe(GUIDE_HEADING + 'Codex policy.')
})

test('a missing configured file falls back to the shared home guide', { options: { guidePath: '/fixture/missing.md' } }, async ($, on) => {
  guideHost(on, path => path === '/fixture/home/.config/worker-bridge/guide.md' ? 'Home policy.' : undefined)
  const { description } = await $.tool.describe(AGENT_DESCRIPTION)
  expect(description).toBe(GUIDE_HEADING + 'Home policy.')
})

test('a relative guide path is ignored and a blank home guide uses the generated guide', { options: { guidePath: 'repo.md' } }, async ($, on) => {
  guideHost(on, path => path.endsWith('/guide.md') ? ' \n' : 'Repository text')
  const { description } = await $.tool.describe(AGENT_DESCRIPTION)
  expect(description).toBe(GUIDE_HEADING + SOL_GUIDANCE + '\n' + ASTRA_GUIDANCE + GUIDE_RULES)
})

test('an oversized guide falls back to generated guidance', { options: { guidePath: '/fixture/large.md' } }, async ($, on) => {
  guideHost(on, path => path.endsWith('/large.md') ? 'x'.repeat(32769) : 'Home policy.')
  const { description } = await $.tool.describe(AGENT_DESCRIPTION)
  expect(description).toBe(GUIDE_HEADING + SOL_GUIDANCE + '\n' + ASTRA_GUIDANCE + GUIDE_RULES)
})

test('a malformed guide handoff preserves the downstream description', async ($, on) => {
  guideHost(on, undefined, description => description + ' third-party text\n<!-- worker-bridge:guidance -->')
  const { description } = await $.tool.describe(AGENT_DESCRIPTION)
  expect(description).toBe('Launch an agent. third-party text\n\n## Choosing a worker\n\n' + SOL_GUIDANCE + '\n' + ASTRA_GUIDANCE + GUIDE_RULES)
})

test('Codex registers and routes only the enabled menu', { options: { luna: false } }, async ($, on) => {
  const names: string[] = []
  const guidance: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('agent.register', ($, e) => {
    names.push(e.name)
    guidance.push(e.description)
    expect(e.tools).toEqual([])
    return { value: { agent: `codex:${e.name}` } } as never
  })
  guideHost(on)
  await $.session.start({ cwd: '/fixture', surface: null, isInteractive: false })
  const { description } = await $.tool.describe({ tool: 'Agent', description: 'Launch an agent.', provider: { plugin: 'engine', tier: 'core' } })
  expect(names).toEqual(['sol', 'astra'])
  for (const note of guidance) {
    expect(note).toContain('Codex budget, low–max effort')
    expect(description).toContain(note)
  }
  expect(description).toContain('codex:astra')
  expect(description).not.toContain('codex:luna')
})

test('max effort runs ultra on a Codex model that lists it and stays max elsewhere', { options: { luna: true, codexBackend: 'exec' } }, async ($, on) => {
  const { runs, processes } = host(on, [{ role: 'user', text: 'Build the page.' }])
  const levels = (...efforts: string[]) => efforts.map(effort => ({ effort, description: '' }))
  processes.run = e => e.argv[1] !== 'debug' ? undefined : { value: { exitCode: 0, stderr: '', stdout: JSON.stringify({ models: [
    { slug: 'gpt-6.3-astra', visibility: 'list', supported_reasoning_levels: levels('low', 'max', 'ultra', 'persistent') },
    { slug: 'gpt-6-luna', visibility: 'list', supported_reasoning_levels: levels('low', 'max') },
  ] }) } } as never
  const effortOf = (argv: readonly string[]) => argv.find(a => a.startsWith('model_reasoning_effort='))
  for (const [subagentType, effort] of [['codex:astra', 'max'], ['codex:luna', 'max'], ['codex:astra', 'xhigh']] as const) {
    await $.agent.spawn({ subagentType, prompt: 'Build the page.' } as never)
    const stream = $.turn.step({ turnId: 'turn-1', index: 0, model: 'claude', messageCount: 1, agentId: 'agent-1', effort } as never)
    while (!(await stream.next()).done);
  }
  expect(runs.map(r => effortOf(r.argv))).toEqual([
    'model_reasoning_effort="ultra"', 'model_reasoning_effort="max"', 'model_reasoning_effort="xhigh"',
  ])
  expect(runs.flatMap(r => r.argv).join(' ')).not.toContain('persistent')
})

const WORKFLOW = { runId: 'wf_fixture', agentIndex: 1 }
const SCHEMA = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}'

test('a plain Codex Agent returns schema JSON as text, hands it back on re-ask, and accepts a fresh schema on resume', async ($, on) => {
  const prompt = `Worker output schema: ${SCHEMA}\n\nReturn ok.`
  const transcript: Row[] = [{ role: 'user', text: prompt }]
  const runs: { argv: string[]; input?: string }[] = []
  const { writes, processes } = host(on, transcript, undefined, async function* (run) {
    runs.push(run)
    const answer = run.argv.includes('--output-schema') ? '{ "ok": true }' : 'plain follow-up'
    yield { stream: 'stdout', text: STREAM('thread-9', answer) }
    return { value: { code: 0, signal: null } }
  })
  processes.run = e => ({ value: { exitCode: 0, stdout: e.argv[0] === 'mktemp' ? '/tmp/schema-agent\n' : MODELS, stderr: '' } }) as never
  await $.agent.spawn({ subagentType: 'codex:sol', prompt } as never)

  expect((await step($, 0)).result).toMatchObject({ answer: '{"ok":true}', toolUses: [] })
  transcript.push({ role: 'assistant', text: '{"ok":true}' }, {
    role: 'user', text: '<system-reminder>Call SubagentHandback({message: <report>})</system-reminder>', meta: true,
  })
  expect((await step($, 1)).result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: '{"ok":true}' } }])
  expect(runs).toHaveLength(1)

  transcript.push({ role: 'assistant', text: '' }, { role: 'user', text: 'Summarize.' })
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Summarize.', resume: { agentId: 'agent-1' } } as never)
  const second = await step($, 0, 'turn-2')
  expect(second.result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: 'plain follow-up' } }])
  transcript.push({ role: 'assistant', text: '' }, { role: 'user', text: `Worker output schema: ${SCHEMA}\nConfirm.` })
  expect((await step($, 0, 'turn-3')).result.toolUses).toEqual([{ name: 'SubagentHandback', input: { message: '{"ok":true}' } }])
  expect(runs.map(run => run.input)).toEqual(['Return ok.', 'Summarize.', 'Confirm.'])
  expect(runs.map(run => run.argv.includes('--output-schema'))).toEqual([true, false, true])
  expect(runs.slice(1).every(run => run.argv[2] === 'resume' && run.argv.includes('thread-9'))).toBe(true)
  expect(JSON.parse(writes.get('/tmp/schema-agent')!)).toEqual({ ...JSON.parse(SCHEMA), additionalProperties: false })
})

test('a malformed plain Codex schema is denied before the worker spawns', async ($, on) => {
  const { runs, spawnPrompts } = host(on, [])
  const result = await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Worker output schema: {invalid}\nReturn ok.' } as never)
  expect(result.deny).toContain('must be a single-line JSON object')
  expect(spawnPrompts).toEqual([])
  expect(runs).toEqual([])
})

test('Codex reviews use hardened exec in every writable mode and accept an explicit findings override', { options: { codexBackend: 'auto' } }, async ($, on) => {
  const transcript: Row[] = []
  const runs: { argv: string[]; input?: string }[] = []
  const { writes, env, processes } = host(on, transcript, undefined, async function* (run) {
    runs.push(run)
    const answer = run.argv.includes('--output-schema') ? runs.length === 3 ? '{"ok":true}' : '{"verdict":"pass","findings":[]}' : 'Plain review follow-up.'
    yield { stream: 'stdout', text: STREAM('thread-9', answer) }
    return { value: { code: 0, signal: null } }
  })
  const logPath = '/home/me/.claude/worker-bridge-logs/codex-bridge-agent-1.fixture.log'
  let schemas = 0
  env.CLAUDE_WORKER_BYPASS_PERMISSIONS = '1'
  processes.run = e => {
    const stdout = e.argv[0] === 'mktemp' ? `/tmp/review-${++schemas}\n` : e.argv[3] === 'worker-bridge-log' ? `${logPath}\n` : MODELS
    return { value: { exitCode: 0, stdout, stderr: '' } } as never
  }
  for (const permissionMode of ['default', 'auto', 'bypassPermissions']) {
    const adversarial = permissionMode === 'bypassPermissions'
    const review = adversarial ? 'adversarial' : 'standard'
    const prompt = `Worker review: ${review}\n${adversarial ? `Worker output schema: ${SCHEMA}\n` : ''}\nScope: src/example.ts. Base: fixture-base.`
    transcript.splice(0, transcript.length, { role: 'user', text: prompt })
    await $.agent.spawn({ subagentType: 'codex:sol', prompt, permissionMode } as never)
    const { result } = await step($, 0)
    expect(result.toolUses).toEqual([])
    expect(result.answer).toBe(adversarial ? '{"ok":true}' : '{"verdict":"pass","findings":[]}')
    const run = runs.at(-1)!
    expect(run.argv[1]).toBe('exec')
    expect(run.argv).toEqual(expect.arrayContaining([
      'approval_policy="never"', 'sandbox_mode="read-only"', '--ignore-user-config', '--ignore-rules', 'mcp_servers={}',
      'apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'in_app_browser', 'image_generation',
      'skill_mcp_dependency_install', 'web_search="disabled"', '--output-schema', `/tmp/review-${schemas}`,
    ]))
    expect(run.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(run.input).toContain(adversarial ? 'design choices, assumptions and tradeoffs' : 'concrete failure scenario for each finding')
    expect(run.input).toContain('Do not edit files')
    expect(run.input).toContain('Scope: src/example.ts. Base: fixture-base.')
    expect(run.input).not.toContain('Worker review:')
    expect(run.input).not.toContain('Worker output schema:')
    expect(writes.get(logPath)).toContain(`review: ${review}`)
    const schema = JSON.parse(writes.get(`/tmp/review-${schemas}`)!)
    expect(schema).toEqual(adversarial ? { ...JSON.parse(SCHEMA), additionalProperties: false } : REVIEW_SCHEMA)
  }
  transcript.push({ role: 'assistant', text: '{"ok":true}' }, { role: 'user', text: 'Explain your conclusion.' })
  expect((await step($, 0, 'explain')).result.answer).toBe('Plain review follow-up.')
  expect(runs[3]?.argv).toEqual(expect.arrayContaining(['resume', 'thread-9', 'sandbox_mode="read-only"']))
  expect(runs[3]?.argv).not.toContain('--output-schema')
})

test('Codex submits Workflow structured output on a new thread and on resume', async ($, on) => {
  const transcript: Row[] = []
  const argv: string[][] = []
  const inputs: (string | undefined)[] = []
  const { writes, spawnPrompts, processes } = host(on, transcript, undefined, async function* (run) {
    argv.push(run.argv)
    inputs.push(run.input)
    yield { stream: 'stdout' as const, text: STREAM('thread-9', '{"ok":true}') }
    return { value: { code: 0, signal: null } } as never
  })
  const removed: string[] = []
  let created = 0
  processes.run = e => {
    let stdout = MODELS
    if (e.argv[0] === 'mktemp') stdout = `/tmp/schema-${++created}\n`
    if (e.argv[0] === 'rm') removed.push(e.argv.at(-1)!)
    return { value: { exitCode: 0, stdout, stderr: '' } } as never
  }
  await $.agent.spawn({
    subagentType: 'codex:sol',
    prompt: `Worker output schema: ${SCHEMA}\n\nReturn ok.`,
    workflow: WORKFLOW,
  } as never)

  const first = await step($, 0)
  transcript.push({ role: 'assistant', text: '' }, { role: 'user', text: 'Confirm again.' })
  const second = await step($, 0)
  expect(spawnPrompts).toEqual([`Worker output schema: ${SCHEMA}\n\nReturn ok.`])
  expect(inputs).toEqual(['Return ok.', 'Confirm again.'])
  expect(argv[1]?.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(argv.map(args => args[args.indexOf('--output-schema') + 1])).toEqual(['/tmp/schema-1', '/tmp/schema-2'])
  for (const path of ['/tmp/schema-1', '/tmp/schema-2']) {
    expect(JSON.parse(writes.get(path)!)).toEqual({ ...JSON.parse(SCHEMA), additionalProperties: false })
  }
  expect(removed).toEqual(['/tmp/schema-1', '/tmp/schema-2'])
  for (const { result, chunks } of [first, second]) {
    expect(result.toolUses).toEqual([{ name: 'StructuredOutput', input: { ok: true } }])
    expect(result.stopReason).toBe('tool_use')
    expect(chunks).toContainEqual({ kind: 'input', index: 1, json: '{"ok":true}' })
  }
})

test('a Workflow whose tool list and transcript hide StructuredOutput submits JSON on the engine re-ask', async ($, on) => {
  const argv: string[][] = []
  const { writes, processes } = host(on, null, undefined, async function* (run) {
    argv.push(run.argv)
    const answer = argv.length === 1 ? 'ok=true and note="fixture"' : '{"json":"{\\"ok\\":true,\\"note\\":\\"fixture\\"}"}'
    yield { stream: 'stdout' as const, text: STREAM('thread-9', answer) }
    return { value: { code: 0, signal: null } } as never
  })
  on('tool.list', () => ({ value: [] }))
  processes.run = e => ({
    value: { exitCode: 0, stdout: e.argv[0] === 'mktemp' ? '/tmp/schema-envelope\n' : MODELS, stderr: '' },
  }) as never
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Return ok=true and note="fixture".', workflow: WORKFLOW } as never)
  expect((await step($, 0)).result.answer).toBe('ok=true and note="fixture"')
  const { result } = await step($, 1)
  expect(argv[1]?.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(argv[1]).toContain('--output-schema')
  expect(JSON.parse(writes.get('/tmp/schema-envelope')!).properties).toEqual({ json: { type: 'string' } })
  expect(result.toolUses).toEqual([{ name: 'StructuredOutput', input: { ok: true, note: 'fixture' } }])
  expect((await step($, 2)).result.toolUses).toEqual([{
    name: 'SubagentHandback', input: { message: 'ok=true and note="fixture"' },
  }])
  expect(argv).toHaveLength(2)
})

test('a malformed Workflow schema header is refused at spawn', async ($, on) => {
  host(on, [])
  const denied = await $.agent.spawn({
    subagentType: 'codex:sol',
    prompt: 'Worker output schema: []\n\nReturn ok.',
    workflow: WORKFLOW,
  } as never)
  expect(denied.deny).toContain('must be a single-line JSON object')
})

test('closing a Codex schema stream removes its temporary schema file', async ($, on) => {
  const { writes, processes } = host(on, [])
  const removed: string[] = []
  processes.run = e => {
    let stdout = MODELS
    if (e.argv[0] === 'mktemp') stdout = '/tmp/schema-cancel\n'
    if (e.argv[0] === 'rm') removed.push(e.argv.at(-1)!)
    return { value: { exitCode: 0, stdout, stderr: '' } } as never
  }
  await $.agent.spawn({
    subagentType: 'codex:sol',
    prompt: `Worker output schema: ${SCHEMA}\n\nReturn ok.`,
    workflow: WORKFLOW,
  } as never)
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, model: 'claude', messageCount: 1, agentId: 'agent-1' })
  expect((await stream.next()).value).toEqual(expect.objectContaining({ kind: 'thinking' }))
  expect(writes.has('/tmp/schema-cancel')).toBe(true)
  await stream.return(undefined as never)
  expect(removed).toEqual(['/tmp/schema-cancel'])
})

test('a worker hook exception returns a text error without calling the Claude step', async ($, on) => {
  const { runs } = host(on, [], undefined, undefined, undefined, undefined, () => {
    throw new Error('transcript fixture unavailable')
  })
  let claudeCalls = 0
  on('turn.step', async function* ($, e) {
    claudeCalls++
    return { turnId: e.turnId, index: e.index, answer: 'CORE', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Read.' } as never)
  const { chunks, result } = await step($, 0)
  expect(claudeCalls).toBe(0)
  expect(runs).toHaveLength(0)
  expect(result.answer).toContain('worker bridge failed: no implementation for session.messages')
  expect(result.stopReason).toBe('end_turn')
  expect(chunks).toContainEqual(expect.objectContaining({ kind: 'text', text: result.answer }))
})

test('an exec Workflow uses a Codex-managed worktree and takes effort from its step', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const { runs, processes } = host(on, [], path => path === WT)
  worktreeHost(processes, { dirty: true, exists: true })
  await $.agent.spawn({
    subagentType: 'codex:sol', prompt: 'Read.', permissionMode: 'default', workflow: WORKFLOW, isolation: 'worktree',
  } as never)
  const stream = $.turn.step({ turnId: 'workflow-turn', index: 0, model: 'claude', effort: 'low', messageCount: 1, agentId: 'agent-1' })
  while (!(await stream.next()).done) {}
  expect(runs).toHaveLength(1)
  expect(runs[0]?.argv).toEqual(expect.arrayContaining(['--worktree', 'model_reasoning_effort="low"']))
})

test('a typed Workflow runs in the engine worktree when the step exposes it', { options: { codexBackend: 'exec' } }, async ($, on) => {
  let cwd = '/src/repo'
  const { runs, processes } = host(on, [], undefined, undefined, undefined, () => cwd)
  processes.run = e => ({
    value: { exitCode: 0, stdout: e.argv[0] === 'mktemp' ? '/tmp/engine-worktree-schema\n' : MODELS, stderr: '' },
  }) as never
  await $.agent.spawn({
    subagentType: 'codex:sol', permissionMode: 'default', workflow: WORKFLOW,
    prompt: `Worker output schema: ${SCHEMA}\nReturn ok.`,
  } as never)
  cwd = '/src/repo/.claude/worktrees/engine-workflow'
  await step($, 0)
  expect(runs[0]?.cwd).toBe(cwd)
  expect(runs[0]?.argv).not.toContain('--worktree')
})

test('Codex relays optional object properties and bounds schema retries in a withheld Workflow', async ($, on) => {
  const schema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      note: { type: 'string' },
      nested: { type: ['object', 'null'], properties: { detail: { type: 'string' } } },
      explicitNull: { type: ['string', 'null'] },
    },
    required: ['ok', 'nested', 'explicitNull'],
  }
  const brief = `Worker output schema: ${JSON.stringify(schema)}\nReturn ok.`
  const rows: Row[] = [{ role: 'user', text: brief }]
  const inputs: string[] = []
  const { writes, processes } = host(on, rows, undefined, async function* (run) {
    inputs.push(run.input)
    yield {
      stream: 'stdout' as const,
      text: STREAM('thread-9', inputs.length === 1 ? 'invalid' : '{"ok":true,"note":null,"nested":{"detail":null},"explicitNull":null}'),
    }
    return { value: { code: 0, signal: null } } as never
  })
  processes.run = e => ({
    value: { exitCode: 0, stdout: e.argv[0] === 'mktemp' ? '/tmp/schema-fixture\n' : MODELS, stderr: '' },
  }) as never
  await $.agent.spawn({ subagentType: 'codex:sol', prompt: '(withheld: private workflow)', workflow: WORKFLOW } as never)
  expect((await step($, 0)).result.answer).toContain('did not return a structured JSON object')
  expect(inputs).toEqual(['Return ok.'])
  const normalized = JSON.parse(writes.get('/tmp/schema-fixture')!)
  expect(normalized.required).toEqual(['ok', 'note', 'nested', 'explicitNull'])
  expect(normalized.properties.note).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] })
  expect(normalized.properties.nested.required).toEqual(['detail'])
  expect(normalized.properties.nested.additionalProperties).toBe(false)
  rows.push({ role: 'assistant', text: '' }, { role: 'user', text: '[structured-output-enforce] Call StructuredOutput.' })
  expect((await step($, 1)).result.toolUses).toEqual([{
    name: 'StructuredOutput', input: { ok: true, nested: {}, explicitNull: null },
  }])
  expect(inputs[1]).toContain('Claude Code requested a retry')
  expect((await step($, 2)).result.answer).toContain('did not accept')
  expect(inputs).toHaveLength(2)
})

test('Codex refuses schema keywords with unsupported strict semantics before spawning', async ($, on) => {
  const { spawnPrompts } = host(on, [])
  for (const keyword of ['patternProperties', 'additionalProperties', 'not', 'if', 'then', 'else']) {
    const schema = JSON.stringify({ type: 'object', [keyword]: { type: 'string' } })
    const denied = await $.agent.spawn({
      subagentType: 'codex:sol', prompt: `Worker output schema: ${schema}\nReturn ok.`, workflow: WORKFLOW,
    } as never)
    expect(denied.deny).toContain(keyword)
  }
  expect(spawnPrompts).toEqual([])
})

const PIN = '/fixture/custom cli/codex'

test('Codex spawn uses its family default after a bounded catalog timeout', async ($, on) => {
  const { processes, modelCache } = host(on, [])
  const catalogTimeouts: (number | undefined)[] = []
  delete modelCache.contents
  processes.run = e => {
    if (e.argv[1] !== 'debug') return
    catalogTimeouts.push(e.init?.timeoutMs)
    return { deny: 'Mock model catalog timed out' }
  }
  const result = await $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Read the fixture.' } as never)
  expect(result.model).toBe('gpt-6.1-sol')
  expect(catalogTimeouts).toEqual([5000])
})

test('Codex spawn retries a timed-out version probe and refuses the old CLI it finds', { options: { cliPath: PIN } }, async ($, on) => {
  const { spawnPrompts, processes } = host(on, [])
  let versionProbes = 0
  processes.run = e => {
    if (e.argv[3] === 'worker-bridge-cli-path') return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    if (e.argv[1] !== '--version') return
    expect(e.init?.timeoutMs).toBe(3000)
    if (++versionProbes === 1) return { deny: 'Mock version probe timed out' }
    return { value: { exitCode: 0, stdout: 'codex-cli 0.0.1', stderr: '' } } as never
  }
  const input = { subagentType: 'codex:sol', prompt: 'Read the fixture.' } as never
  expect((await $.agent.spawn(input)).deny).toBeUndefined()
  expect((await $.agent.spawn(input)).deny).toContain(`Minimum required is ${CLI_SUPPORT.codex.minimum}`)
  expect(versionProbes).toBe(2)
  expect(spawnPrompts).toEqual(['Read the fixture.'])
})

test('Codex spawn refuses a non-string cliPath before searching', async () => {
  // Bypass manifest validation to test the bridge's own guard.
  let spawn!: Hook<'agent.spawn'>
  const on = ((name: string, hook: Hook<'agent.spawn'>) => {
    if (name === 'agent.spawn') spawn = hook
    return { catch() {} }
  }) as On
  registerBridge(on, 'codex', { cliPath: false })
  const engine = {} as EngineInterface
  const next = (() => { throw new Error('Unexpected spawn') }) as unknown as Next<'agent.spawn'>
  await expect(spawn(engine, { subagentType: 'codex:sol', prompt: 'Read the fixture.' } as never, next))
    .rejects.toThrow('cliPath must be an absolute path to an executable file')
})

test('Codex runs cliPath even when newer than tested and records the resolved version', { options: { codexBackend: 'exec', cliPath: PIN } }, async ($, on) => {
  const version = '2.10.0'
  let versionProbes = 0
  const { runs, writes, processes } = host(on, [{ role: 'user', text: 'Read the fixture.' }])
  const log = '/home/me/.claude/worker-bridge-logs/codex-bridge-agent-1.fixture.log'
  processes.run = e => {
    const { argv } = e
    if (argv[3] === 'worker-bridge-log') return { value: { exitCode: 0, stdout: log, stderr: '' } } as never
    if (argv[3] === 'worker-bridge-cli-path') {
      expect(argv[4]).toBe(PIN)
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    }
    if (argv[1] === '--version') {
      expect(argv[0]).toBe(PIN)
      versionProbes++
      return { value: { exitCode: 0, stdout: `codex-cli ${version}`, stderr: '' } } as never
    }
    if (argv[1] === 'debug') {
      expect(argv[0]).toBe(PIN)
      return { value: { exitCode: 0, stdout: MODELS, stderr: '' } } as never
    }
  }
  await $.agent.spawn({ subagentType: 'codex:sol', permissionMode: 'default', prompt: 'Read the fixture.' } as never)
  expect((await step($, 0)).result.answer).toContain('answer 1')
  expect(runs[0]?.argv[0]).toBe(PIN)
  expect(versionProbes).toBe(1)
  expect(writes.get(log)).toContain(`Worker bridge ${VERSION}; codex: ${PIN} ${version}`)
})

for (const [name, version, validationExit, expected] of [
  ['invalid cliPath', '2.10.0', 1, 'must be an absolute path to an executable file'],
  ['old CLI', '0.0.1', 0, 'npm install -g @openai/codex@latest'],
  ['unreadable version', 'unavailable', 0, undefined],
  ['source build', '0.0.0', 0, undefined],
] as const) {
  test(`Codex launch checks ${name}`, { options: { codexBackend: 'exec', cliPath: PIN } }, async ($, on) => {
    const { runs, processes } = host(on, [{ role: 'user', text: 'Read the fixture.' }])
    processes.run = e => {
      if (e.argv[3] === 'worker-bridge-cli-path') return { value: { exitCode: validationExit, stdout: '', stderr: '' } } as never
      if (e.argv[1] === '--version') return { value: { exitCode: 0, stdout: version, stderr: '' } } as never
    }
    const spawned = await $.agent.spawn({ subagentType: 'codex:sol', permissionMode: 'default', prompt: 'Read the fixture.' } as never)
    if (expected) {
      expect(spawned.deny).toContain(PIN)
      expect(spawned.deny).toContain(expected)
      if (name === 'old CLI') expect(spawned.deny).toContain(`reports ${version}. Minimum required is ${CLI_SUPPORT.codex.minimum}.`)
      expect(runs).toHaveLength(0)
    } else {
      expect(spawned.deny).toBeUndefined()
      expect((await step($, 0)).result.answer).toContain('answer 1')
      expect(runs[0]?.argv[0]).toBe(PIN)
    }
  })
}
