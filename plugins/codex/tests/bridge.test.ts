import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { progressOf, runCodex, stopActiveRuns } from '../hooks/bridge/index'

// One controllable child read and a fake interval clock; no real minute waits.
function fixture(backend: 'codex' | 'agy' = 'codex') {
  let now = 0
  let tick: (() => void) | undefined
  let resolve: ((value: any) => void) | undefined
  let queued: any[] = []
  let pulls = 0
  let returns = 0
  let cancelled = false
  const logs: string[] = []
  const child = {
    next: () => {
      pulls++
      return queued.length ? Promise.resolve(queued.shift()) : new Promise<any>(r => { resolve = r })
    },
    return: async () => {
      returns++
      resolve?.({ done: true, value: { code: null, signal: 'SIGTERM' } })
      return { done: true, value: undefined }
    },
  }
  const send = (value: any) => {
    if (resolve) { const r = resolve; resolve = undefined; r(value) }
    else queued.push(value)
  }
  const $ = {
    clock: {
      now: async () => now,
      every: (ms: number, fn: () => void) => {
        expect(ms).toBe(60000)
        tick = fn
        return { cancel: () => { cancelled = true; tick = undefined } }
      },
    },
    fs: { write: async (_: string, text: string) => { logs.push(text) } },
    process: { spawn: () => child },
  } as unknown as EngineInterface
  const controller = new AbortController()
  const threads: string[] = []
  const argv = backend === 'agy' ? ['agy', '--input-format', 'stream-json'] : ['codex', 'exec', '--json', '-']
  const stream = runCodex($, argv, 'private prompt', '/scratch', controller.signal, '/bridge.log', 'test', async t => { threads.push(t) }, undefined, backend)
  const events = (...rows: any[]) => send({ done: false, value: { stream: 'stdout', text: rows.map(x => JSON.stringify(x)).join('\n') + '\n' } })
  const advance = async () => { now += 60000; tick?.(); await Promise.resolve() }
  return { stream, controller, logs, threads, events, send, advance, state: () => ({ pulls, returns, cancelled }) }
}

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }

test('event mapping is concise, includes starts, exit zero and a short output tail', () => {
  expect(progressOf({ type: 'command_execution', command: 'sleep 745' }, true)).toBe('$ sleep 745 (running)\n')
  expect(progressOf({ type: 'command_execution', command: 'ls', exit_code: 0, aggregated_output: 'omit\na\nb\nc\n' })).toBe('$ ls (exit 0)\na\nb\nc\n')
  expect(progressOf({ type: 'file_change', changes: [{ path: 'x.ts' }] }, true)).toBe('editing x.ts\n')
  expect(progressOf({ type: 'agent_message', text: 'x'.repeat(10000) }).length).toBe(802)
  expect(progressOf({ type: 'command_execution', command: 'x'.repeat(10000), aggregated_output: 'y'.repeat(10000) }).length < 1100).toBe(true)
})

test('heartbeats cross 600 seconds with a single pending read; timer cancels at exit', async () => {
  const f = fixture()
  let next = f.stream.next()
  await settle()
  for (let minute = 1; minute <= 13; minute++) {
    await f.advance()
    expect(await next).toEqual({ done: false, value: 'Codex still working…\n' })
    expect(f.state().pulls).toBe(1)
    next = f.stream.next()
    await settle()
  }
  f.events({ type: 'item.completed', item: { type: 'agent_message', text: 'last answer' } })
  expect(await next).toEqual({ done: false, value: 'last answer\n' })
  next = f.stream.next()
  await settle()
  f.send({ done: true, value: { code: 0, signal: null } })
  const result = await next
  expect(result.done).toBe(true)
  expect((result.value as any).answer).toBe('last answer')
  expect(f.state().cancelled).toBe(true)
  expect(f.logs.at(-1)).toContain('[1970-01-01T00:13:00.000Z] exited 0')
})

test('thread is persisted before the first progress yield; abort wakes silence and closes the child', async () => {
  const f = fixture()
  const next = f.stream.next()
  await settle()
  f.events({ type: 'thread.started', thread_id: 'same-thread' }, { type: 'item.started', item: { type: 'command_execution', command: 'sleep 745' } })
  expect((await next).value).toBe('$ sleep 745 (running)\n')
  expect(f.threads).toEqual(['same-thread'])
  expect(f.logs.at(-1)).toContain('thread.started same-thread')
  const waiting = f.stream.next()
  await settle()
  f.controller.abort()
  const stopped = await waiting
  expect(stopped.done).toBe(true)
  expect((stopped.value as any).stopped).toBe(true)
  expect((stopped.value as any).failure).toContain('Codex stopped. Thread same-thread can be resumed.')
  expect(f.state()).toEqual({ pulls: 2, returns: 1, cancelled: true })
  expect(f.logs.at(-1)).toContain('stopped')
})

