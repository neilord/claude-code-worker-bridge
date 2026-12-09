import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { VERSION } from '../hooks/bridge/families'

const THREAD = 'app-thread'
const ROOT = '/fixture/claude/worker-bridge-logs'
const REPO = '/fixture/repo'
const WORKFLOW = { id: 'workflow', name: 'typed' }

type FixtureOptions = {
  hold?: boolean
  mismatch?: boolean
  exitOnMismatch?: boolean
  fail?: 'initialize' | 'initialize-timeout' | 'method-not-found' | 'spawn' | 'early-exit' | 'late-exit' | 'turn-error'
  serverRequests?: string[]
  override?: boolean
}

function host(on: On, options: FixtureOptions = {}) {
  const clock = mock.clock(on)
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/claude', HOME: '/fixture/home',
    ...(options.override ? { CLAUDE_WORKER_BYPASS_PERMISSIONS: '1' } : {}) })
  const store = new Map<string, any>()
  const git: string[][] = []
  const runs: { argv: readonly string[]; input?: string; cwd?: string }[] = []
  const writes: any[] = []
  const logs: string[] = []
  const modes = new Map<string, number>()
  const lifecycle: string[] = []
  const rows: { role: string; text: string }[] = []
  let worktree: string | undefined
  let dirty = false
  let inboxCount = 0
  let cwd = REPO
  let wake: (() => void) | undefined
  let finishTurn: (() => void) | undefined
  let initialize!: () => void
  const initializing = new Promise<void>(resolve => { initialize = resolve })
  const inboxes = new Map<string, string>()
  const output: string[] = []
  const emit = (...messages: object[]) => {
    output.push(messages.map(message => JSON.stringify(message)).join('\n') + '\n')
    wake?.()
  }
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', ($, e) => (store.set(e.key, e.value), { value: undefined }) as never)
  on('session.cwd', () => ({ value: cwd }))
  on('agent.spawn', () => ({ agentId: 'app-agent', model: 'inherit' }))
  on('session.messages', ($, e) => ({ value: e.as === 'api'
    ? rows.map(r => ({ role: r.role, content: [{ type: 'text', text: r.text }] }))
    : rows.map(r => ({ ...r, toolUses: [] })) }) as never)
  on('fs.exists', ($, e) => ({ value: e.path === worktree }))
  on('fs.write', ($, e) => {
    expect(e.path.endsWith('.log')).toBe(true)
    logs.push(e.text)
    return { value: undefined }
  })
  on('process.run', ($, e) => {
    const { argv } = e
    const result = (stdout = '', exitCode = 0) => ({
      value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })
    if (argv[3] === 'worker-bridge-log') return result(`${ROOT}/codex-bridge-app-agent.fixture.log\n`)
    if (argv[3] === 'worker-bridge-app-server-inbox') {
      expect(argv[2]).toContain('umask 077')
      expect(argv[2]).toContain('mktemp -d')
      expect(argv[2]).toContain(': > "$dir/inbox"')
      expect(argv[4]).toBe(ROOT)
      const dir = `${ROOT}/codex-app-server.${++inboxCount}`
      modes.set(dir, 0o700)
      modes.set(`${dir}/inbox`, 0o600)
      inboxes.set(`${dir}/inbox`, '')
      return result(`${dir}\n`)
    }
    if (argv[3] === 'worker-bridge-app-server-write') {
      const path = argv[4]!
      expect(modes.get(path)).toBe(0o600)
      expect(argv[2]).toContain('>> "$1"')
      expect(e.init?.stdin?.endsWith('\n')).toBe(true)
      inboxes.set(path, (inboxes.get(path) ?? '') + (e.init?.stdin ?? ''))
      wake?.()
      return result()
    }
    if (argv[0] === 'rm' || argv[0] === 'rmdir') {
      const path = argv.at(-1)!
      inboxes.delete(path)
      modes.delete(path)
      lifecycle.push(`removed ${argv[0]}`)
      return result()
    }
    if (argv[0] === 'git') {
      git.push([...argv])
      if (argv.includes('--show-toplevel')) return result(REPO)
      if (argv.includes('HEAD')) return result('base-1')
      if (argv.includes('info/exclude')) return result(`${REPO}/.git/info/exclude`)
      if (argv.includes('add')) { worktree = argv.at(-2); return result() }
      if (argv.includes('remove')) { worktree = undefined; lifecycle.push('removed worktree'); return result() }
      if (argv.includes('status')) return result(dirty ? '?? marker.txt' : '')
    }
    return result('{"models":[{"slug":"gpt-6.2-sol","visibility":"list"}]}')
  })
  on('process.spawn', async function* ($, e, next) {
    runs.push(e)
    if (e.argv[1] === 'exec') {
      yield { stream: 'stdout', text: '{"type":"item.completed","item":{"type":"agent_message","text":"exec answer"}}\n' }
      return { value: { code: 0, signal: null } }
    }
    if (options.fail === 'spawn') throw new Error('cannot start process')
    const path = e.argv[4]!
    expect(e.argv[2]).toContain('tail -n +1 -f "$1"')
    expect(e.argv[2]).toContain('"$2" app-server --stdio -c "$3"')
    expect(modes.get(path)).toBe(0o600)
    expect(modes.get(path.replace(/\/inbox$/, ''))).toBe(0o700)
    expect(e.input).toBeUndefined()
    let offset = 0
    let turnCount = 0
    let answer = ''
    let completedRequests = 0
    let halted = false
    const turn = () => ({ id: `turn-${turnCount}` })
    const event = (method: string, params: object) => ({ method, params: { threadId: THREAD, turnId: turn().id, ...params } })
    const breakdown = (n: number) => ({ inputTokens: n * 100, cachedInputTokens: n * 40, outputTokens: n * 7, reasoningOutputTokens: n * 2 })
    const usage = (n: number) => event('thread/tokenUsage/updated', { tokenUsage: { total: breakdown(n), last: breakdown(1) } })
    let resumed = false
    const complete = (status = 'completed') => {
      const total = (resumed ? 3 : 0) + turnCount * 2
      if (status === 'completed') emit(
        usage(total - 1), usage(total), usage(total),
        event('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', text: answer } }),
        event('item/completed', { item: { type: 'agentMessage', phase: 'commentary', text: 'a commentary after the final' } }),
      )
      emit(event('turn/completed', { turn: { ...turn(), status, error: status === 'failed' ? { message: 'turn rejected' } : null } }))
    }
    function handle(msg: any) {
      writes.push(msg)
      const reply = (result: object) => emit({ id: msg.id, result })
      const error = (code: number, message: string) => emit({ id: msg.id, error: { code, message } })
      switch (msg.method) {
        case 'initialize':
          initialize()
          if (options.fail === 'initialize-timeout') break
          if (options.fail === 'early-exit') { output.push('worker-bridge app-server exit 2\n'); break }
          if (options.fail === 'initialize') error(-32000, 'initialize rejected')
          else reply({ userAgent: 'fixture' })
          break
        case 'thread/start':
        case 'thread/resume':
          reply({ thread: { id: THREAD }, approvalPolicy: 'never', sandbox: msg.params.sandbox === 'danger-full-access'
            ? { type: 'dangerFullAccess' } : { type: 'workspaceWrite', networkAccess: e.argv.at(-1)?.endsWith('=true') } })
          if (msg.method === 'thread/resume') {
            resumed = true
            emit({ ...usage(3), params: { ...usage(3).params, turnId: 'previous-turn' } })
          }
          break
        case 'turn/start':
          if (options.fail === 'method-not-found') { error(-32601, 'turn/start unknown'); break }
          turnCount++
          answer = msg.params.outputSchema ? '{"ok":true,"note":null}' : `answer ${turnCount}`
          emit(event('turn/started', { turn: { ...turn(), status: 'inProgress' } }))
          reply({ turn: turn() })
          if (options.fail === 'late-exit') { output.push('worker-bridge app-server exit 3\n'); break }
          emit(event('item/started', { item: { type: 'commandExecution', command: 'sleep 12' } }))
          emit(event('item/completed', { item: { type: 'commandExecution', command: 'printf ok', aggregatedOutput: 'ok', exitCode: 0 } }))
          if (options.fail === 'turn-error') complete('failed')
          else if (options.serverRequests) emit(...options.serverRequests.map((method, id) => ({ id: `server-${id}`, method, params: {} })))
          else if (options.hold && turnCount === 1) finishTurn = complete
          else complete()
          break
        case 'turn/steer':
          if (options.mismatch) {
            complete()
            error(-32602, 'expected turn is no longer active')
            if (options.exitOnMismatch) output.push('worker-bridge app-server exit 0\n')
          } else {
            answer = msg.params.input[0].text
            reply({ turnId: turn().id })
          }
          break
        case 'turn/interrupt':
          lifecycle.push('interrupted')
          reply({})
          complete('interrupted')
          break
        default:
          if (typeof msg.id === 'string' && ++completedRequests === options.serverRequests?.length) complete()
      }
    }
    const abort = () => { halted = true; wake?.() }
    next.signal.addEventListener('abort', abort)
    try {
      // Mock tail by consuming new bytes at its current offset, then let the
      // server respond over stdout. Appending through the wrong path stalls it.
      while (!halted) {
        const appended = inboxes.get(path)?.slice(offset) ?? ''
        offset += appended.length
        for (const line of appended.split('\n').filter(Boolean)) handle(JSON.parse(line))
        const chunk = output.shift()
        if (chunk) yield { stream: 'stdout', text: chunk }
        else await new Promise<void>(resolve => { wake = resolve })
      }
      return { value: { code: null, signal: 'SIGTERM' } }
    } finally {
      next.signal.removeEventListener('abort', abort)
      lifecycle.push('child closed')
    }
  })
  return { clock, runs, writes, logs, modes, rows, store, initializing, lifecycle, git,
    finish: () => finishTurn?.(), setCwd: (path: string) => { cwd = path }, setDirty: () => { dirty = true } }
}

