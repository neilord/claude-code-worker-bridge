import { CLI_SUPPORT, VERSION } from '../hooks/bridge/families'
import { expect, test, mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { agentRegistrations } from '../hooks/bridge/index'
import { AGY_EOF } from '../hooks/bridge/backends/agy-stream'
import { REVIEW_SCHEMA } from '../hooks/bridge/schema'

// A trimmed real `agy --output-format stream-json` run: init, a tool step, the result.
const AGY_STREAM = (conv: string, answer: string) =>
  [
    { event: 'init', conversation_id: conv, init: { cwd: '/w', tools: [] } },
    { event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: '/w/a.txt' } } } },
    { event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: '/w/a.txt' } } } },
    { event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: answer, usage: { input_tokens: 100, output_tokens: 7, thinking_tokens: 3, cache_read_tokens: 40 } } },
  ]
    .map(x => JSON.stringify(x))
    .join('\n') + '\n'

const MODELS = 'claude-sonnet-5-4-high\tx\nclaude-sonnet-5-5-low\tx\nclaude-sonnet-5-5-high\tx\nclaude-opus-5-5-medium\tx\nclaude-opus-5-5-high\tx\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-xhigh\tx\ngemini-4-carbon-high\tc\n'

type Row = { role: 'user' | 'assistant'; text: string }
const LOG = '/home/me/.claude/worker-bridge-logs/agy-bridge-agent-1.abcdefgh.log'

function host(
  on: On,
  transcript: Row[],
  stream = AGY_STREAM,
  opts?: {
    tmpdir?: string
    bypass?: boolean
    failAppendAt?: number
    settings?: object
    onRun?: (argv: readonly string[], timeoutMs?: number) => { exitCode: number; stdout: string; stderr: string } | undefined
    turns?: (signal: AbortSignal) => AsyncGenerator<string, void>
    waitForEof?: boolean
    hangAfterEof?: boolean
  },
) {
  const clock = mock.clock(on)
  const store = new Map<string, unknown>()
  const runs: { argv: readonly string[]; input?: string; cwd?: string }[] = []
  const writes = new Map<string, string>()
  const appends: string[] = []
  const appendTimeouts: number[] = []
  const inboxes = new Set<string>()
  const lifecycle: string[] = []
  let count = 0
  let eofWrites = 0
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', ($, e) => (store.set(e.key, e.value), { value: undefined }) as never)
  const env = {
    HOME: '/home/me',
    TMPDIR: opts?.tmpdir,
    CLAUDE_WORKER_BYPASS_PERMISSIONS: opts?.bypass ? '1' : undefined,
  }
  on('env.get', ($, e) => ({ value: env[e.name as keyof typeof env] }) as never)
  on('session.cwd', () => ({ value: '/src/repo' }) as never)
  on('fs.write', ($, e) => (writes.set(e.path, e.text), { value: undefined }) as never)
  const settingsPath = '/home/me/.gemini/antigravity-cli/settings.json'
  on('fs.exists', ($, e) => ({ value: e.path === settingsPath && opts?.settings !== undefined }) as never)
  on('fs.read', ($, e, next) => e.path === settingsPath && opts?.settings ? { value: JSON.stringify(opts.settings) } : next(e))
  on('process.run', ($, e) => {
    const { argv } = e
    const result = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '' } }) as never
    if (argv[3] === 'worker-bridge-path') return result(`${argv[5]}\0`)
    if (argv[3] === 'worker-bridge-log') return result(LOG + '\n')
    if (argv[3] === 'worker-bridge-agy-inbox') {
      expect(argv[2]).toContain('umask 077')
      expect(argv[2]).toContain('mktemp -d')
      const dir = `${argv[4]}/agy.${++count}`
      inboxes.add(dir)
      inboxes.add(`${dir}/inbox`)
      return result(dir + '\n')
    }
    if (argv[3] === 'worker-bridge-agy-write') {
      expect(inboxes.has(argv[4]!)).toBe(true)
      expect(argv[2]).toContain('cat >> "$1"')
      if (e.init?.stdin === AGY_EOF + '\n') {
        eofWrites++
        if (opts?.waitForEof) lifecycle.push('eof sent')
        return result()
      }
      appends.push(e.init?.stdin ?? '')
      appendTimeouts.push(e.init?.timeoutMs ?? 0)
      expect(argv[5]).toBe(String(new TextEncoder().encode(e.init?.stdin ?? '').length))
      if (appends.length === opts?.failAppendAt) return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
      return result()
    }
    if ((argv[0] === 'rm' || argv[0] === 'rmdir') && inboxes.delete(argv.at(-1)!)) {
      lifecycle.push(argv[0])
      return result()
    }
    const override = opts?.onRun?.(argv, e.init?.timeoutMs)
    return override ? { value: override } as never : result(MODELS)
  })
  on('session.messages', ($, e) =>
    (e.as === 'api'
      ? { value: transcript.map(m => ({ role: m.role, content: [{ type: 'text', text: m.text }] })) }
      : { value: transcript.map(m => ({ role: m.role, text: m.text, toolUses: [] })) }) as never,
  )
  on('agent.spawn', () => ({ model: 'inherit', agentId: 'agent-1' }))
  on('process.spawn', async function* ($, e, next) {
    runs.push({ argv: e.argv, input: e.input, cwd: e.cwd })
    const startingEofWrites = eofWrites
    if (e.argv[3] === 'worker-bridge-agy') {
      expect(inboxes.has(e.argv[4]!)).toBe(true)
      expect(e.input).toBeUndefined()
      expect(e.argv[2]).toContain('tail -n +1 -f')
    }
    try {
      yield { stream: 'stdout' as const, text: stream('conv-9', `answer ${runs.length}`) }
      if (opts?.turns) for await (const text of opts.turns(next.signal)) yield { stream: 'stdout' as const, text }
      if (e.argv[3] === 'worker-bridge-agy') {
        expect(eofWrites).toBe(startingEofWrites + 1)
        if (opts?.waitForEof) {
          expect(e.argv[2]).toContain(AGY_EOF)
          if (opts.hangAfterEof)
            await new Promise<void>(resolve => next.signal.addEventListener('abort', resolve, { once: true }))
          lifecycle.push('turn persisted on EOF')
          yield { stream: 'stdout', text: 'worker-bridge agy exit 0\n' }
        }
      }
      return { value: { code: 0, signal: null } } as never
    } finally {
      lifecycle.push('closed')
    }
  })
  return { clock, runs, writes, appends, appendTimeouts, inboxes, lifecycle, store }
}

