import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import { connectCodexAppServer } from '../hooks/bridge/backends/codex-app-server'
import { VERSION } from '../hooks/bridge/families'
import { enqueue, messageWakes, withInbox } from '../hooks/bridge/state'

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
  noEcho?: boolean
  steerError?: 'timeout' | 'unrelated' | 'no-active'
  partialWrite?: 'turn/start' | 'turn/steer'
  wrongPolicy?: 'sandbox' | 'network' | 'approval'
  finishOnInterrupt?: boolean
  holdExit?: boolean
  deadlineLag?: Record<string, number>
}

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { waiting, release }
}

function host(on: On, options: FixtureOptions = {}) {
  const clock = mock.clock(on)
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/claude', HOME: '/fixture/home',
    ...(options.override ? { CLAUDE_WORKER_BYPASS_PERMISSIONS: '1' } : {}) })
  const store = new Map<string, any>()
  const git: string[][] = []
  const runs: { argv: readonly string[]; input?: string; cwd?: string }[] = []
  const writes: any[] = []
  const appends: { message: any; timeoutMs: number; bytes: number }[] = []
  const logCommands: string[] = []
  const logs: string[] = []
  const modes = new Map<string, number>()
  const lifecycle: string[] = []
  const rows: { role: string; text: string }[] = []
  let worktree: string | undefined
  let status = ''
  let inboxCount = 0
  let cwd = REPO
  let wake: (() => void) | undefined
  let finishTurn: (() => void) | undefined
  let initialize!: () => void
  const initializing = new Promise<void>(resolve => { initialize = resolve })
  const steering = gate()
  const exiting = gate()
  const inboxes = new Map<string, string>()
  const output: string[] = []
  const emit = (...messages: object[]) => {
    output.push(messages.map(message => JSON.stringify(message)).join('\n') + '\n')
    wake?.()
  }
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', async ($, e) => {
    const before = store.get(e.key)
    const after = e.value as { toolIds?: string[] }
    const id = after.toolIds?.at(-1)
    if (id && !before?.toolIds?.includes(id) && options.deadlineLag?.[id])
      await clock.advance(options.deadlineLag[id]!)
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('session.cwd', () => ({ value: cwd }))
  on('agent.spawn', () => ({ agentId: 'app-agent', model: 'inherit' }))
  on('session.messages', ($, e) => ({ value: e.as === 'api'
    ? rows.map(r => ({ role: r.role, content: [{ type: 'text', text: r.text }] }))
    : rows.map(r => ({ ...r, toolUses: [] })) }) as never)
  on('fs.exists', ($, e) => ({ value: e.path === worktree }))
  on('fs.write', ($, e) => {
    expect(e.path.endsWith('.log')).toBe(true)
    logs.push(e.text)
    if (/\] stopped\n$/.test(e.text)) lifecycle.push('stop recorded')
    return { value: undefined }
  })
  on('process.run', ($, e) => {
    const { argv } = e
    const result = (stdout = '', exitCode = 0) => ({
      value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })
    if (argv[3] === 'worker-bridge-path') return result(`${argv[5]}\0`)
    if (argv[3] === 'worker-bridge-log') {
      logCommands.push(argv[2]!)
      return result(`${ROOT}/codex-bridge-app-agent.fixture.log\n`)
    }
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
      expect(argv[2]).toContain('cat >> "$1"')
      const stdin = e.init?.stdin!
      expect(stdin.split('\n')).toHaveLength(2)
      expect(stdin.endsWith('\n')).toBe(true)
      const bytes = new TextEncoder().encode(stdin).length
      expect(argv[5]).toBe(String(bytes))
      const message = JSON.parse(stdin)
      appends.push({ message, timeoutMs: e.init?.timeoutMs ?? 0, bytes })
      if (options.partialWrite && message.method === options.partialWrite) {
        inboxes.set(path, (inboxes.get(path) ?? '') + stdin.slice(0, -5))
        wake?.()
        return result('', 1)
      }
      inboxes.set(path, (inboxes.get(path) ?? '') + stdin)
      wake?.()
      return result()
    }
    if (argv[0] === 'rm' || argv[0] === 'rmdir') {
      const path = argv.at(-1)!
      if (argv[1] === '-rf') {
        inboxes.delete(`${path}/inbox`)
        modes.delete(`${path}/inbox`)
        lifecycle.push('removed inbox')
      } else lifecycle.push(`removed ${argv[0]}`)
      inboxes.delete(path)
      modes.delete(path)
      return result()
    }
    if (argv[0] === 'git') {
      git.push([...argv])
      if (argv.includes('--show-toplevel')) return result(REPO)
      if (argv.includes('HEAD')) return result('base-1')
      if (argv.includes('info/exclude')) return result(`${REPO}/.git/info/exclude`)
      if (argv.includes('add')) { worktree = argv.at(-2); return result() }
      if (argv.includes('remove')) { worktree = undefined; lifecycle.push('removed worktree'); return result() }
      if (argv.includes('status')) return result(status)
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
    let partial = ''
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
          reply({ thread: { id: THREAD }, approvalPolicy: options.wrongPolicy === 'approval' ? 'on-request' : 'never',
            sandbox: options.wrongPolicy === 'sandbox' || msg.params.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' }
              : { type: 'workspaceWrite', networkAccess: options.wrongPolicy === 'network' || e.argv.at(-1)?.endsWith('=true') },
          })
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
          steering.release()
          if (options.mismatch) {
            complete()
            error(-32602, 'expected active turn id `turn-1` but found `turn-2`')
            if (options.exitOnMismatch) output.push('worker-bridge app-server exit 0\n')
          } else if (options.steerError === 'no-active') {
            complete()
            error(-32600, 'no active turn to steer')
          } else if (options.steerError === 'unrelated') {
            error(-32000, 'steer response failed')
          } else if (options.steerError === 'timeout') {
            answer = msg.params.input[0].text
          } else {
            const item = { id: 'message-' + msg.id, type: 'userMessage',
              clientId: options.noEcho ? 'some-other-client-id' : msg.params.clientUserMessageId, content: msg.params.input }
            if (!options.noEcho) answer = msg.params.input[0].text
            emit(event('item/started', { item }), event('item/completed', { item }))
            reply({ turnId: turn().id })
          }
          break
        case 'turn/interrupt':
          lifecycle.push('interrupted')
          complete(options.finishOnInterrupt ? 'completed' : 'interrupted')
          reply({})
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
        const lines = (partial + appended).split('\n')
        partial = lines.pop()!
        for (const line of lines.filter(Boolean)) handle(JSON.parse(line))
        const chunk = output.shift()
        if (chunk) yield { stream: 'stdout', text: chunk }
        else await new Promise<void>(resolve => { wake = resolve })
      }
      return { value: { code: null, signal: 'SIGTERM' } }
    } finally {
      next.signal.removeEventListener('abort', abort)
      lifecycle.push('child closed')
      if (options.holdExit) await exiting.waiting
    }
  })
  return { clock, runs, writes, appends, logCommands, logs, modes, rows, store, initializing, lifecycle, git,
    steering: steering.waiting, releaseExit: exiting.release, finish: () => finishTurn?.(),
    setCwd: (path: string) => { cwd = path }, setDirty: (value = '?? marker.txt') => { status = value } }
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
  expect(h.lifecycle).toEqual(['removed inbox', 'child closed'])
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
      expect(progress.filter(text => text === 'Steered the running Codex turn.\n')).toHaveLength(2)
      expect(result.answer).toBe('Last steering fixture.')
    }
  })
}