const turn = ($: Engine, turnId = 'host-turn') =>
  $.turn.step({ agentId: 'app-agent', turnId, index: 0, model: 'fixture', messageCount: 1, effort: 'low' } as never)
const spawn = ($: Engine, permissionMode?: string, extra: object = {}) =>
  $.agent.spawn({ subagentType: 'codex:sol', prompt: 'Initial fixture task.', permissionMode, ...extra } as never)
async function drain(stream: ReturnType<typeof turn>) {
  const progress: string[] = []
  for (let part = await stream.next(); ; part = await stream.next()) {
    if (part.done) return { progress, result: part.value }
    if (part.value.kind === 'thinking') progress.push(part.value.text)
  }
}

test('app-server handshakes honestly, persists its thread, maps progress and counts cumulative usage once', async ($, on) => {
  const h = host(on)
  await spawn($, 'default')
  const { progress, result } = await drain(turn($))
  expect(h.writes[0]).toEqual({ method: 'initialize', id: 1, params: { clientInfo: { name: 'worker-bridge', title: null, version: VERSION }, capabilities: null } })
  expect(h.writes[1]).toEqual({ method: 'initialized' })
  expect(h.writes[2].params).toEqual({ model: 'gpt-6.2-sol', cwd: REPO, sandbox: 'workspace-write', approvalPolicy: 'never' })
  expect(h.writes[3].params).toEqual({ threadId: THREAD, input: [{ type: 'text', text: 'Initial fixture task.', text_elements: [] }], effort: 'low' })
  expect(h.store.get('agent:app-agent').thread).toBe(THREAD)
  expect(h.runs[0]?.argv).not.toContain('--startup-client-info')
  expect(progress).toContain('$ sleep 12 (running)\n')
  expect(progress).toContain('$ printf ok (exit 0)\nok\n')
  expect(result.answer).toBe('answer 1')
  expect(result.usage).toMatchObject({ input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 14 })
  expect(h.lifecycle).toEqual(['child closed', 'removed rm', 'removed rmdir'])
  expect(h.modes.size).toBe(0)
  expect(h.logs.at(-1)).toContain('backend: codex app-server')
})