test('incremental logs and last agent message survive fragmented JSON and missing final newline', async () => {
  const f = fixture()
  let next = f.stream.next()
  await settle()
  expect(f.logs.length).toBe(1)
  f.send({ done: false, value: { stream: 'stdout', text: '{"type":"thread.' } })
  await settle()
  f.send({ done: false, value: { stream: 'stdout', text: 'started","thread_id":"t"}\n' } })
  await settle()
  expect(f.threads).toEqual(['t'])
  expect(f.logs.length).toBe(2)
  f.events({ type: 'item.completed', item: { type: 'agent_message', text: 'interim' } })
  await next
  next = f.stream.next()
  await settle()
  f.send({ done: false, value: { stream: 'stdout', text: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'final' } }) } })
  await settle()
  f.send({ done: true, value: { code: 0, signal: null } })
  expect((await next).value).toBe('final\n')
  expect(((await f.stream.next()).value as any).answer).toBe('final')
})

test('the Antigravity command header omits the prompt', async () => {
  const f = fixture('agy')
  const next = f.stream.next()
  await settle()
  f.send({ done: true, value: { code: 0, signal: null } })
  await next
  expect(f.logs.at(-1)).toContain('$ agy --input-format stream-json')
  expect(f.logs.at(-1)).not.toContain('private prompt')
})

test('nonzero exit and turn.failed beat a partial answer with useful diagnostics', async () => {
  const f = fixture()
  let next = f.stream.next()
  await settle()
  f.events({ type: 'item.completed', item: { type: 'agent_message', text: 'partial' } }, { type: 'turn.failed', error: { message: 'quota exhausted' } })
  await next
  next = f.stream.next()
  await settle()
  f.send({ done: true, value: { code: 1, signal: null } })
  const result = (await next).value as any
  expect(result.failure).toContain('Codex exited 1')
  expect(result.failure).toContain('quota exhausted')
  expect(result.failure).toContain('Bridge log: /bridge.log')
})

test('closing a yielded stream delegates process-group cleanup and cancels its heartbeat', async () => {
  const f = fixture()
  const next = f.stream.next()
  await settle()
  f.events({ type: 'item.started', item: { type: 'command_execution', command: 'sleep 745' } })
  await next
  await f.stream.return(undefined as never)
  expect(f.state()).toEqual({ pulls: 1, returns: 1, cancelled: true })
  expect(f.logs.at(-1)).toContain('stopped')
})

test('stderr diagnostics do not replace a successful last agent message', async () => {
  const f = fixture()
  let next = f.stream.next()
  await settle()
  f.send({ done: false, value: { stream: 'stderr', text: 'warning from resumed interrupted tool' } })
  await settle()
  f.events({ type: 'item.completed', item: { type: 'agent_message', text: 'success' } })
  await next
  next = f.stream.next()
  await settle()
  f.send({ done: true, value: { code: 0, signal: null } })
  const result = (await next).value as any
  expect(result.answer).toBe('success')
  expect(result.failure).toBe('')
  expect(f.logs.at(-1)).toContain('warning from resumed interrupted tool')
})


test('session end flushes stopped and closes a silent child without waiting for another event', async () => {
  const f = fixture()
  const next = f.stream.next()
  await settle()
  f.events({ type: 'thread.started', thread_id: 'session-thread' })
  await settle()
  await stopActiveRuns()
  const result = (await next).value as any
  expect(result.stopped).toBe(true)
  expect(f.threads).toEqual(['session-thread'])
  expect(f.state().returns).toBe(1)
  expect(f.state().cancelled).toBe(true)
  expect(f.logs.some(log => log.includes('stopped (session end)'))).toBe(true)
  expect(f.logs.at(-1)).toContain('stopped')
})


test('a native signal exit logs stopped even when the hook signal has not yet aborted', async () => {
  const f = fixture()
  const next = f.stream.next()
  await settle()
  f.events({ type: 'thread.started', thread_id: 'signal-thread' })
  await settle()
  f.send({ done: true, value: { code: null, signal: 'SIGTERM' } })
  const result = (await next).value as any
  expect(result.stopped).toBe(true)
  expect(result.failure).toContain('Codex stopped. Thread signal-thread can be resumed.')
  expect(f.logs.at(-1)).toContain('stopped')
})
