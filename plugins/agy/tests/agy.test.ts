import { expect, test, mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { agentRegistrations } from '../hooks/bridge'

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

function host(
  on: On,
  transcript: Row[],
  stream = AGY_STREAM,
  opts?: { tmpdir?: string; bypass?: boolean; onRun?: (argv: readonly string[]) => { exitCode: number; stdout: string; stderr: string } | undefined },
) {
  mock.clock(on)
  const store = new Map<string, unknown>()
  const runs: { argv: readonly string[]; input?: string; cwd?: string }[] = []
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', ($, e) => (store.set(e.key, e.value), { value: undefined }) as never)
  const env = {
    HOME: '/home/me',
    TMPDIR: opts?.tmpdir,
    CLAUDE_WORKER_BYPASS_PERMISSIONS: opts?.bypass ? '1' : undefined,
  }
  on('env.get', ($, e) => ({ value: env[e.name as keyof typeof env] }) as never)
  on('fs.write', () => ({ value: undefined }) as never)
  on('fs.exists', () => ({ value: false }) as never)
  on('process.run', ($, e) => ({ value: opts?.onRun?.(e.argv) ?? { exitCode: 0, stdout: MODELS, stderr: '' } }) as never)
  on('session.messages', ($, e) =>
    (e.as === 'api'
      ? { value: transcript.map(m => ({ role: m.role, content: [{ type: 'text', text: m.text }] })) }
      : { value: transcript.map(m => ({ role: m.role, text: m.text, toolUses: [] })) }) as never,
  )
  on('agent.spawn', () => ({ model: 'inherit', agentId: 'agent-1' }))
  on('process.spawn', async function* ($, e) {
    runs.push({ argv: e.argv, input: e.input, cwd: e.cwd })
    yield { stream: 'stdout' as const, text: stream('conv-9', `answer ${runs.length}`) }
    return { value: { code: 0, signal: null } } as never
  })
  return { runs }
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

test('an agy:* subagent runs the agy CLI on the tier model matching its effort, prompt in -p', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'Make a.txt.' }])
  const spawned = await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Make a.txt.' } as never)
  expect(spawned.model).toBe('gemini-4-neon-high')

  const { result, chunks } = await step($, 0)

  expect(result.answer).toBe('answer 1')
  expect(result.usage?.model).toBe('gemini-4-neon-high')
  expect(result.usage?.input_tokens).toBe(60)
  expect(result.usage?.cache_read_input_tokens).toBe(40)
  expect(runs[0]?.argv.slice(-2)).toEqual(['-p', 'Make a.txt.'])
  expect(runs[0]?.argv).toContain('stream-json')
  expect(runs[0]?.argv).toContain('--sandbox')
  expect(chunks[0]).toEqual({ kind: 'thinking', index: 0, text: 'write_file /w/a.txt (running)\n' })
})

test('agy retains plan mode when resuming a conversation', async ($, on) => {
  const transcript: Row[] = [{ role: 'user', text: 'Look.' }]
  const { runs } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'agy:carbon', prompt: 'Look.', permissionMode: 'plan' } as never)
  await step($, 0)
  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Again.' })
  await step($, 0)

  expect(runs[0]?.argv).not.toContain('--conversation')
  expect(runs[0]?.argv).toEqual(expect.arrayContaining(['--sandbox', '--mode', 'plan']))
  expect(runs[1]?.argv).toEqual(expect.arrayContaining(['--sandbox', '--mode', 'plan', '--conversation', 'conv-9']))
  expect(runs[1]?.argv.slice(-2)).toEqual(['-p', 'Again.'])
})

test('agy uses its sandbox by default and reserves permission bypass for explicit bypass', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'x' }])
  for (const permissionMode of ['auto', 'bypassPermissions', 'default', 'acceptEdits', 'plan', undefined]) {
    await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'x', permissionMode } as never)
    await step($, 0)
  }
  expect(runs.length).toBe(6)
  expect(runs.map(r => r.argv.includes('--dangerously-skip-permissions'))).toEqual([false, true, false, false, false, false])
  expect(runs.filter(r => r.argv.includes('--sandbox'))).toHaveLength(5)
  expect(runs[0]?.argv).toEqual(expect.arrayContaining(['--mode', 'auto']))
  expect(runs[3]?.argv).toEqual(expect.arrayContaining(['--mode', 'accept-edits']))
  expect(runs[4]?.argv).toEqual(expect.arrayContaining(['--mode', 'plan']))
})

test('the legacy bypass is available by explicit environment opt-in', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'Inspect files.' }], AGY_STREAM, { bypass: true })
  await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Inspect files.', permissionMode: 'plan' } as never)
  await step($, 0)
  expect(runs[0]?.argv).toContain('--dangerously-skip-permissions')
  expect(runs[0]?.argv).not.toContain('--mode')
})