for (const mismatch of [false, true]) {
  test(mismatch ? 'a steer mismatch queues exactly one follow-up on the original server'
    : 'SendMessage and session.receive steer the live turn without queueing duplicates', async ($, on) => {
    const h = host(on, { hold: true, mismatch })
    await spawn($, 'default')
    const stream = turn($)
    expect((await stream.next()).value).toMatchObject({ text: '$ sleep 12 (running)\n' })
    const message = { tool: 'SendMessage', to: 'app-agent', message: 'Steering fixture.', tool_use_id: 'delivery' }
    await $.tool.call(message as never)
    await $.tool.call(message as never)
    if (!mismatch) {
      const received = await $.session.receive({ agentId: 'app-agent', origin: { kind: 'peer' }, text: 'Last steering fixture.' })
      expect(received.consumed).toBe('Steered the running Codex turn.')
      h.finish()
    }
    const { progress, result } = await drain(stream)
    const steers = h.writes.filter(m => m.method === 'turn/steer').map(m => m.params)
    const starts = h.writes.filter(m => m.method === 'turn/start').map(m => m.params.input[0].text)
    expect(steers[0]).toMatchObject({ threadId: THREAD, expectedTurnId: 'turn-1' })
    expect(h.runs).toHaveLength(1)
    expect(h.store.get('inbox:app-agent').pending).toEqual([])
    if (mismatch) {
      expect(steers).toHaveLength(1)
      expect(starts).toEqual(['Initial fixture task.', 'Steering fixture.'])
      expect(result.answer).toContain('**Follow-up:** Steering fixture.\n\nanswer 2')
      expect(result.usage).toMatchObject({ input_tokens: 240, cache_read_input_tokens: 160, output_tokens: 28 })
    } else {
      expect(steers).toHaveLength(2)
      expect(starts).toEqual(['Initial fixture task.'])
      expect(progress).toContain('Steered the running Codex turn.\n')
      expect(result.answer).toBe('Last steering fixture.')
    }
  })
}