function promptOf(input?: string): string {
  const event = JSON.parse(input!)
  expect(event.event).toBe('user')
  return event.message.content[0].text
}

const turn = ($: Engine, index = 0, effort?: 'low' | 'medium' | 'max') =>
  $.turn.step({ turnId: 'turn-1', index, model: 'claude', messageCount: 1, agentId: 'agent-1', effort })

async function step($: Engine, index: number, effort?: 'low' | 'medium' | 'max') {
  return drain(turn($, index, effort))
}

async function drain(stream: ReturnType<typeof turn>) {
  const chunks: unknown[] = []
  while (true) {
    const s = await stream.next()
    if (s.done) return { chunks, result: s.value }
    chunks.push(s.value)
  }
}

test('agy disables slash expansion even when the brief starts with a slash command', async ($, on) => {
  const prompt = '/swarm is a literal string in this brief.'
  const { runs, appends } = host(on, [{ role: 'user', text: prompt }])
  const spawned = await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt } as never)
  expect(spawned.model).toBe('gemini-4-neon-high')

  const { result, chunks } = await step($, 0)

  expect(result.answer).toBe('answer 1')
  expect(result.usage?.model).toBe('gemini-4-neon-high')
  expect(result.usage?.input_tokens).toBe(60)
  expect(result.usage?.cache_read_input_tokens).toBe(40)
  expect(runs[0]?.argv).not.toContain(prompt)
  expect(promptOf(appends[0])).toBe(prompt)
  expect(runs[0]?.argv).toContain('--disable-slash-commands')
  expect(runs[0]?.argv).toContain('stream-json')
  expect(runs[0]?.argv).toContain('--sandbox')
  expect(chunks[0]).toEqual({ kind: 'thinking', index: 0, text: 'write_file /w/a.txt (running)\n' })
})

test('agy refuses read-only spawns, including missing and unknown modes', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'Look.' }])
  for (const permissionMode of ['plan', 'dontAsk', 'unknown', undefined]) {
    const spawned = await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Look.', permissionMode } as never)
    expect(spawned.deny).toContain('unavailable in read-only permission modes')
  }
  expect(runs).toHaveLength(0)
})

const resultLine = (response: string, input: number, cached: number, output: number) =>
  JSON.stringify({ event: 'result', result: {
    status: 'SUCCESS', response, usage: { input_tokens: input, cache_read_tokens: cached, output_tokens: output, thinking_tokens: 3 },
  } }) + '\n'

test('normal Antigravity completion sends EOF and observes the exit before cleanup', async ($, on) => {
  const h = host(on, [{ role: 'user', text: 'Initial.' }], AGY_STREAM, { waitForEof: true })
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never)
  expect((await step($, 0)).result.answer).toBe('answer 1')
  expect(h.lifecycle).toEqual(['eof sent', 'turn persisted on EOF', 'closed', 'rm', 'rmdir'])
})

test('Antigravity closes a worker that stays alive five seconds after EOF', async ($, on) => {
  const h = host(on, [{ role: 'user', text: 'Initial.' }], AGY_STREAM, { waitForEof: true, hangAfterEof: true })
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never)
  const result = step($, 0)
  await h.clock.settle()
  expect(h.lifecycle).toEqual(['eof sent'])
  await h.clock.advance(4999)
  expect(h.lifecycle).toEqual(['eof sent'])
  await h.clock.advance(1)
  expect((await result).result.answer).toBe('answer 1')
  expect(h.inboxes.size).toBe(0)
})

