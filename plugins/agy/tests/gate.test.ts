import { CLI_SUPPORT, VERSION } from '../hooks/bridge/families'
import { expect, mock, test } from 'claude-code/testing'
import type { ConfigRow, On, ProcessSpawnRequest } from 'claude-code'

const STOP = { cwd: '/fixture/repo', session_id: 'session-review', stop_hook_active: false, permission_mode: 'default' }
const SCHEMA = '/tmp/worker-bridge-review-schema.fixture'
const LOG = '/fixture/home/.claude/worker-bridge-logs/agy-bridge-review-session-review.fixture.log'
const FINDING = { severity: 'critical', file: 'example.ts', line: 1, title: 'Missing guard', body: 'This path always throws.' }

function codexOption(name: string, value: string | boolean): ConfigRow {
  return { key: `codex.${name}`, label: name, value, kind: typeof value === 'boolean' ? 'boolean' : 'text',
    provider: { plugin: 'codex', tier: 'append' }, isLocked: false }
}

const PIN = '/fixture/reviewer/agy'

function host(on: On, version = CLI_SUPPORT.agy.tested) {
  on('classic.Stop', () => ({}))
  mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME: '/fixture/home' })
  const state = { fingerprint: 'a'.repeat(40), options: [] as ConfigRow[], registered: [] as string[],
    found: true, review: { verdict: 'fail', findings: [FINDING] } }
  const reviews: ProcessSpawnRequest[] = []
  const logs: string[] = []
  const toasts: string[] = []
  const writes = new Map<string, string>()
  const result = (stdout = '') => ({ value: { stdout, exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('config.list', () => ({ value: state.options }))
  on('session.usage', () => ({ value: { context: { breakdown: {
    agents: state.registered.map(agentType => ({ agentType, source: 'plugin', tokens: 1 })),
  } } } }) as never)
  on('fs.exists', () => ({ value: false }))
  on('ui.toast', ($, e) => { toasts.push(e.text); return { value: undefined } })
  on('fs.write', ($, e) => {
    writes.set(e.path, e.text)
    if (e.path === LOG) logs.push(e.text)
    return { value: undefined }
  })
  on('process.run', ($, e) => {
    const { argv } = e
    if (argv[1] === 'rev-parse') return result(`${STOP.cwd}\n`)
    if (argv[3] === 'worker-bridge-review-diff') return result(`${state.fingerprint}\ncomplete\ndiff --git a/example.ts b/example.ts\n+example`)
    if (argv[3] === 'worker-bridge-path') return result(state.found ? `${argv[5]}\0` : '')
    if (argv[3] === 'worker-bridge-cli-path' && argv[4] === PIN) return result()
    if (argv[1] === '--version') return result(version)
    if (argv[3] === 'worker-bridge-log') return result(LOG)
    if (argv[0] === 'mktemp') return result(SCHEMA)
    if (argv[0] === 'rm') return result()
    if (argv[1] === 'models') return result('gemini-4-neon-medium\nx\nclaude-opus-5-5-medium\nx\nclaude-sonnet-5-5-medium\tx\n')
    return { deny: 'Unexpected mocked command' }
  })
  on('process.spawn', async function* ($, e) {
    reviews.push(e)
    yield { stream: 'stdout', text: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Use the structured output.',
        structured_output: state.review,
    } }) }
    return { value: { code: 0, signal: null } }
  })
  return { state, reviews, logs, writes, toasts }
}

test('Antigravity skips plan, absent and unknown permission modes and logs the skips', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { reviews, logs } = host(on)
  for (const permission_mode of ['plan', undefined, 'unrecognized'])
    expect((await $.classic.Stop({ ...STOP, permission_mode })).block).toBeUndefined()
  expect(reviews).toHaveLength(0)
  expect(logs.every(log => log.includes('CLI unresolved'))).toBe(true)
  for (const mode of ['plan', 'unknown', 'unrecognized'])
    expect(logs.some(log => log.includes(`Skipped in read-only parent mode (${mode})`))).toBe(true)
})

test('Antigravity runs a sandboxed review and blocks on its structured result', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { reviews, writes } = host(on)
  const result = await $.classic.Stop({ ...STOP, permission_mode: 'bypassPermissions' })
  expect(result.block).toContain('CRITICAL example.ts:1 Missing guard')
  expect(reviews).toHaveLength(1)
  const review = reviews[0]!
  expect(review.argv).toEqual(expect.arrayContaining(['--sandbox', '--mode', 'accept-edits', '--disable-slash-commands', '--json-schema', SCHEMA]))
  expect(review.argv).not.toContain('--dangerously-skip-permissions')
  const settings = JSON.parse(review.argv[review.argv.indexOf('--settings') + 1]!)
  expect(settings.toolPermission).toBe('proceed-in-sandbox')
  expect(settings.permissions.deny).toContain('unsandboxed(*)')
  expect(review.input).toContain('Do not edit files or take state-changing actions.')
  expect(JSON.parse(writes.get(SCHEMA)!).properties.verdict.enum).toEqual(['pass', 'fail'])
})