test('every app-server request fails closed under its original request ID', async ($, on) => {
  const serverRequests = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
    'applyPatchApproval', 'execCommandApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request',
    'item/tool/call', 'attestation/generate', 'account/chatgptAuthTokens/refresh', 'unknown/request']
  const h = host(on, { serverRequests })
  await spawn($, 'default')
  await drain(turn($))
  const replies = h.writes.filter(m => typeof m.id === 'string')
  expect(replies).toHaveLength(serverRequests.length)
  for (let i = 0; i < replies.length; i++) {
    expect(replies[i].id).toBe(`server-${i}`)
    expect(h.logs.at(-1)).toContain(`server request ${serverRequests[i]}`)
  }
  expect(replies.slice(0, 3).map(m => m.result)).toEqual([
    { decision: 'decline' }, { decision: 'decline' }, { permissions: {}, scope: 'turn' },
  ])
  for (const reply of replies.slice(3, 5)) expect(reply.result.decision.denied.rejection).toContain('does not grant')
  for (const reply of replies.slice(5)) {
    expect(reply.result).toBeUndefined()
    expect(reply.error.code).toBe(-32601)
  }
})

test('a queued follow-up resumes through exec when app-server has exited', async ($, on) => {
  const h = host(on, { hold: true, mismatch: true, exitOnMismatch: true })
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  await $.tool.call({ tool: 'SendMessage', to: 'app-agent', message: 'Follow-up fixture.', tool_use_id: 'deliver' } as never)
  const { result } = await drain(stream)
  expect(h.runs.map(r => r.argv[1])).toEqual(['-c', 'exec'])
  expect(h.runs[1]?.argv).toEqual(expect.arrayContaining(['resume', THREAD]))
  expect(h.runs[1]?.input).toBe('Follow-up fixture.')
  expect(result.answer).toContain('**Follow-up:** Follow-up fixture.\n\nexec answer')
})