test('SendMessage and receive queue separate Antigravity turns in one process and count cumulative usage once', async ($, on) => {
  const h = host(on, [{ role: 'user', text: 'Initial.' }], AGY_STREAM, {
    async *turns() {
      yield resultLine('Second answer.', 160, 60, 12)
      yield resultLine('Third answer.', 210, 70, 16)
    },
  })
  on('agent.list', () => ({ value: [{ id: 'agent-1', name: 'worker', status: 'running', type: 'agy:neon' }] }) as never)
  on('tool.call', { tool: 'SendMessage' }, () => ({ result: { core: true } }) as never)
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never)
  const stream = turn($)
  expect((await stream.next()).value).toMatchObject({ text: expect.stringContaining('(running)') })
  const message = { tool: 'SendMessage', to: 'worker', message: 'Second.\nStill one line.', tool_use_id: 'follow-1' } as never
  const queued = 'Queued for the next Antigravity turn in the same session.'
  expect((await $.tool.call(message)).result).toEqual({ success: true, message: queued })
  expect((await $.tool.call(message)).result).toEqual({ success: true, message: 'Message already delivered.' })
  const received = await $.session.receive({ agentId: 'agent-1', origin: { kind: 'peer' }, text: 'Third.' })
  expect(received.consumed).toBe(queued)
  expect(h.appends.map(promptOf)).toEqual(['Initial.', 'Second.\nStill one line.', 'Third.'])
  const { result, chunks } = await drain(stream)
  expect(chunks).toContainEqual({ kind: 'thinking', index: 0, text: queued + '\n' })
  expect(h.runs).toHaveLength(1)
  expect(h.lifecycle).toEqual(['closed', 'rm', 'rmdir'])
  expect(h.inboxes.size).toBe(0)
  expect(result.answer).toBe('answer 1\n\n---\n\n**Follow-up:** Second.\nStill one line.\n\nSecond answer.\n\n---\n\n**Follow-up:** Third.\n\nThird answer.')
  expect(result.usage).toMatchObject({ input_tokens: 140, cache_read_input_tokens: 70, output_tokens: 19 })
  expect((await $.tool.call({ tool: 'SendMessage', to: 'worker', message: 'After close.', tool_use_id: 'late' } as never)).result)
    .toEqual({ core: true })
})

test('agy drains older inbox messages in order when the current turns finish', async ($, on) => {
  const h = host(on, [{ role: 'user', text: 'Initial.' }], AGY_STREAM, {
    async *turns() {
      expect(h.appends.map(promptOf)).toEqual(['Initial.', 'Older.', 'Newer.'])
      yield resultLine('Older answer.', 120, 110, 12) + resultLine('Newer answer.', 130, 140, 14)
    },
  })
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never)
  const stream = turn($)
  await stream.next()
  h.store.set('inbox:agent-1', { pending: [{ text: 'Older.' }], transcript: [], turnId: 'turn-1' })
  expect((await $.session.receive({ agentId: 'agent-1', origin: { kind: 'peer' }, text: 'Newer.' })).consumed)
    .toContain('worker inbox')
  expect(h.appends.map(promptOf)).toEqual(['Initial.'])
  const { result } = await drain(stream)
  expect(result.answer).toContain('**Follow-up:** Older.\n\nOlder answer.')
  expect(result.answer).toContain('**Follow-up:** Newer.\n\nNewer answer.')
  expect(result.usage).toMatchObject({ input_tokens: 0, cache_read_input_tokens: 140, output_tokens: 17 })
  expect(h.runs).toHaveLength(1)
  expect(h.inboxes.size).toBe(0)
})

test('an agy exit before all queued results closes tail and reports the missing turn', async ($, on) => {
  const h = host(on, [{ role: 'user', text: 'Initial.' }], AGY_STREAM, {
    async *turns() { yield 'worker-bridge agy exit 4\n' },
  })
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never)
  const stream = turn($)
  await stream.next()
  await $.session.receive({ agentId: 'agent-1', origin: { kind: 'peer' }, text: 'Follow-up.' })
  const { result } = await drain(stream)
  expect(result.answer).toContain('Antigravity exited 4')
  expect(result.answer).toContain('Received 1 of 2 Antigravity turn results.')
  expect(h.lifecycle).toEqual(['closed', 'rm', 'rmdir'])
  expect(h.inboxes.size).toBe(0)
})

test('a large Antigravity prompt is appended as one byte-counted line with a scaled timeout', async ($, on) => {
  const prompt = 'λ'.repeat(80000)
  const h = host(on, [{ role: 'user', text: prompt }])
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt } as never)
  expect((await step($, 0)).result.answer).toBe('answer 1')
  expect(h.appends[0]?.split('\n')).toHaveLength(2)
  expect(promptOf(h.appends[0]).length).toBe(prompt.length)
  expect(h.appendTimeouts[0]).toBeGreaterThan(2000)
})

test('a failed Antigravity append closes the stream without replaying the message', async ($, on) => {
  const h = host(on, [{ role: 'user', text: 'Initial.' }], AGY_STREAM, { failAppendAt: 2 })
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never)
  const stream = turn($)
  await stream.next()
  const message = { tool: 'SendMessage', to: 'agent-1', message: 'Maybe delivered.', tool_use_id: 'uncertain' } as never
  expect((await $.tool.call(message)).result).toMatchObject({ message: 'Antigravity inbox delivery is uncertain.' })
  expect((await $.tool.call(message)).result).toMatchObject({ message: 'Message already delivered.' })
  const { result } = await drain(stream)
  expect(result.answer).toContain('Could not append to the Antigravity inbox')
  expect(h.appends.map(promptOf)).toEqual(['Initial.', 'Maybe delivered.'])
  expect(h.runs).toHaveLength(1)
  expect(h.inboxes.size).toBe(0)
})