test('a matching steer reply with no clientId echo is delivered once', async ($, on) => {
  const h = host(on, { hold: true, noEcho: true })
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  const message = { tool: 'SendMessage', to: 'app-agent', message: 'Boundary steer.', tool_use_id: 'boundary' } as never
  expect((await $.tool.call(message)).result).toMatchObject({ message: 'Steered the running Codex turn.' })
  expect((await $.tool.call(message)).result).toMatchObject({ message: 'Message already delivered.' })
  h.finish()
  const { progress, result } = await drain(stream)
  expect(h.writes.filter(m => m.method === 'turn/steer')).toHaveLength(1)
  expect(h.writes.filter(m => m.method === 'turn/start').map(m => m.params.input[0].text))
    .toEqual(['Initial fixture task.'])
  expect(progress).not.toContain('Steered the running Codex turn.\n')
  expect(result.answer).toBe('answer 1')
})

test('a short steer budget leaves the append at least two seconds and an expired delivery queues', async ($, on) => {
  // The engine sets the hook budget: 10 s on Claude Code 2.1.336, 40 s on 2.1.349.
  // The expired lag must outlast both.
  const h = host(on, { hold: true, deadlineLag: { short: 8300, expired: 60000 } })
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  const send = async (id: string, message: string) =>
    (await $.tool.call({ tool: 'SendMessage', to: 'app-agent', message, tool_use_id: id } as never)).result
  expect(await send('short', 'Short budget.')).toMatchObject({ message: 'Steered the running Codex turn.' })
  expect(h.appends.find(a => a.message.method === 'turn/steer')?.timeoutMs).toBeGreaterThanOrEqual(2000)
  expect(await send('expired', 'Expired.')).toMatchObject({ message: 'Message queued in the running worker inbox.' })
  expect(h.appends.filter(a => a.message.method === 'turn/steer')).toHaveLength(1)
  h.finish()
  expect((await drain(stream)).result.answer).toContain('**Follow-up:** Expired.')
})