for (const fail of ['spawn', 'early-exit', 'initialize', 'initialize-timeout', 'method-not-found'] as const) {
  test(`app-server falls back once on ${fail} before a turn starts`, async ($, on) => {
    const h = host(on, { fail })
    await spawn($, 'default')
    const pending = drain(turn($))
    if (fail === 'initialize-timeout') { await h.initializing; await h.clock.advance(10000) }
    const { progress, result } = await pending
    expect(progress).toContain('Codex app-server unavailable; using codex exec.\n')
    expect(h.logs.join('\n')).toContain('app-server fallback')
    expect(h.runs.map(r => r.argv[1])).toEqual(['-c', 'exec'])
    expect(h.runs[1]?.input).toBe('Initial fixture task.')
    expect(h.runs[1]?.argv).not.toContain('resume')
    expect(result.answer).toBe('exec answer')
    expect(h.modes.size).toBe(0)
  })
}

for (const fail of ['late-exit', 'turn-error'] as const) {
  test(`app-server does not fall back after ${fail} on a started turn`, async ($, on) => {
    const h = host(on, { fail })
    await spawn($, 'default')
    const { result } = await drain(turn($))
    expect(h.runs).toHaveLength(1)
    expect(result.answer).toContain(fail === 'late-exit' ? 'app-server exited 3' : 'turn rejected')
    expect(h.store.get('agent:app-agent').thread).toBe(THREAD)
  })
}

test('TaskStop interrupts the turn before closing the process group and removing the inbox', async ($, on) => {
  const h = host(on, { hold: true })
  on('tool.call', { tool: 'TaskStop' }, () => ({ result: { stopped: true } }))
  await spawn($, 'default')
  const stream = turn($)
  expect((await stream.next()).value).toMatchObject({ text: '$ sleep 12 (running)\n' })
  await $.tool.call({ tool: 'TaskStop', task_id: 'app-agent', tool_use_id: 'stop-app' } as never)
  const { result } = await drain(stream)
  expect(h.writes.find(m => m.method === 'turn/interrupt').params).toEqual({ threadId: THREAD, turnId: 'turn-1' })
  expect(h.lifecycle).toEqual(['interrupted', 'child closed', 'removed rm', 'removed rmdir'])
  expect(result.answer).toContain(`Codex stopped. Thread ${THREAD} can be resumed.`)
  expect(h.store.get('agent:app-agent').thread).toBe(THREAD)
})

test('session end interrupts a silent app-server turn and cleans up its inbox', async ($, on) => {
  const h = host(on, { hold: true })
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  await $.session.end({ reason: 'other', sessionId: 'fixture' } as never)
  const { result } = await drain(stream)
  expect(h.lifecycle).toEqual(['interrupted', 'child closed', 'removed rm', 'removed rmdir'])
  expect(result.answer).toContain('Codex stopped.')
})

test('resumed app-server threads retain their policy and exclude previous turns from usage', async ($, on) => {
  const h = host(on)
  await spawn($, 'auto')
  await drain(turn($))
  h.rows.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Follow-up fixture.' })
  await spawn($, 'bypassPermissions', { resume: { agentId: 'app-agent' } })
  const { result } = await drain(turn($, 'new-engine-turn'))
  expect(h.writes.find(m => m.method === 'thread/resume').params).toMatchObject({
    threadId: THREAD, excludeTurns: true, sandbox: 'workspace-write', approvalPolicy: 'never',
  })
  expect(h.runs.every(r => r.argv.at(-1) === 'sandbox_workspace_write.network_access=true')).toBe(true)
  expect(result.usage).toMatchObject({ input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 14 })
})