for (const reason of ['TaskStop', 'session end'] as const) {
  test(`${reason} closes the Antigravity process, removes its inbox and retains its conversation`, async ($, on) => {
    const h = host(on, [{ role: 'user', text: 'Initial.' }])
    on('tool.call', { tool: 'TaskStop' }, () => ({ result: { stopped: true } }))
    on('session.end', ($, e) => ({ sessionId: e.sessionId }))
    const spawn = { subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never
    await $.agent.spawn(spawn)
    const stream = turn($)
    expect((await stream.next()).value).toMatchObject({ text: expect.stringContaining('(running)') })
    if (reason === 'TaskStop') await $.tool.call({ tool: 'TaskStop', task_id: 'agent-1', tool_use_id: 'stop' } as never)
    else await $.session.end({ reason: 'other', sessionId: 'fixture' } as never)
    const { result } = await drain(stream)
    expect(result.answer).toContain('Antigravity stopped. Thread conv-9 can be resumed.')
    expect(h.store.get('agent:agent-1')).toMatchObject({ thread: 'conv-9' })
    expect(h.lifecycle).toEqual(['closed', 'rm', 'rmdir'])
    expect(h.inboxes.size).toBe(0)
  })
}

test('abandoning the Antigravity step closes its process and removes its inbox', async ($, on) => {
  const h = host(on, [{ role: 'user', text: 'Initial.' }])
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Initial.' } as never)
  const stream = turn($)
  expect((await stream.next()).value).toMatchObject({ text: expect.stringContaining('(running)') })
  await stream.return(undefined as never)
  expect(h.store.get('agent:agent-1')).toMatchObject({ thread: 'conv-9' })
  expect(h.lifecycle).toEqual(['closed', 'rm', 'rmdir'])
  expect(h.inboxes.size).toBe(0)
})

test('agy falls back after a bounded model catalog timeout, then retries and caches the catalog', async ($, on) => {
  let calls = 0
  const { runs } = host(on, [{ role: 'user', text: 'Read.' }], AGY_STREAM, {
    onRun: (argv, timeoutMs) => {
      if (argv[1] !== 'models') return undefined
      expect(timeoutMs).toBe(5000)
      calls++
      if (calls === 1) throw new Error('Mock models command timed out.')
      return { exitCode: 0, stdout: 'claude-opus-5-6-high\tFixture\n', stderr: '' }
    },
  })
  const input = { subagentType: 'agy:opus', permissionMode: 'default', prompt: 'Read.' } as never
  expect((await $.agent.spawn(input)).model).toBe('claude-opus-5-5-high')
  await step($, 0)
  expect(runs[0]?.argv).toContain('claude-opus-5-6-high')
  expect((await $.agent.spawn(input)).model).toBe('claude-opus-5-6-high')
  expect(calls).toBe(2)
})

test('agy resumes a writable conversation with the same permission mode and stdin format', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look.' }]
  const { runs, appends } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Look.', permissionMode: 'default' } as never)
  await step($, 0)
  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Again.' })
  await step($, 0)
  expect(runs[0]?.argv).not.toContain('--conversation')
  expect(runs[1]?.argv).toEqual(expect.arrayContaining(['--sandbox', '--mode', 'accept-edits', '--conversation', 'conv-9']))
  expect(promptOf(appends[1])).toBe('Again.')
})

test('agy uses its sandbox by default and reserves permission bypass for explicit bypass', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'x' }])
  for (const permissionMode of ['auto', 'bypassPermissions', 'default', 'acceptEdits']) {
    await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'x', permissionMode } as never)
    await step($, 0)
  }
  expect(runs.length).toBe(4)
  expect(runs.map(r => r.argv.includes('--dangerously-skip-permissions'))).toEqual([false, true, false, false])
  expect(runs.filter(r => r.argv.includes('--sandbox'))).toHaveLength(3)
  expect(runs[1]?.argv).toContain('{"enableTerminalSandbox":false}')
  for (const [index, network] of [[0, true], [2, false], [3, false]] as const) {
    const argv = runs[index]!.argv
    expect(argv[argv.indexOf('--mode') + 1]).toBe('accept-edits')
    expect(JSON.parse(argv[argv.indexOf('--settings') + 1]!)).toEqual({
      toolPermission: 'proceed-in-sandbox',
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: network ? ['read_url(*)'] : [],
        deny: network ? ['unsandboxed(*)'] : ['unsandboxed(*)', 'read_url(*)'],
      },
    })
  }
})

