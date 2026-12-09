import { expect, test, mock } from 'claude-code/testing'
import type { On } from 'claude-code'

type Row = { role: 'user' | 'assistant'; text: string }
function host(on: On, rows: Row[], hold = false, check?: (e: any, store: Map<string, unknown>) => void, outcome = { code: 0, signal: null as string | null }) {
  mock.clock(on)
  const store = new Map<string, unknown>()
  const runs: any[] = [], deliveries: any[] = [], logs: string[] = [], api: any[] = []
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', ($, e) => (store.set(e.key, e.value), { value: undefined }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('fs.exists', () => ({ value: false }) as never)
  on('fs.write', ($, e) => (logs.push(e.text), { value: undefined }) as never)
  on('agent.list', () => ({ value: [] }) as never)
  on('session.receive', ($, e) => { deliveries.push(e); return { text: e.text } })
  on('session.messages', ($, e) => ({ value: e.as === 'api' ? api : rows.map(r => ({ ...r, toolUses: [] })) }) as never)
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{"models":[]}', stderr: '' } }) as never)
  on('process.spawn', async function* ($, e) {
    check?.(e, store)
    started()
    runs.push({ argv: e.argv, input: e.input, cwd: e.cwd })
    if (hold && runs.length === 1) await gate
    yield { stream: 'stdout' as const, text: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fresh answer' } }) + '\n' }
    yield { stream: 'stdout' as const, text: JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } }) + '\n' }
    return { value: outcome } as never
  })
  const seed = (id: string) => store.set(`agent:${id}`, { family: 'luna', thread: 'saved-thread', answer: 'old answer' })
  return { store, runs, deliveries, logs, release, running, seed, api }
}
const turn = ($: any, id: string, index = 0) => $.turn.step({ turnId: 'inbox-turn', index, model: 'claude', messageCount: 1, agentId: id })
async function drain(stream: any) {
  const chunks: any[] = []
  while (true) { const s = await stream.next(); if (s.done) return { chunks, result: s.value }; chunks.push(s.value) }
}

test('mid-run receive wakes thinking and the same step runs queued messages in order', async ($, on) => {
  const id = 'inbox-running', rows: Row[] = [{ role: 'user', text: 'Initial task.' }]
  const h = host(on, rows, true); h.seed(id)
  on('tool.list', () => ({ value: [{ name: 'SubagentHandback', description: '', mcp: false }] }) as never)
  const stream = turn($, id), waiting = stream.next()
  await h.running
  expect(h.runs.length).toBe(1)
  const wrapped = 'The coordinator sent a message while you were working:\nFollow up one.'
  expect(await $.session.receive({ agentId: id, origin: { kind: 'coordinator' }, text: wrapped })).toEqual({ text: wrapped })
  expect((await waiting).value).toEqual({ kind: 'thinking', index: 0, text: 'Message received; it will be sent when the current run finishes.\n' })
  await $.session.receive({ agentId: id, origin: { kind: 'peer' }, text: 'A peer session sent a message while you were working:\nFollow up two.' })
  h.release()
  // Both arrive while Codex answers; the same step sends them as one follow-up.
  const result = await drain(stream)
  expect(h.runs.length).toBe(2)
  expect(h.runs[1].input).toBe('Follow up one.\n\nFollow up two.')
  expect(h.runs[1].argv.slice(1, 3)).toEqual(['exec', 'resume']); expect(h.runs[1].argv).toContain('saved-thread')
  expect(result.result.usage).toEqual(expect.objectContaining({ input_tokens: 120, output_tokens: 14, cache_read_input_tokens: 80 }))
  expect(h.store.get(`inbox:${id}`)).toEqual([])
  expect(h.logs.join('\n')).toContain('follow-up of 2 message(s)')
  const report = result.result.toolUses[0].input.message
  expect(report).toContain('fresh answer'); expect(report).toContain('**Follow-up:** Follow up one.')
  // The engine's later re-step, even with the delivery in the transcript, runs nothing again.
  rows.push({ role: 'assistant', text: 'old answer' })
  await drain(turn($, id, 1))
  expect(h.runs.length).toBe(2)
  expect(h.logs.join('\n')).toContain('re-asked; messageCount 1')
})

test('SendMessage to a running agent is captured, sent as a follow-up, and not repeated from the transcript', async ($, on) => {
  const id = 'inbox-sendmessage', rows: Row[] = [{ role: 'user', text: 'Initial task.' }]
  const h = host(on, rows, true); h.seed(id)
  on('tool.call', () => ({ result: { text: 'queued' } }) as never)
  on('tool.list', () => ({ value: [{ name: 'SubagentHandback', description: '', mcp: false }] }) as never)
  const stream = turn($, id), waiting = stream.next()
  await h.running
  await $.tool.call({ tool: 'SendMessage', to: `${id} [ab12cd]`, message: 'Add MIDRUN-OK.' } as never)
  expect((await waiting).value).toEqual(expect.objectContaining({ kind: 'thinking' }))
  h.release()
  const result = await drain(stream)
  expect(h.runs.map(r => r.input)).toEqual(['Initial task.', 'Add MIDRUN-OK.'])
  expect(h.runs[1].argv.slice(1, 3)).toEqual(['exec', 'resume'])
  expect(h.runs[1].argv).toContain('saved-thread')
  expect(result.result.toolUses[0].input.message).toContain('**Follow-up:** Add MIDRUN-OK.')
  rows.push({ role: 'assistant', text: 'old answer' })
  h.api.push({ role: 'assistant', content: [{ type: 'text', text: 'old answer' }] }, { role: 'user', content: [{ type: 'text', text: 'The coordinator sent a message while you were working:\nAdd MIDRUN-OK.\n\nAddress this before completing your current task.' }] })
  await drain(turn($, id, 1))
  expect(h.runs.length).toBe(2)
  expect(h.logs.join('\n')).toContain('re-asked; messageCount 1')
})