test('a no-active-turn RPC error queues a steer exactly once', async ($, on) => {
  const h = host(on, { hold: true, steerError: 'no-active' })
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  await $.tool.call({ tool: 'SendMessage', to: 'app-agent', message: 'Try again.', tool_use_id: 'no-active' } as never)
  expect((await drain(stream)).result.answer).toContain('**Follow-up:** Try again.')
  expect(h.writes.filter(m => m.method === 'turn/start')).toHaveLength(2)
})

for (const failure of ['timeout', 'unrelated', 'partial-write'] as const) {
  test(`an ambiguous steer ${failure} is consumed without replay`, async ($, on) => {
    const h = host(on, { hold: true, ...(failure === 'partial-write' ? { partialWrite: 'turn/steer' } : { steerError: failure }) })
    await spawn($, 'default')
    const stream = turn($)
    await stream.next()
    const message = { tool: 'SendMessage', to: 'app-agent', message: 'Maybe delivered.', tool_use_id: 'uncertain' } as never
    const sending = $.tool.call(message)
    if (failure === 'timeout') {
      await h.steering
      await h.clock.advance(4000)
    }
    expect((await sending).result).toMatchObject({ success: true, message: expect.stringContaining('Delivery is uncertain') })
    expect((await $.tool.call(message)).result).toMatchObject({ message: 'Message already delivered.' })
    if (failure !== 'partial-write') h.finish()
    const { result } = await drain(stream)
    expect(h.appends.filter(a => a.message.method === 'turn/steer')).toHaveLength(1)
    expect(h.writes.filter(m => m.method === 'turn/start')).toHaveLength(1)
    expect(h.store.get('inbox:app-agent').pending).toEqual([])
    expect(result.answer).not.toContain('**Follow-up:**')
    if (failure === 'partial-write') expect(result.answer).toContain('Could not append to the Codex app-server inbox')
  })
}

test('waiting for an inbox lock consumes the SendMessage steering deadline', async () => {
  const id = 'budget-agent'
  const locked = gate()
  const entered = gate()
  const inbox = new Map<string, unknown>()
  let now = 1000
  let remaining = Infinity
  const engine = {
    clock: { now: async () => { entered.release(); return now } },
    store: { get: async (key: string) => inbox.get(key), set: async (key: string, value: unknown) => { inbox.set(key, value) } },
  } as unknown as EngineInterface
  const blocker = withInbox(id, () => locked.waiting)
  messageWakes.set(id, { queued: () => {}, send: async (_text, _pending, ms) => { remaining = ms; return false } })
  try {
    const delivery = enqueue(engine, id, 'Queue me.', 'budget-delivery', {
      budget: { ms: 10000, remainingMs: 10000 }, signal: new AbortController().signal,
    })
    await entered.waiting
    now += 9500
    locked.release()
    expect(await delivery).toBe('queued')
    expect(remaining).toBe(500)
    expect(inbox.get(`inbox:${id}`)).toMatchObject({ pending: [{ text: 'Queue me.', toolId: 'budget-delivery' }] })
  } finally {
    locked.release()
    await blocker
    messageWakes.delete(id)
  }
})