test('agy retains configured restrictions and journals the launched binary version', async ($, on) => {
  const log = '/home/me/.claude/worker-bridge-logs/agy-bridge-agent-1.abcdefgh.log'
  const { runs, writes } = host(on, [{ role: 'user', text: 'Look.' }], AGY_STREAM, {
    settings: {
      permissions: {
        allow: ['command(*)', 'write_file(*)'],
        ask: ['command(git push)'],
        deny: ['command(sudo)'],
      },
    },
    onRun: argv => {
      if (argv[1] === '--version') return { exitCode: 0, stdout: '1.5.27\n', stderr: '' }
      if (argv[3] === 'worker-bridge-log') return { exitCode: 0, stdout: log + '\n', stderr: '' }
      return undefined
    },
  })
  await $.agent.spawn({ subagentType: 'agy:opus', prompt: 'Look.', permissionMode: 'auto' } as never)
  await step($, 0)

  const argv = runs[0]!.argv
  expect(JSON.parse(argv[argv.indexOf('--settings') + 1]!).permissions).toEqual({
    allow: ['read_url(*)'],
    ask: ['command(git push)'],
    deny: ['unsandboxed(*)', 'command(sudo)'],
  })
  expect(writes.get(log)).toContain(`Worker bridge ${VERSION}; agy: /home/me/.local/bin/agy 1.5.27`)
})

test('the legacy bypass applies outside plan mode', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'Inspect files.' }], AGY_STREAM, { bypass: true })
  const denied = await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Inspect files.', permissionMode: 'plan' } as never)
  expect(denied.deny).toContain('unavailable in read-only permission modes')
  expect(runs).toHaveLength(0)
  await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Inspect files.', permissionMode: 'default' } as never)
  await step($, 0)
  expect(runs[0]?.argv).toContain('--dangerously-skip-permissions')
})

test('effort picks the Gemini variant; max maps to xhigh', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'x' }])
  for (const effort of ['low', 'max'] as const) {
    await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'x', workflow: WORKFLOW, permissionMode: 'default' } as never)
    await step($, 0, effort)
  }
  expect(runs.map(r => r.argv[r.argv.indexOf('--model') + 1])).toEqual(['gemini-4-neon-low', 'gemini-4-neon-xhigh'])
})

test('denied actions with no answer surface as a failure', async ($, on) => {
  host(on, [{ role: 'user', text: 'x' }], () =>
    JSON.stringify({ event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Edit' }] } }) + '\n')
  await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'x', permissionMode: 'default' } as never)
  const { result } = await step($, 0)
  expect(result.answer).toContain('Antigravity exited 0 without an answer')
  expect(result.answer).toContain('Denied actions: Edit')
})

test('a denied Git command explains out-of-workspace metadata for a linked worktree', async ($, on) => {
  const cwd = '/src/repo/.claude/worktrees/x'
  const h = host(on, [{ role: 'user', text: 'Check status.' }], () => JSON.stringify({
    event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [
      { action: 'unsandboxed(git status --short)', display_name: 'git status --short' },
    ] },
  }) + '\n', {
    onRun: argv => argv.includes('--git-common-dir')
      ? { exitCode: 0, stdout: `${cwd}\n/src/repo/.git/worktrees/x\n/src/repo/.git\n`, stderr: '' }
      : undefined,
  })
  await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Check status.', cwd, permissionMode: 'auto' } as never)
  const { result } = await step($, 0)
  expect(result.answer).toContain('Denied actions: git status --short')
  expect(result.answer).toContain('Git metadata outside the Antigravity workspace')
  expect(result.answer).toContain('git --no-optional-locks status --short')
  expect(h.runs[0]?.argv).not.toContain('--add-dir')
})

test('agy starts in its new worktree and removes it through git when clean', async ($, on) => {
  const cmds: string[] = []
  const wtPath = '/src/repo/.claude/worktrees/agy-agent-1'
  const { runs } = host(on, [{ role: 'user', text: 'Inspect.' }], AGY_STREAM, {
    tmpdir: '/tmp/agy-test-tmp',
    onRun: a => {
      if (a[1] === 'models') return { exitCode: 0, stdout: MODELS, stderr: '' }
      if (a.includes('--show-toplevel')) return { exitCode: 0, stdout: '/src/repo\n', stderr: '' }
      if (a.includes('--git-path')) return { exitCode: 0, stdout: '/src/repo/.git/info/exclude\n', stderr: '' }
      if (a[0] === 'sh' && a[3] === 'worker-bridge-worktree') return { exitCode: 0, stdout: '', stderr: '' }
      if (a.includes('HEAD')) return { exitCode: 0, stdout: 'base1\n', stderr: '' }
      if (a.includes('status')) return { exitCode: 0, stdout: '', stderr: '' }
      if (a.includes('worktree') || a[0] === 'rmdir') { cmds.push(a.join(' ')); return { exitCode: 0, stdout: '', stderr: '' } }
      return { exitCode: 1, stdout: '', stderr: '' }
    },
  })
  await $.agent.spawn({
    subagentType: 'agy:neon', prompt: 'Inspect.', cwd: '/src/repo', permissionMode: 'default',
    workflow: WORKFLOW, isolation: 'worktree',
  } as never)

  const { result } = await step($, 0)
  expect(result.answer).toBe('answer 1')
  expect(runs[0]?.cwd).toBe(wtPath)
  expect(cmds).toEqual([
    `git -C /src/repo worktree add --detach ${wtPath} base1`,
    `git -C /src/repo worktree remove ${wtPath}`,
  ])
  expect(cmds.some(c => c.startsWith('rmdir'))).toBe(false)
})