test('app-server uses the Workflow schema and retains an edited bridge checkout', async ($, on) => {
  const h = host(on)
  const schema = { type: 'object', properties: { ok: { type: 'boolean' }, note: { type: 'string' } }, required: ['ok'] }
  await spawn($, 'default', { prompt: `Worker output schema: ${JSON.stringify(schema)}\n\nReturn ok.`, workflow: WORKFLOW, isolation: 'worktree' })
  h.setDirty()
  const { result, progress } = await drain(turn($))
  expect(h.runs[0]?.cwd).toBe(`${REPO}/.claude/worktrees/codex-app-agent`)
  expect(h.runs[0]?.argv).not.toContain('--worktree')
  const params = h.writes.find(m => m.method === 'turn/start').params
  expect(params.outputSchema).toEqual({ type: 'object', properties: { ok: { type: 'boolean' }, note: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
    required: ['ok', 'note'], additionalProperties: false })
  expect(params.input[0].text).toBe('Return ok.')
  expect(params.effort).toBe('low')
  expect(result.toolUses).toEqual([{ name: 'StructuredOutput', input: { ok: true } }])
  expect(progress.join('')).toContain('Worktree kept with changes')
  expect(h.git.some(cmd => cmd.includes('remove'))).toBe(false)
})

test('clean bridge worktrees are removed after the server closes and recreated for resume', async ($, on) => {
  const h = host(on)
  const path = `${REPO}/.claude/worktrees/codex-app-agent`
  await spawn($, 'acceptEdits', { workflow: WORKFLOW, isolation: 'worktree' })
  await drain(turn($))
  h.rows.push({ role: 'assistant', text: 'answer 1' }, { role: 'user', text: 'Follow up.' })
  await drain(turn($, 'new-engine-turn'))
  expect(h.runs.map(r => r.cwd)).toEqual([path, path])
  expect(h.git.filter(cmd => cmd.includes('worktree')).map(cmd => cmd.slice(4))).toEqual([
    ['add', '--detach', path, 'base-1'], ['remove', path],
    ['add', '--detach', path, 'base-1'], ['remove', path],
  ])
  expect(h.lifecycle).toEqual([
    'child closed', 'removed rm', 'removed rmdir', 'removed worktree',
    'child closed', 'removed rm', 'removed rmdir', 'removed worktree',
  ])
})

test('app-server uses an engine Workflow checkout as exposed', async ($, on) => {
  const h = host(on)
  await spawn($, 'default', { workflow: WORKFLOW, isolation: 'worktree' })
  h.setCwd(`${REPO}/.claude/worktrees/engine-workflow`)
  await drain(turn($))
  expect(h.runs[0]?.cwd).toBe(`${REPO}/.claude/worktrees/engine-workflow`)
  expect(h.git.every(cmd => !cmd.includes('worktree'))).toBe(true)
})

test('explicit codexBackend exec opt-out skips all app-server setup', { options: { codexBackend: 'exec' } }, async ($, on) => {
  const h = host(on)
  await spawn($, 'default')
  expect((await drain(turn($))).result.answer).toBe('exec answer')
  expect(h.runs[0]?.argv).toContain('sandbox_mode="workspace-write"')
  expect(h.writes).toEqual([])
})

for (const mode of ['plan', 'dontAsk', 'unknown', undefined]) {
  test(`auto preserves hardened exec in ${mode ?? 'unset'} mode even with a legacy bypass override`, async ($, on) => {
    const h = host(on, { override: true })
    await spawn($, mode)
    await drain(turn($))
    expect(h.writes).toEqual([])
    expect(h.runs[0]?.argv).toEqual(expect.arrayContaining([
      'exec', 'approval_policy="never"', 'sandbox_mode="read-only"', '--ignore-user-config', '--ignore-rules',
      'mcp_servers={}', 'apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'in_app_browser',
      'image_generation', 'skill_mcp_dependency_install', 'web_search="disabled"',
    ]))
  })
}

test('app-server maps explicit bypass and the legacy writable override to danger-full-access and never approval', async ($, on) => {
  const h = host(on, { override: true })
  for (const mode of ['bypassPermissions', 'acceptEdits']) {
    await spawn($, mode)
    await drain(turn($, mode))
  }
  const starts = h.writes.filter(m => m.method === 'thread/start')
  expect(starts).toHaveLength(2)
  for (const start of starts) expect(start.params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never' })
  expect(h.runs.every(r => !r.argv.includes('--dangerously-bypass-approvals-and-sandbox'))).toBe(true)
})
