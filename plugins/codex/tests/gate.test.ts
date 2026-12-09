import { expect, mock, test } from 'claude-code/testing'
import type { On, ProcessRunInit } from 'claude-code'
import { REVIEW_SCHEMA } from '../hooks/bridge/schema'

const STOP = { cwd: '/fixture/repo/subdir', session_id: 'session-review', stop_hook_active: false }
const SCHEMA = '/tmp/worker-bridge-review-schema.fixture'
const LOG = '/fixture/home/.claude/worker-bridge-logs/codex-bridge-review-session-review.fixture.log'
const finding = (severity: string) => ({ severity, file: 'src/example.ts', line: 7, title: 'Lost update', body: 'The write can race.\nThe previous value is lost.' })
const events = (answer: unknown) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } })

function host(on: On) {
  on('classic.Stop', () => ({}))
  mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME: '/fixture/home', CLAUDE_WORKER_BYPASS_PERMISSIONS: '1' })
  const state = {
    repo: true, diff: 'diff --git a/src/example.ts b/src/example.ts\n+example\ndiff --git a/new.txt b/new.txt\n+untracked text',
    fingerprint: 'a'.repeat(40), truncated: false,
    output: events({ verdict: 'pass', findings: [] }), timeout: false,
  }
  const commands: (readonly string[])[] = []
  const reviews: { argv: readonly string[]; init?: ProcessRunInit }[] = []
  const removed: string[] = []
  const writes = new Map<string, string>()
  const toasts: string[] = []
  const result = (stdout = '', exitCode = 0) => ({ value: { stdout, exitCode, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('fs.exists', () => ({ value: false }))
  on('fs.write', ($, e) => { writes.set(e.path, e.text); return { value: undefined } })
  on('ui.toast', ($, e) => { toasts.push(e.text); return { value: undefined } })
  on('process.run', ($, e) => {
    const { argv, init } = e
    commands.push(argv)
    if (argv[1] === 'rev-parse') return state.repo ? result('/fixture/repo\n') : result('', 128)
    if (argv[3] === 'worker-bridge-review-diff')
      return result(state.diff ? `${state.fingerprint}\n${state.truncated ? 'truncated' : 'complete'}\n${state.diff}` : '')
    if (argv[3] === 'worker-bridge-log') return result(LOG)
    if (argv[0] === 'mktemp') return result(SCHEMA)
    if (argv[0] === 'rm') { removed.push(argv.at(-1)!); return result() }
    if (argv[1] === 'debug') return result('{"models":[{"slug":"gpt-6.1-sol"},{"slug":"gpt-6-luna"}]}')
    if (argv[1] === 'exec') {
      reviews.push({ argv, init })
      return state.timeout ? { deny: 'Process timed out after 480000 ms' } : result(state.output)
    }
    return { deny: 'Unexpected mocked command' }
  })
  return { state, commands, reviews, removed, writes, toasts }
}

test('the default Stop review gate is off', async ($, on) => {
  const { commands } = host(on)
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect(commands).toHaveLength(0)
})

test('an unknown Codex review family is ignored', { options: { reviewGate: 'unknown' } }, async ($, on) => {
  const { commands } = host(on)
  await $.classic.Stop(STOP)
  expect(commands).toHaveLength(0)
})

test('a disabled opt-in Codex review family is ignored', { options: { reviewGate: 'luna' } }, async ($, on) => {
  const { commands } = host(on)
  await $.classic.Stop(STOP)
  expect(commands).toHaveLength(0)
})

test('an enabled opt-in Codex review family is selected', { options: { reviewGate: 'luna', luna: true } }, async ($, on) => {
  const { reviews } = host(on)
  await $.classic.Stop(STOP)
  expect(reviews[0]?.argv).toContain('gpt-6-luna')
})

test('Stop skips the loop guard and subagents before inspecting Git', { options: { reviewGate: 'sol' } }, async ($, on) => {
  const { commands } = host(on)
  await $.classic.Stop({ ...STOP, stop_hook_active: true })
  await $.classic.Stop({ ...STOP, agent_id: 'subagent-fixture' })
  expect(commands).toHaveLength(0)
})

test('Stop skips non-repositories and clean working trees', { options: { reviewGate: 'sol' } }, async ($, on) => {
  const { state, commands, reviews } = host(on)
  state.repo = false
  await $.classic.Stop(STOP)
  expect(commands).toEqual([['git', 'rev-parse', '--show-toplevel']])
  state.repo = true
  state.diff = ''
  await $.classic.Stop(STOP)
  expect(commands.at(-1)?.[3]).toBe('worker-bridge-review-diff')
  expect(reviews).toHaveLength(0)
})

test('a high finding blocks the stop and Codex always runs hardened read-only exec', { options: { reviewGate: 'sol' } }, async ($, on) => {
  const { state, reviews, removed, writes } = host(on)
  state.output = events({ verdict: 'pass', findings: [finding('high'), { ...finding('medium'), title: 'Medium concern' }] })
  state.truncated = true
  const result = await $.classic.Stop({ ...STOP, permission_mode: 'bypassPermissions', agent_type: 'main-fixture' })
  expect(result.block).toContain('HIGH src/example.ts:7 Lost update — The write can race. The previous value is lost.')
  expect(result.block).toContain('false positive')
  expect(result.block).not.toContain('Medium concern')
  expect(reviews).toHaveLength(1)
  const review = reviews[0]!
  expect(review.argv.slice(1, 2)).toEqual(['exec'])
  expect(review.argv).toEqual(expect.arrayContaining([
    'approval_policy="never"', 'sandbox_mode="read-only"', '--ignore-user-config', '--ignore-rules', 'mcp_servers={}',
    'apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'in_app_browser', 'image_generation',
    'skill_mcp_dependency_install', 'web_search="disabled"', '--output-schema', SCHEMA,
  ]))
  expect(review.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(review.init).toEqual(expect.objectContaining({ cwd: '/fixture/repo', timeoutMs: 480000 }))
  expect(review.init?.stdin).toContain('truncated at 96 KiB')
  expect(review.init?.stdin).toContain('untracked text')
  const schema = JSON.parse(writes.get(SCHEMA)!)
  expect(schema).toEqual(REVIEW_SCHEMA)
  expect(schema.additionalProperties).toBe(false)
  expect(schema.properties.findings.items.required).toEqual(['severity', 'file', 'line', 'title', 'body'])
  expect(removed).toEqual([SCHEMA])
})

test('medium findings allow Stop and the same diff is reviewed once per session', { options: { reviewGate: 'sol' } }, async ($, on) => {
  const { state, reviews } = host(on)
  state.output = events({ verdict: 'fail', findings: [finding('medium')] })
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  await $.classic.Stop(STOP)
  expect(reviews).toHaveLength(1)
  state.fingerprint = 'b'.repeat(40)
  await $.classic.Stop(STOP)
  state.fingerprint = 'a'.repeat(40)
  await $.classic.Stop(STOP)
  expect(reviews).toHaveLength(2)
  await $.classic.Stop({ ...STOP, session_id: 'different-session' })
  expect(reviews).toHaveLength(3)
})

test('a reviewer timeout and garbage output allow Stop, log, toast and clean up the schema', { options: { reviewGate: 'sol' } }, async ($, on) => {
  const { state, reviews, removed, writes, toasts } = host(on)
  state.timeout = true
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect(reviews[0]?.init?.timeoutMs).toBe(480000)
  expect(writes.get(LOG)).toContain('timed out')
  state.timeout = false
  state.output = 'garbage output'
  expect((await $.classic.Stop(STOP)).block).toBeUndefined()
  expect(writes.get(LOG)).toContain('Reviewer did not return valid review JSON')
  expect(toasts).toEqual(Array(2).fill('Worker Bridge review failed for codex:sol. Claude can stop.'))
  expect(removed).toEqual([SCHEMA, SCHEMA])
})