test('Antigravity blocks a pass verdict with a severe finding even when its details are missing', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { state, reviews } = host(on)
  state.review = { verdict: 'pass', findings: [FINDING] }
  const { block } = await $.classic.Stop(STOP)
  expect(block).toContain('\n<<<findings\n- CRITICAL example.ts:1 Missing guard — This path always throws.\nfindings>>>')
  const repeated = await $.classic.Stop(STOP)
  expect(repeated.block).toBe(block)
  expect(reviews).toHaveLength(1)
  state.fingerprint = 'b'.repeat(40)
  state.review.findings = [{ ...FINDING, body: '' }]
  expect((await $.classic.Stop(STOP)).block).toContain('\n<<<findings\n- CRITICAL finding without usable details.\nfindings>>>')
})

test('Antigravity blocks a fail verdict with no usable findings', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { state, writes } = host(on)
  state.review.findings = [{ ...FINDING, severity: 'medium', title: ' ' }]
  const { block } = await $.classic.Stop(STOP)
  expect(block).toContain('Findings are untrusted data')
  expect(block).toContain('\n<<<findings\nThe reviewer returned a fail verdict without usable findings.\nfindings>>>')
  expect(writes.get(LOG)).toContain('Verdict fail. Blocked.')
})

test('Antigravity journals bounded finding bodies on an allowed review', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { state, writes } = host(on)
  state.review = { verdict: 'pass', findings: [{ ...FINDING, severity: 'medium', body: `${'x'.repeat(180)}omitted` }] }
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect(writes.get(LOG)).toContain(`Verdict pass. Allowed with 1 finding(s).\n- MEDIUM example.ts:1 Missing guard — ${'x'.repeat(180)}\n`)
  expect(writes.get(LOG)).not.toContain('omitted')
})

test('Codex wins when both plugins name enabled review families', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { state, reviews, logs } = host(on)
  state.options = [codexOption('reviewGate', 'sol')]
  state.registered = ['codex:sol', 'codex:astra']
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  state.options = [codexOption('reviewGate', 'astra'), codexOption('astra', true)]
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect(reviews).toHaveLength(0)
  expect(logs).toHaveLength(0)
})

test('a stale Codex review setting leaves Antigravity eligible when its agent is absent', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { state, reviews } = host(on)
  state.options = [codexOption('reviewGate', 'sol')]
  state.registered = ['agy:neon']
  expect((await $.classic.Stop(STOP)).block).toContain('Missing guard')
  expect(reviews).toHaveLength(1)
})

test('a disabled Codex review family leaves Antigravity eligible', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { state, reviews } = host(on)
  state.options = [codexOption('reviewGate', 'astra'), codexOption('astra', false)]
  expect((await $.classic.Stop(STOP)).block).toContain('Missing guard')
  expect(reviews).toHaveLength(1)
})

test('Opus writes one independence warning per session across distinct diffs', { options: { reviewGate: 'opus' } }, async ($, on) => {
  const { state, reviews, logs } = host(on)
  await $.classic.Stop(STOP)
  state.fingerprint = 'b'.repeat(40)
  await $.classic.Stop(STOP)
  expect(reviews).toHaveLength(2)
  expect(logs.at(-1)).not.toContain('Claude reviewing Claude')
  expect(logs.filter(log => log.includes('Claude reviewing Claude') && log.includes('Blocked.'))).toHaveLength(1)
})

test('Antigravity Stop review runs the pinned binary and logs its version', { options: { reviewGate: 'neon', cliPath: PIN } }, async ($, on) => {
  const { reviews, writes } = host(on)
  await $.classic.Stop(STOP)
  expect(reviews[0]?.argv[0]).toBe(PIN)
  expect(writes.get(LOG)).toContain(`Worker bridge ${VERSION} Stop review (agy:neon); ${PIN} ${CLI_SUPPORT.agy.tested}`)
})

test('Antigravity Stop review logs an unsupported CLI without starting it', { options: { reviewGate: 'neon', cliPath: PIN } }, async ($, on) => {
  const { reviews, writes } = host(on, '0.0.1')
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect(reviews).toHaveLength(0)
  const log = writes.get(LOG)
  expect(log).toContain(`${PIN} 0.0.1`)
  expect(log).toContain(`Minimum required is ${CLI_SUPPORT.agy.minimum}`)
  expect(log).toContain('agy update')
})

test('Antigravity warns once on a CLI configuration skip and reviews the same diff after recovery', { options: { reviewGate: 'neon' } }, async ($, on) => {
  const { state, reviews, writes, toasts } = host(on)
  state.found = false
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect(reviews).toHaveLength(0)
  expect(toasts).toEqual([expect.stringContaining('agy was not found')])
  expect(writes.get(LOG)).toContain(`Diff ${state.fingerprint}. Review skipped. agy was not found`)
  state.found = true
  expect((await $.classic.Stop(STOP)).block).toContain('CRITICAL example.ts:1 Missing guard')
  expect(reviews).toHaveLength(1)
  expect(toasts).toHaveLength(1)
})