test('a failed agy worktree setup prevents the worker from running in the caller checkout', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'Edit a file.' }], AGY_STREAM, {
    onRun: argv => argv[0] === 'git'
      ? { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' }
      : undefined,
  })
  await $.agent.spawn({
    subagentType: 'agy:neon', prompt: 'Edit a file.', cwd: '/outside', permissionMode: 'default',
    workflow: WORKFLOW, isolation: 'worktree',
  } as never)

  const { result } = await step($, 0)
  expect(result.answer).toContain('Antigravity could not set up the requested worktree. fatal: not a git repository')
  expect(runs).toHaveLength(0)
})

test('agy:sonnet and agy:opus resolve the newest Claude version; effort tops out at high', { options: { sonnet: true } }, async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'x' }])
  const cases = [['sonnet', 'low'], ['sonnet', 'max'], ['opus', 'medium'], ['opus', undefined]] as const
  for (const [fam, effort] of cases) {
    await $.agent.spawn({ subagentType: `agy:${fam}`, prompt: 'x', permissionMode: 'default', workflow: WORKFLOW } as never)
    await step($, 0, effort)
  }
  expect(runs.map(r => r.argv[r.argv.indexOf('--model') + 1])).toEqual([
    'claude-sonnet-5-5-low', 'claude-sonnet-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
  ])
})

test('every registered agent name is valid for the engine (letters, digits, _ or -, up to 64)', async () => {
  expect(agentRegistrations('agy').map(r => r.name)).toEqual(['neon', 'opus'])
  const names = agentRegistrations('agy', { carbon: true, hydrogen: true, sonnet: true }).map(r => r.name)
  expect(names).toEqual(['neon', 'carbon', 'hydrogen', 'sonnet', 'opus'])
  for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/)
})

test('Antigravity on its own adds only its enabled menu and the shared rules', { options: { carbon: true } }, async ($, on) => {
  const registered = new Map<string, string>()
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('agent.register', ($, e) => (registered.set(e.name, e.description), { value: { agent: `agy:${e.name}` } }) as never)
  on('env.get', () => ({ value: undefined }))
  on('tool.describe', ($, e) => ({ description: e.description }))
  await $.session.start({ cwd: '/fixture', surface: null, isInteractive: false })
  const { description } = await $.tool.describe({ tool: 'Agent', description: 'Launch an agent.', provider: { plugin: 'engine', tier: 'core' } })
  expect([...registered.keys()]).toEqual(['neon', 'carbon', 'opus'])
  for (const note of registered.values()) expect(note).toContain('Antigravity budget, low–')
  expect(description).toBe([
    'Launch an agent.\n\n## Choosing a worker\n',
    ...[...registered].map(([name, note]) => `- \`agy:${name}\` — ${note}`),
    '\nVerify with a different model family than the builder. Use SendMessage for follow-ups.',
    'First line `Worker review: standard|adversarial` requests read-only review (agy: edit ban) and findings JSON.',
    'First line `Worker output schema: {json}` enforces structured JSON on any worker call.',
  ].join('\n'))
})

const SCHEMA = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}'
const WORKFLOW = { runId: 'wf_fixture', agentIndex: 1 }

test('Antigravity returns plain Agent schema JSON as text and resumes without the schema', async ($, on) => {
  const prompt = `Worker output schema: ${SCHEMA}\n\nReturn ok.`
  const transcript: Row[] = [{ role: 'user', text: prompt }]
  const { runs, writes, appends } = host(on, transcript, (conversation_id, answer) => [
    { event: 'init', conversation_id, init: {} },
    { event: 'result', result: answer === 'answer 1' ? { status: 'SUCCESS', structured_output: { ok: true } }
      : { status: 'SUCCESS', response: 'plain follow-up' } },
  ].map(event => JSON.stringify(event)).join('\n') + '\n', {
    onRun: argv => argv[0] === 'mktemp' ? { exitCode: 0, stdout: '/tmp/schema-agy-agent\n', stderr: '' } : undefined,
  })
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt } as never)
  expect((await step($, 0)).result).toMatchObject({ answer: '{"ok":true}', toolUses: [] })
  expect(promptOf(runs[0]?.input)).toBe('Return ok.')
  expect(runs[0]?.argv).toEqual(expect.arrayContaining(['--json-schema', '/tmp/schema-agy-agent']))
  expect(writes.get('/tmp/schema-agy-agent')).toBe(SCHEMA)
  expect(appends).toEqual([])

  transcript.push({ role: 'assistant', text: '{"ok":true}' }, { role: 'user', text: 'Summarize.' })
  const follow = $.turn.step({ turnId: 'follow-up', index: 0, model: 'claude', messageCount: 3, agentId: 'agent-1' })
  expect((await drain(follow)).result).toMatchObject({ answer: 'plain follow-up', toolUses: [] })
  expect(runs[1]?.argv).toEqual(expect.arrayContaining(['--conversation', 'conv-9']))
  expect(runs[1]?.argv).not.toContain('--json-schema')
  expect(appends.map(promptOf)).toEqual(['Summarize.'])
})