test('idle delivery in both receive and trailing rows is sent once', async ($, on) => {
  const id = 'inbox-idle', rows: Row[] = [{ role: 'assistant', text: 'old answer' }, { role: 'user', text: 'Follow up.' }]
  const h = host(on, rows); h.seed(id)
  await $.session.receive({ agentId: id, origin: { kind: 'coordinator' }, text: '  The coordinator sent a message while you were working :\nFollow up.  ' })
  await drain(turn($, id))
  expect(h.runs[0].input).toBe('Follow up.')
  expect(h.store.get(`inbox:${id}`)).toEqual([])
})

test('unrelated receive passes through unchanged without an inbox', async ($, on) => {
  const h = host(on, [])
  const e = { agentId: 'native-other', origin: { kind: 'peer' as const }, text: 'Native message.' }
  expect(await $.session.receive(e)).toEqual({ text: e.text })
  const main = { origin: { kind: 'coordinator' as const }, text: 'Main conversation.' }
  expect(await $.session.receive(main)).toEqual({ text: main.text })
  expect(h.deliveries).toEqual([e, main])
  expect(h.store.has('inbox:native-other')).toBe(false)
  expect(h.store.has('inbox:undefined')).toBe(false)
})

test('a fresh module-memory lookup consumes a persisted inbox before starting the worker', async ($, on) => {
  const id = 'inbox-restored', h = host(on, [{ role: 'assistant', text: 'old answer' }], false, (e, store) => {
    expect(store.get(`inbox:${id}`)).toEqual([])
    expect(e.input).toBe('Restored delivery.')
  }); h.seed(id)
  // Only persistent state exists for this id, as after module reload.
  h.store.set(`inbox:${id}`, ['Restored delivery.'])
  expect((await drain(turn($, id))).result.answer).toBe('fresh answer')
})

test('concurrent receives do not overwrite each other', async ($, on) => {
  const id = 'inbox-concurrent', h = host(on, [{ role: 'assistant', text: 'old answer' }]); h.seed(id)
  await Promise.all(['First.', 'Second.', 'Third.'].map(text => $.session.receive({ agentId: id, origin: { kind: 'coordinator' }, text })))
  await drain(turn($, id))
  expect(h.runs[0].input).toBe('First.\n\nSecond.\n\nThird.')
})


test('failed runs retain their mid-run inbox without starting a follow-up', async ($, on) => {
  const id = 'inbox-failed', h = host(on, [{ role: 'user', text: 'Initial task.' }], true, undefined, { code: 1, signal: null }); h.seed(id)
  const stream = turn($, id), waiting = stream.next()
  await h.running
  await $.session.receive({ agentId: id, origin: { kind: 'coordinator' }, text: 'Pending follow-up.' })
  await waiting
  h.release()
  const result = await drain(stream)
  expect(h.runs.length).toBe(1)
  expect(h.store.get(`inbox:${id}`)).toEqual(['Pending follow-up.'])
  expect(h.store.has(`seen:${id}`)).toBe(false)
  expect(result.result.answer).toContain('Codex exited 1')
})


test('stopped runs retain their mid-run inbox without starting a follow-up', async ($, on) => {
  const id = 'inbox-stopped', h = host(on, [{ role: 'user', text: 'Initial task.' }], true, undefined, { code: 0, signal: 'SIGTERM' }); h.seed(id)
  const stream = turn($, id), waiting = stream.next()
  await h.running
  await $.session.receive({ agentId: id, origin: { kind: 'coordinator' }, text: 'Pending follow-up.' })
  await waiting
  h.release()
  const result = await drain(stream)
  expect(h.runs.length).toBe(1)
  expect(h.store.get(`inbox:${id}`)).toEqual(['Pending follow-up.'])
  expect(h.store.has(`seen:${id}`)).toBe(false)
  expect(result.result.answer).toContain('Codex stopped')
})


test('API-only queued delivery strips the trailer, deduplicates and is marked seen', async ($, on) => {
  const id = 'inbox-api', h = host(on, [{ role: 'assistant', text: 'old answer' }]); h.seed(id)
  const text = 'The coordinator sent a message while you were working:\nAPI delivery.\n\nAddress this before completing your current task.'
  h.api.push({ role: 'assistant', content: [] }, { role: 'user', content: [{ type: 'text', text }, { type: 'text', text }] })
  await drain(turn($, id))
  expect(h.runs[0].input).toBe('API delivery.')
  expect(h.store.get(`seen:${id}`)).toEqual(['API delivery.'])
  await drain(turn($, id, 1))
  expect(h.runs.length).toBe(1)
})
