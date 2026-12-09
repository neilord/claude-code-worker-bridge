import { expect, test, mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { agentRegistrations } from '../hooks/bridge/index'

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
  opts?: { tmpdir?: string; bypass?: boolean; settings?: object; onRun?: (argv: readonly string[]) => { exitCode: number; stdout: string; stderr: string } | undefined },
) {
  mock.clock(on)
  const store = new Map<string, unknown>()
  const runs: { argv: readonly string[]; input?: string; cwd?: string }[] = []
  const writes = new Map<string, string>()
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
  return { runs, writes }
}

function promptOf(input?: string): string {
  const event = JSON.parse(input!)
  expect(event.event).toBe('user')
  return event.message.content[0].text
}

async function step($: Engine, index: number, effort?: 'low' | 'medium' | 'max') {
  const stream = $.turn.step({ turnId: 'turn-1', index, model: 'claude', messageCount: 1, agentId: 'agent-1', effort })
  const chunks: unknown[] = []
  while (true) {
    const s = await stream.next()
    if (s.done) return { chunks, result: s.value }
    chunks.push(s.value)
  }
}

test('agy disables slash expansion even when the brief starts with a slash command', async ($, on) => {
  const prompt = '/swarm is a literal string in this brief.'
  const { runs } = host(on, [{ role: 'user', text: prompt }])
  const spawned = await $.agent.spawn({ subagentType: 'agy:neon', permissionMode: 'default', prompt } as never)
  expect(spawned.model).toBe('gemini-4-neon-high')

  const { result, chunks } = await step($, 0)

  expect(result.answer).toBe('answer 1')
  expect(result.usage?.model).toBe('gemini-4-neon-high')
  expect(result.usage?.input_tokens).toBe(60)
  expect(result.usage?.cache_read_input_tokens).toBe(40)
  expect(runs[0]?.argv).not.toContain(prompt)
  expect(promptOf(runs[0]?.input)).toBe(prompt)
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

test('agy retries model discovery after a failed CLI call, then caches the catalog', async ($, on) => {
  let calls = 0
  const { runs } = host(on, [{ role: 'user', text: 'Read.' }], AGY_STREAM, {
    onRun: argv => {
      if (argv[1] !== 'models') return undefined
      calls++
      return calls === 1
        ? { exitCode: 1, stdout: 'temporary error', stderr: '' }
        : { exitCode: 0, stdout: 'claude-opus-5-6-high\tFixture\n', stderr: '' }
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
  const { runs } = host(on, transcript)
  await $.agent.spawn({ subagentType: 'agy:neon', prompt: 'Look.', permissionMode: 'default' } as never)
  await step($, 0)
  transcript.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Again.' })
  await step($, 0)
  expect(runs[0]?.argv).not.toContain('--conversation')
  expect(runs[1]?.argv).toEqual(expect.arrayContaining(['--sandbox', '--mode', 'accept-edits', '--conversation', 'conv-9']))
  expect(promptOf(runs[1]?.input)).toBe('Again.')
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
  expect(writes.get(log)).toContain('agy binary: agy; version: 1.5.27')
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
    '\nVerify with a different model family than the builder. Workers process follow-ups between runs.',
  ].join('\n'))
})

const SCHEMA = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}'
const WORKFLOW = { runId: 'wf_fixture', agentIndex: 1 }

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

test('Antigravity denies non-object Workflow output schemas before launch', async ($, on) => {
  const { runs } = host(on, [])
  const result = await $.agent.spawn({
    subagentType: 'agy:neon', prompt: 'Worker output schema: {"type":"array","items":{"type":"string"}}\nReturn results.',
    permissionMode: 'default', workflow: WORKFLOW,
  } as never)
  expect(result.deny).toContain('root type "object"')
  expect(runs).toHaveLength(0)
})