test('Antigravity refuses read-only reviews and keeps the terminal sandbox for writable reviews', async ($, on) => {
  const prompt = 'Worker review: standard\nCheck changes to src/example.ts.'
  const { runs, writes } = host(on, [{ role: 'user', text: prompt }], () =>
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: { verdict: 'pass', findings: [] } } }) + '\n', {
    bypass: true,
    onRun: argv => argv[0] === 'mktemp' ? { exitCode: 0, stdout: '/tmp/schema-agy-review\n', stderr: '' } : undefined,
  })
  const request = { subagentType: 'agy:neon', prompt }
  const denied = await $.agent.spawn({ ...request, permissionMode: 'plan' } as never)
  expect(denied.deny).toBe('Antigravity workers are unavailable in read-only permission modes. Use a Codex worker for this task.')
  expect(runs).toHaveLength(0)

  for (const permissionMode of ['default', 'acceptEdits', 'auto', 'bypassPermissions']) {
    await $.agent.spawn({ ...request, permissionMode } as never)
    const { result } = await step($, 0)
    const run = runs.at(-1)!
    expect(run.argv).toEqual(expect.arrayContaining(['--sandbox', '--mode', 'accept-edits', '--json-schema', '/tmp/schema-agy-review']))
    expect(run.argv).not.toContain('--dangerously-skip-permissions')
    const settings = JSON.parse(run.argv[run.argv.indexOf('--settings') + 1]!)
    expect(settings).toMatchObject({
      toolPermission: 'proceed-in-sandbox', allowNonWorkspaceAccess: false,
      permissions: permissionMode === 'auto' ? { allow: ['read_url(*)'], deny: ['unsandboxed(*)'] }
        : { allow: [], deny: ['unsandboxed(*)', 'read_url(*)'] },
    })
    expect(promptOf(run.input)).toContain('Do not edit files')
    expect(promptOf(run.input)).toContain('Check changes to src/example.ts.')
    expect(promptOf(run.input)).not.toContain('Worker review:')
    expect(result.toolUses).toEqual([])
    expect(result.answer).toBe('{"verdict":"pass","findings":[]}\n\nAntigravity cannot run read-only; edits were forbidden by instruction, not enforced.')
  }
  expect(JSON.parse(writes.get('/tmp/schema-agy-review')!)).toEqual(REVIEW_SCHEMA)
  expect(writes.get(LOG)).toContain('review: standard')
})

test('Antigravity relays the stream-json structured result as a Workflow tool call', async ($, on) => {
  const commands: string[][] = []
  const { runs, writes } = host(on, [], () =>
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: { ok: true } } }) + '\n', {
    onRun: argv => {
      if (argv[0] === 'mktemp' || argv[0] === 'rm') {
        commands.push([...argv])
        return { exitCode: 0, stdout: argv[0] === 'mktemp' ? '/tmp/schema-agy\n' : '', stderr: '' }
      }
    },
  })
  await $.agent.spawn({
    subagentType: 'agy:neon',
    prompt: `Worker output schema: ${SCHEMA}\n\nReturn ok.`,
    workflow: WORKFLOW,
    permissionMode: 'default',
  } as never)

  const { result } = await step($, 0)
  expect(result.toolUses).toEqual([{ name: 'StructuredOutput', input: { ok: true } }])
  expect(runs[0]?.argv).toEqual(expect.arrayContaining(['--disable-slash-commands', '--json-schema', '/tmp/schema-agy']))
  expect(promptOf(runs[0]?.input)).toBe('Return ok.')
  expect(writes.get('/tmp/schema-agy')).toBe(SCHEMA)
  expect(commands[1]).toEqual(['rm', '-f', '--', '/tmp/schema-agy'])
})

test('a mid-run message for a plain Agent schema turn is sent in a separate schema invocation', async ($, on) => {
  const h = host(on, [], (_conv, answer) => [
    { event: 'init', conversation_id: 'conv-9', init: {} },
    { event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file' } },
    { event: 'result', result: { status: 'SUCCESS', structured_output: { ok: answer === 'answer 2' } } },
  ].map(event => JSON.stringify(event)).join('\n') + '\n', {
    onRun: argv => argv[0] === 'mktemp'
      ? { exitCode: 0, stdout: '/tmp/schema-agy\n', stderr: '' }
      : undefined,
  })
  await $.agent.spawn({
    subagentType: 'agy:neon', prompt: `Worker output schema: ${SCHEMA}\n\nReturn ok.`,
    permissionMode: 'default',
  } as never)
  const stream = turn($)
  expect((await stream.next()).value).toMatchObject({ text: expect.stringContaining('(running)') })
  expect((await $.session.receive({ agentId: 'agent-1', origin: { kind: 'peer' }, text: 'Set ok to true.' })).consumed)
    .toContain('worker inbox')
  expect(h.appends).toHaveLength(0)
  expect(h.runs).toHaveLength(1)
  const { result } = await drain(stream)
  expect(h.runs.map(run => promptOf(run.input))).toEqual(['Return ok.', 'Set ok to true.'])
  expect(h.runs.every(run => run.argv.includes('--json-schema'))).toBe(true)
  expect(h.runs[1]?.argv).toEqual(expect.arrayContaining(['--conversation', 'conv-9']))
  expect(result.toolUses).toEqual([])
  expect(result.answer).toBe('{"ok":true}')
  expect(h.appends).toHaveLength(0)
})

test('Antigravity uses the structured tool schema when the host exposes it', async ($, on) => {
  const { runs, writes } = host(on, [], () =>
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: { ok: true } } }) + '\n', {
    onRun: argv => argv[0] === 'mktemp'
      ? { exitCode: 0, stdout: '/tmp/schema-agy-tool\n', stderr: '' }
      : undefined,
  })
  await $.agent.spawn({
    subagentType: 'agy:neon', prompt: 'Return ok.', workflow: WORKFLOW, permissionMode: 'default',
  } as never)
  const stream = $.turn.step({
    turnId: 'turn-1', index: 0, model: 'claude', messageCount: 1, agentId: 'agent-1',
    tools: [{ name: 'StructuredOutput', input_schema: JSON.parse(SCHEMA) }],
  } as never)
  let event = await stream.next()
  while (!event.done) event = await stream.next()
  expect(event.value.toolUses).toEqual([{ name: 'StructuredOutput', input: { ok: true } }])
  expect(runs[0]?.argv).toEqual(expect.arrayContaining(['--json-schema', '/tmp/schema-agy-tool']))
  expect(writes.get('/tmp/schema-agy-tool')).toBe(SCHEMA)
})