for (const partialWrite of [undefined, 'turn/start'] as const) {
  test(partialWrite ? 'a partial large prompt ends app-server without an exec replay'
    : 'large Codex prompts use byte-counted cat appends with a scaled timeout', async ($, on) => {
    const h = host(on, { partialWrite })
    const prompt = 'α'.repeat(80000)
    await spawn($, 'default', { prompt })
    const { result } = await drain(turn($))
    const append = h.appends.find(a => a.message.method === 'turn/start')!
    expect(append.message.params.input[0].text.length).toBe(prompt.length)
    expect(append.bytes).toBeGreaterThan(160000)
    expect(append.timeoutMs).toBeGreaterThan(2000)
    expect(h.runs).toHaveLength(1)
    expect(h.modes.size).toBe(0)
    expect(result.answer).toContain(partialWrite ? 'Could not append to the Codex app-server inbox' : 'answer 1')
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
  expect(replies.slice(0, 2).map(m => m.result)).toEqual([{ decision: 'decline' }, { decision: 'decline' }])
  expect(replies[2]?.result).toBeUndefined()
  expect(replies[2]?.error).toEqual({ code: -32000, message: 'Worker bridge does not grant server requests.' })
  for (const reply of replies.slice(3, 5)) expect(reply.result.decision.denied.rejection).toContain('does not grant')
  for (const reply of replies.slice(5)) {
    expect(reply.result).toBeUndefined()
    expect(reply.error.code).toBe(-32601)
  }
})

for (const wrongPolicy of ['sandbox', 'network', 'approval'] as const) {
  test(`a wrong app-server ${wrongPolicy} is rejected before any turn or fallback`, async ($, on) => {
    const h = host(on, { wrongPolicy })
    await spawn($, 'default')
    const { result } = await drain(turn($))
    expect(result.answer).toContain('did not apply the requested worker permissions')
    expect(h.runs).toHaveLength(1)
    expect(h.writes.some(m => m.method === 'turn/start')).toBe(false)
    expect(h.store.get('agent:app-agent').thread).toBeUndefined()
    expect(h.modes.size).toBe(0)
  })
}

test('a queued follow-up resumes through exec when app-server has exited', async ($, on) => {
  const h = host(on, { hold: true, mismatch: true, exitOnMismatch: true })
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  await $.tool.call({ tool: 'SendMessage', to: 'app-agent', message: 'Follow-up fixture.', tool_use_id: 'deliver' } as never)
  const { result } = await drain(stream)
  expect(h.runs.map(r => r.argv[1])).toEqual(['-c', 'exec'])
  expect(h.runs[1]?.argv).toEqual(expect.arrayContaining(['resume', THREAD]))
  expect(h.runs[1]?.argv).toContain('sandbox_workspace_write.network_access=false')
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
    expect(h.runs[1]?.argv).toContain('sandbox_workspace_write.network_access=false')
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

for (const mode of ['auto', 'acceptEdits'] as const) {
  test(`app-server fallback pins exec network access in ${mode} mode`, async ($, on) => {
    const h = host(on, { fail: 'initialize' })
    await spawn($, mode)
    const { result } = await drain(turn($))
    expect(result.answer).toBe('exec answer')
    expect(h.runs[1]?.argv).toContain(`sandbox_workspace_write.network_access=${mode === 'auto'}`)
  })
}

test('TaskStop blocks a queued follow-up while the active turn finishes before interrupt returns', async ($, on) => {
  const h = host(on, { hold: true, finishOnInterrupt: true })
  on('tool.call', { tool: 'TaskStop' }, () => ({ result: { stopped: true } }))
  await spawn($, 'default')
  const stream = turn($)
  expect((await stream.next()).value).toMatchObject({ text: '$ sleep 12 (running)\n' })
  h.store.set('inbox:app-agent', { pending: [{ text: 'Already queued.' }], transcript: [] })
  const stopping = $.tool.call({ tool: 'TaskStop', task_id: 'app-agent', tool_use_id: 'stop-app' } as never)
  const [{ result }] = await Promise.all([drain(stream), stopping])
  expect(h.writes.find(m => m.method === 'turn/interrupt').params).toEqual({ threadId: THREAD, turnId: 'turn-1' })
  expect(h.writes.filter(m => m.method === 'turn/start')).toHaveLength(1)
  expect(h.lifecycle).toEqual(['interrupted', 'removed inbox', 'stop recorded', 'child closed'])
  expect(h.store.get('inbox:app-agent').pending).toEqual([{ text: 'Already queued.' }])
  expect(result.answer).toContain(`Codex stopped. Thread ${THREAD} can be resumed.`)
  expect(h.store.get('agent:app-agent').thread).toBe(THREAD)
})

test('session end interrupts, unlinks and records the stop before waiting for child exit', async ($, on) => {
  const h = host(on, { hold: true, holdExit: true })
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  try {
    await $.session.end({ reason: 'other', sessionId: 'fixture' } as never)
    expect(h.lifecycle.slice(0, 3)).toEqual(['interrupted', 'removed inbox', 'stop recorded'])
    expect(h.modes.size).toBe(0)
  } finally {
    h.releaseExit()
  }
  const { result } = await drain(stream)
  expect(h.lifecycle).toEqual(['interrupted', 'removed inbox', 'stop recorded', 'child closed'])
  expect(result.answer).toContain('Codex stopped.')
})

test('TaskStop interrupts after an in-flight steer and closes without starting another turn', async ($, on) => {
  const h = host(on, { hold: true, steerError: 'timeout' })
  on('tool.call', { tool: 'TaskStop' }, () => ({ result: { stopped: true } }))
  await spawn($, 'default')
  const stream = turn($)
  await stream.next()
  const sending = $.tool.call({ tool: 'SendMessage', to: 'app-agent', message: 'In flight.', tool_use_id: 'in-flight' } as never)
  await h.steering
  await $.tool.call({ tool: 'TaskStop', task_id: 'app-agent', tool_use_id: 'stop' } as never)
  expect((await sending).result).toMatchObject({ message: expect.stringContaining('Delivery is uncertain') })
  expect((await drain(stream)).result.answer).toContain('Codex stopped.')
  expect(h.writes.filter(m => m.method?.startsWith('turn/')).map(m => m.method))
    .toEqual(['turn/start', 'turn/steer', 'turn/interrupt'])
  expect(h.lifecycle).toEqual(['interrupted', 'removed inbox', 'stop recorded', 'child closed'])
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

test('app-server queues delivery during a plain Agent schema turn and keeps the final answer structured', async ($, on) => {
  const h = host(on, { hold: true })
  const schema = { type: 'object', properties: { ok: { type: 'boolean' }, note: { type: 'string' } }, required: ['ok'] }
  await spawn($, 'default', { prompt: `Worker output schema: ${JSON.stringify(schema)}\n\nReturn ok.` })
  const stream = turn($)
  expect((await stream.next()).value).toMatchObject({ text: '$ sleep 12 (running)\n' })
  const received = await $.session.receive({ agentId: 'app-agent', origin: { kind: 'peer' }, text: 'Confirm ok.' })
  expect(received.consumed).toContain('inbox')
  h.finish()

  const { result } = await drain(stream)
  expect(h.writes.some(m => m.method === 'turn/steer')).toBe(false)
  const starts = h.writes.filter(m => m.method === 'turn/start').map(m => m.params)
  expect(starts.map(p => p.input[0].text)).toEqual(['Return ok.', 'Confirm ok.'])
  expect(starts.map(p => p.outputSchema)).toEqual([0, 1].map(() => ({
    type: 'object', properties: { ok: { type: 'boolean' }, note: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
    required: ['ok', 'note'], additionalProperties: false,
  })))
  expect(h.runs).toHaveLength(1)
  expect(result.answer).toBe('{"ok":true}')
  expect(result.toolUses).toEqual([])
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
    'removed inbox', 'child closed', 'removed worktree',
    'removed inbox', 'child closed', 'removed worktree',
  ])
})

test('a worktree containing only ignored output is kept', async ($, on) => {
  const h = host(on)
  h.setDirty('!! ignored-output/')
  await spawn($, 'default', { workflow: WORKFLOW, isolation: 'worktree' })
  const { result } = await drain(turn($))
  expect(h.git.find(cmd => cmd.includes('status'))).toContain('--ignored')
  expect(h.git.some(cmd => cmd.includes('remove'))).toBe(false)
  expect(result.answer).toContain('Worktree kept with changes')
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
  expect(h.runs[0]?.argv).toContain('sandbox_workspace_write.network_access=false')
  expect(h.writes).toEqual([])
})

test('unknown codexBackend values use exec and are logged', { options: { codexBackend: 'typo' } }, async ($, on) => {
  const h = host(on)
  await spawn($, 'default')
  expect((await drain(turn($))).result.answer).toBe('exec answer')
  expect(h.writes).toEqual([])
  expect(h.logs.at(-1)).toContain('unknown codexBackend "typo"; using codex exec')
})

test('log setup prunes both inbox directory types older than seven days', async ($, on) => {
  const h = host(on)
  await spawn($, 'default')
  await drain(turn($))
  expect(h.logCommands[0]).toContain('-maxdepth 1 -type d')
  expect(h.logCommands[0]).toContain('-name "codex-app-server.*" -o -name "agy.*"')
  expect(h.logCommands[0]).toContain('-mtime +6 -exec rm -rf -- {} +')
})

test('the app-server connection independently refuses read-only modes', () => {
  const engine = {} as EngineInterface
  for (const mode of ['plan', 'dontAsk', 'unknown', undefined]) {
    expect(() => connectCodexAppServer(engine, {
      agentId: 'read-only-fixture', bin: 'codex', mode, signal: new AbortController().signal, onThread: async () => {},
    })).toThrow('requires a writable worker permission mode')
  }
})

for (const phase of ['open', 'configure'] as const) {
  test(`abort during app-server ${phase} cleans up the inbox and prevents turn/start`, async () => {
    const controller = new AbortController()
    const reached = gate()
    const create = gate()
    const methods: string[] = []
    const lifecycle: string[] = []
    const directory = `${ROOT}/codex-app-server.fixture`
    const output: string[] = []
    let wake: (() => void) | undefined
    let terminated = false
    const engine = {
      clock: { now: async () => 0, after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
      fs: { write: async () => {} },
      process: {
        async run(argv: string[], init?: { stdin: string }) {
          if (argv[3] === 'worker-bridge-app-server-inbox') {
            if (phase === 'open') { reached.release(); await create.waiting }
            return { exitCode: 0, stdout: directory + '\n', stderr: '' }
          }
          if (init?.stdin) {
            const message = JSON.parse(init.stdin)
            methods.push(message.method)
            if (message.method === 'initialize') output.push(JSON.stringify({ id: message.id, result: {} }) + '\n')
            if (message.method === 'thread/start') reached.release()
            wake?.()
          }
          if (argv[0] === 'rm' || argv[0] === 'rmdir') lifecycle.push(argv.at(-1)!)
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        spawn() {
          lifecycle.push('spawned')
          return {
            async next() {
              while (!output.length && !terminated) await new Promise<void>(resolve => { wake = resolve })
              return output.length ? { done: false, value: { stream: 'stdout', text: output.shift() } }
                : { done: true, value: { code: null, signal: 'SIGTERM' } }
            },
            async return() { terminated = true; wake?.(); return { done: true } },
          }
        },
      },
    } as unknown as EngineInterface
    const connection = connectCodexAppServer(engine, {
      agentId: `aborted-${phase}`, bin: 'codex', mode: 'default', log: `${ROOT}/fixture.log`,
      signal: controller.signal, onThread: async () => { throw new Error('unexpected thread') },
    })
    const stream = connection.turn('Fixture.', 'abort test')
    const pending = stream.next()
    await reached.waiting
    controller.abort()
    create.release()
    const result = await pending
    await connection.close()
    expect(result.done).toBe(true)
    expect(result.value).toMatchObject({ stopped: true })
    expect(methods).toEqual(phase === 'open' ? [] : ['initialize', 'initialized', 'thread/start'])
    expect(lifecycle).toEqual(phase === 'open' ? [`${directory}/inbox`, directory] : ['spawned', directory])
    expect(terminated).toBe(phase === 'configure')
  })
}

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