test('effort picks the Gemini variant; max maps to xhigh', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'x' }])
  on('tool.call', () => ({ result: { text: 'launched' } }) as never)
  for (const [effort, tool_use_id] of [['low', 't1'], ['max', 't2']] as const) {
    await $.tool.call({ tool: 'Agent', subagent_type: 'agy:neon', description: 'd', prompt: 'x', effort, tool_use_id } as never)
    await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'x', toolUseId: tool_use_id, tool_use_id } as never)
    await step($, 0)
  }
  expect(runs.map(r => r.argv[r.argv.indexOf('--model') + 1])).toEqual(['gemini-4-neon-low', 'gemini-4-neon-xhigh'])
})

test('denied actions with no answer surface as a failure', async ($, on) => {
  host(on, [{ role: 'user', text: 'x' }], () =>
    JSON.stringify({ event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Edit' }] } }) + '\n')
  await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'x' } as never)
  const { result } = await step($, 0)
  expect(result.answer).toContain('Antigravity exited 0 without an answer')
  expect(result.answer).toContain('Denied actions: Edit')
})

test('agy starts in its new worktree and removes it through git when clean', async ($, on) => {
  const cmds: string[] = []
  const wtPath = '/tmp/agy-test-tmp/agy-worktree-agent-1'
  const { runs } = host(on, [{ role: 'user', text: 'Inspect.' }], AGY_STREAM, {
    tmpdir: '/tmp/agy-test-tmp',
    onRun: a => {
      if (a[1] === 'models') return { exitCode: 0, stdout: MODELS, stderr: '' }
      if (a.includes('--show-toplevel')) return { exitCode: 0, stdout: '/src/repo\n', stderr: '' }
      if (a.includes('HEAD')) return { exitCode: 0, stdout: 'base1\n', stderr: '' }
      if (a.includes('status')) return { exitCode: 0, stdout: '', stderr: '' }
      if (a.includes('worktree') || a[0] === 'rmdir') { cmds.push(a.join(' ')); return { exitCode: 0, stdout: '', stderr: '' } }
      return { exitCode: 1, stdout: '', stderr: '' }
    },
  })
  const calls: any[] = []
  on('tool.call', ($, e) => (calls.push(e), { result: { text: 'launched' } }) as never)
  await $.tool.call({ tool: 'Agent', subagent_type: 'agy:neon', description: 'd', prompt: 'Inspect.', isolation: 'worktree' } as never)
  expect(calls[0]?.isolation).toBeUndefined()
  await $.agent.spawn({ tool_use_id: calls[0]?.tool_use_id, subagentType: 'agy:neon', prompt: 'Inspect.', cwd: '/src/repo' } as never)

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
  on('tool.call', () => ({ result: { text: 'launched' } }) as never)
  await $.tool.call({ tool: 'Agent', subagent_type: 'agy:neon', description: 'Edit', prompt: 'Edit a file.', isolation: 'worktree', tool_use_id: 'isolated' } as never)
  await $.agent.spawn({ tool_use_id: 'isolated', subagentType: 'agy:neon', prompt: 'Edit a file.', cwd: '/outside' } as never)

  const { result } = await step($, 0)
  expect(result.answer).toContain('Antigravity could not set up the requested worktree. fatal: not a git repository')
  expect(runs).toHaveLength(0)
})

test('agy:sonnet and agy:opus resolve the newest Claude version; effort tops out at high', async ($, on) => {
  const { runs } = host(on, [{ role: 'user', text: 'x' }])
  on('tool.call', () => ({ result: { text: 'launched' } }) as never)
  const cases = [['sonnet', 'low', 't1'], ['sonnet', 'max', 't2'], ['opus', 'medium', 't3'], ['opus', undefined, 't4']] as const
  for (const [fam, effort, id] of cases) {
    await $.tool.call({ tool: 'Agent', subagent_type: `agy:${fam}`, description: 'd', prompt: 'x', effort, tool_use_id: id } as never)
    await $.agent.spawn({ subagentType: `agy:${fam}`, prompt: 'x', toolUseId: id, tool_use_id: id } as never)
    await step($, 0)
  }
  expect(runs.map(r => r.argv[r.argv.indexOf('--model') + 1])).toEqual([
    'claude-sonnet-5-5-low', 'claude-sonnet-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
  ])
})

test('every registered agent name is valid for the engine (letters, digits, _ or -, up to 64)', async () => {
  const names = agentRegistrations('agy').map(r => r.name)
  expect(names).toEqual(['neon', 'carbon', 'hydrogen', 'sonnet', 'opus'])
  for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/)
})