test('Antigravity reports invalid structured output without submitting tool arguments', async ($, on) => {
  const { runs } = host(on, [], AGY_STREAM, {
    onRun: argv => argv[0] === 'mktemp' || argv[0] === 'rm'
      ? { exitCode: 0, stdout: '/tmp/schema-agy\n', stderr: '' }
      : undefined,
  })
  await $.agent.spawn({
    subagentType: 'agy:neon',
    prompt: `Worker output schema: ${SCHEMA}\n\nReturn ok.`,
    workflow: WORKFLOW,
    permissionMode: 'default',
  } as never)
  const { result } = await step($, 0)
  expect(runs).toHaveLength(1)
  expect(result.toolUses).toEqual([])
  expect(result.answer).toContain('Antigravity did not return a structured JSON object')
})

test('Antigravity denies non-object plain Agent output schemas before launch', async ($, on) => {
  const { runs } = host(on, [])
  const result = await $.agent.spawn({
    subagentType: 'agy:neon', prompt: 'Worker output schema: {"type":"array","items":{"type":"string"}}\nReturn results.',
    permissionMode: 'default',
  } as never)
  expect(result.deny).toContain('root type "object"')
  expect(runs).toHaveLength(0)
})

const PIN = '/fixture/custom cli/agy'

test('Antigravity runs cliPath even when newer than tested and records the resolved version', { options: { cliPath: PIN } }, async ($, on) => {
  const version = '2.10.0'
  let versionProbes = 0
  const log = LOG
  const { runs, writes } = host(on, [{ role: 'user', text: 'Read the fixture.' }], AGY_STREAM, {
    onRun: argv => {
      if (argv[3] === 'worker-bridge-cli-path') {
        expect(argv[4]).toBe(PIN)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (argv[1] === '--version') {
        expect(argv[0]).toBe(PIN)
        versionProbes++
        return { exitCode: 0, stdout: version, stderr: '' }
      }
      if (argv[1] === 'models') expect(argv[0]).toBe(PIN)
      return undefined
    },
  })
  await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Read the fixture.' } as never)
  expect((await step($, 0)).result.answer).toContain('answer 1')
  expect(runs[0]?.argv[5]).toBe(PIN)
  expect(versionProbes).toBe(1)
  expect(writes.get(log)).toContain(`Worker bridge ${VERSION}; agy: ${PIN} ${version}`)
})

for (const [name, version, validationExit, expected] of [
  ['invalid cliPath', '2.10.0', 1, 'must be an absolute path to an executable file'],
  ['old CLI', '0.0.1', 0, 'agy update'],
  ['unreadable version', 'unavailable', 0, undefined],
] as const) {
  test(`Antigravity launch checks ${name}`, { options: { cliPath: PIN } }, async ($, on) => {
    const { runs } = host(on, [{ role: 'user', text: 'Read the fixture.' }], AGY_STREAM, {
      onRun: argv => {
        if (argv[3] === 'worker-bridge-cli-path') return { exitCode: validationExit, stdout: '', stderr: '' }
        if (argv[1] === '--version') return { exitCode: 0, stdout: version, stderr: '' }
        return undefined
      },
    })
    const spawned = await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt: 'Read the fixture.' } as never)
    if (expected) {
      expect(spawned.deny).toContain(PIN)
      expect(spawned.deny).toContain(expected)
      if (name === 'old CLI') expect(spawned.deny).toContain(`reports ${version}. Minimum required is ${CLI_SUPPORT.agy.minimum}.`)
      expect(runs).toHaveLength(0)
    } else {
      expect(spawned.deny).toBeUndefined()
      expect((await step($, 0)).result.answer).toContain('answer 1')
      expect(runs[0]?.argv[5]).toBe(PIN)
    }
  })
}
