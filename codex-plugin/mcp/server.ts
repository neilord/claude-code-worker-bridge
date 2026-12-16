import { randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { agyReadOnly, killChildren, startCli, workers, type Progress, type Turn } from './cli.ts'
import { authority, object, type Authority } from './policy.ts'

const { version } = JSON.parse(readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'))
const efforts = ['low', 'medium', 'high', 'xhigh', 'max']
const maxRun = 7200
const property = (type: string) => ({ type })
const string = property('string')
const boolean = property('boolean')
const timeout = (maximum: number, defaultValue: number) => ({ type: 'integer', minimum: 1, maximum, default: defaultValue })

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }
}

const tools = [
  tool('spawn_worker', 'Start a Claude or Antigravity worker. Blocking calls return one final answer.\n' +
    Object.entries(workers).map(([name, role]) => `${name}: ${role}`).join('\n'), {
    worker: { type: 'string', enum: Object.keys(workers) }, prompt: string,
    effort: { type: 'string', enum: efforts }, wait: { ...boolean, default: true }, timeout_sec: timeout(maxRun, maxRun),
  }, ['worker', 'prompt']),
  tool('wait_workers', 'Collect finished worker turns. The wait deadline leaves unfinished workers running.', {
    ids: { type: 'array', items: string, minItems: 1 }, timeout_sec: timeout(3600, 600),
  }, ['ids']),
  tool('send_worker', 'Send a follow-up in the same session. A busy worker processes it after its current turn.', {
    id: string, message: string, wait: { ...boolean, default: true },
  }, ['id', 'message']),
  tool('stop_worker', 'Stop the worker process group and clear queued turns. A worker with a session ID can resume.', { id: string }, ['id']),
  tool('list_workers', 'List worker IDs, types, statuses, and short initial prompts in this Codex session.', {}, []),
]

const instructions = 'Use spawn_worker to delegate to Claude or Antigravity. Claude suits UI and architecture; Antigravity Gemini provides independent verification and helps when Codex is rate-limited. Each blocking call delivers the final answer in one result. Workers use the Claude subscription or Antigravity budget. Set effort. For parallel work, spawn with wait:false, then use wait_workers. Resume with send_worker.'

type Status = 'running' | 'finished' | 'failed' | 'stopped'
type Result = { status: Exclude<Status, 'running'>; text: string; isError?: true }
type Job = {
  prompt: string; policy: Authority; seconds: number; controller: AbortController
  progress: Set<Progress>; done: Promise<Result>; finish: (result: Result) => void
}
type Worker = {
  id: string; prompt: string; launch: Authority; seconds: number; turn: Turn
  status: Status; current?: Job; queue: Job[]; last?: Result; log?: string
}
const registry = new Map<string, Worker>()

function record(worker: Worker, line: string, header = false) {
  if (!worker.log) {
    const directory = join(process.env.PLUGIN_DATA || join(homedir(), '.codex'), process.env.PLUGIN_DATA ? 'logs' : 'worker-bridge-logs')
    mkdirSync(directory, { mode: 0o700, recursive: true })
    if (!lstatSync(directory).isDirectory()) throw new Error('Worker log path must be a directory.')
    chmodSync(directory, 0o700)
    const log = join(directory, `worker-bridge-${worker.id}.log`)
    writeFileSync(log, `Worker bridge ${version}; ${header ? line : `CLI unavailable; worker ${worker.turn.worker}; effort: ${worker.turn.effort ?? 'default'}; mode: ${worker.turn.mode ?? worker.launch.mode}`}\n`,
      { mode: 0o600, flag: 'wx' })
    worker.log = log
    if (header) return
  }
  appendFileSync(worker.log, line + '\n')
}

function outcome(worker: Worker, status: Result['status'], answer: string): Result {
  const { turn } = worker
  return {
    status,
    text: `${answer}\n\nWorker ${worker.id}: ${turn.worker}; model: ${turn.model ?? 'unresolved'}; effort: ${turn.effort ?? 'default'}; mode: ${turn.mode ?? worker.launch.mode}; session: ${turn.session ?? 'unavailable'}; usage: ${JSON.stringify(turn.usage ?? null)}${turn.cost === undefined ? '' : `; USD: ${turn.cost}`}; log: ${worker.log ?? 'unavailable'}`,
    ...(status === 'failed' ? { isError: true as const } : {}),
  }
}

function stop(worker: Worker) {
  worker.current?.controller.abort(new Error('Worker stopped.'))
  worker.status = 'stopped'
  const result = stopped(worker)
  worker.last = result
  for (const job of worker.queue.splice(0)) job.finish(result)
  return result
}

function stopped(worker: Worker) {
  return outcome(worker, 'stopped', worker.turn.session
    ? 'Worker stopped. Resume it with send_worker.'
    : 'Worker stopped before a session ID was available. Start a new worker to continue.')
}

async function execute(worker: Worker, job: Job) {
  const signal = job.controller.signal
  const deadline = setTimeout(() => job.controller.abort(new Error(`Worker timed out after ${job.seconds}s. Use send_worker to resume if a session ID is available.`)), job.seconds * 1000)
  const progress = (message: string) => {
    for (const send of job.progress) send(message)
  }
  progress(`Starting ${worker.turn.worker}`)
  worker.turn.usage = undefined
  worker.turn.cost = undefined
  let status: Result['status'] = 'finished'
  let message: string
  try {
    message = await startCli(worker.turn, job.prompt, job.policy, signal, progress, (line, header) => record(worker, line, header))
  } catch (error) {
    status = worker.status === 'stopped' ? 'stopped' : 'failed'
    message = error instanceof Error ? error.message : String(error)
  } finally {
    clearTimeout(deadline)
  }
  try {
    // CLI diagnostics, prompts, arguments supplied by the model and answers may contain secrets.
    record(worker, `Turn ${status}`)
  } catch (error) {
    if (status === 'finished') {
      status = 'failed'
      message = `Could not write worker log: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return status === 'stopped' ? stopped(worker) : outcome(worker, status, message)
}

function next(worker: Worker) {
  if (worker.current) return
  const job = worker.queue.shift()
  if (!job) return
  worker.current = job
  worker.status = 'running'
  void execute(worker, job).then(result => {
    worker.current = undefined
    worker.last = result
    worker.status = result.status
    job.finish(result)
    if (worker.queue.length && !worker.turn.session) {
      const failure = outcome(worker, 'failed', 'The initial turn did not start a resumable session. Start a new worker.')
      for (const pending of worker.queue.splice(0)) pending.finish(failure)
    }
    next(worker)
  })
}

function submit(worker: Worker, prompt: string, policy: Authority) {
  const { promise, resolve } = Promise.withResolvers<Result>()
  const job: Job = { prompt, policy, seconds: worker.seconds, controller: new AbortController(), progress: new Set(), done: promise, finish: resolve }
  worker.queue.push(job)
  next(worker)
  return job
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} must be a non-empty string.`)
  return value
}

function seconds(value: unknown, fallback: number, maximum: number) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum)
    throw new Error(`timeout_sec must be an integer between 1 and ${maximum}.`)
  return value
}

function getWorker(id: unknown) {
  const worker = registry.get(requiredText(id, 'id'))
  if (!worker) throw new Error('Unknown worker ID. Use list_workers to see workers in this Codex session.')
  return worker
}

function checkLaunch(worker: string, policy: Authority) {
  if (worker.startsWith('agy:') && policy.mode === 'read-only') throw new Error(agyReadOnly)
}

const resultText = (text: string) => ({ content: [{ type: 'text', text }] })
const resultData = (data: object) => ({ ...resultText(JSON.stringify(data)), structuredContent: data })
const render = (result: Result) => ({ ...resultText(result.text), ...(result.isError ? { isError: true } : {}) })

async function call(name: string, args: Record<string, unknown>, meta: Record<string, unknown>, progress: Progress) {
  const definition = tools.find(tool => tool.name === name)
  if (!definition) throw new Error(`Unknown tool: ${name}`)
  for (const field of Object.keys(args)) {
    if (!Object.hasOwn(definition.inputSchema.properties, field)) throw new Error(`Unknown argument: ${field}`)
  }
  if (args.wait !== undefined && typeof args.wait !== 'boolean') throw new Error('wait must be a boolean.')
  if (name === 'spawn_worker' || name === 'send_worker') {
    if (Number(process.env.WORKER_BRIDGE_DEPTH) >= 1) throw new Error('Recursive worker launch refused. Run this tool from the top-level Codex session.')
    let worker: Worker
    let prompt: string
    let policy: Authority
    if (name === 'spawn_worker') {
      const selected = requiredText(args.worker, 'worker')
      if (!Object.hasOwn(workers, selected)) throw new Error('Choose a worker from the spawn_worker menu.')
      if (args.effort !== undefined && (typeof args.effort !== 'string' || !efforts.includes(args.effort)))
        throw new Error('effort must be low, medium, high, xhigh, or max.')
      prompt = requiredText(args.prompt, 'prompt')
      policy = authority(meta)
      checkLaunch(selected, policy)
      worker = { id: randomUUID(), prompt: prompt.replace(/\s+/g, ' ').slice(0, 100), launch: policy,
        seconds: seconds(args.timeout_sec, maxRun, maxRun), turn: { worker: selected, effort: args.effort as string | undefined },
        status: 'running', queue: [] }
      registry.set(worker.id, worker)
    } else {
      worker = getWorker(args.id)
      if ((!worker.current || worker.status === 'stopped') && !worker.turn.session)
        throw new Error('This worker has no resumable session. Start a new worker.')
      prompt = requiredText(args.message, 'message')
      policy = authority(meta, worker.launch)
      checkLaunch(worker.turn.worker, policy)
    }
    const job = submit(worker, prompt, policy)
    if (args.wait === false) return resultData({ id: worker.id })
    progress(worker.current === job ? `Running ${worker.turn.worker}` : `Queued follow-up for ${worker.turn.worker}`)
    job.progress.add(progress)
    try { return render(await job.done) } finally { job.progress.delete(progress) }
  }
  if (name === 'stop_worker') {
    const worker = getWorker(args.id)
    const active = worker.current
    const result = stop(worker)
    return render(active ? await active.done : result)
  }
  if (name === 'list_workers') return resultData({ workers: [...registry.values()].map(worker =>
    ({ id: worker.id, worker: worker.turn.worker, status: worker.status, prompt: worker.prompt })) })

  if (!Array.isArray(args.ids) || !args.ids.length) throw new Error('ids must be a non-empty array of worker IDs.')
  const waitFor = [...new Set(args.ids.map(getWorker))]
  const duration = seconds(args.timeout_sec, 600, 3600)
  const entries = waitFor.map(worker => ({ worker, job: worker.queue.at(-1) ?? worker.current, result: undefined as Result | undefined }))
  const pending = entries.map(async entry => {
    entry.job?.progress.add(progress)
    entry.result = entry.job ? await entry.job.done : entry.worker.last
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([Promise.all(pending), new Promise<void>(resolve => { timer = setTimeout(resolve, duration * 1000) })])
  } finally {
    clearTimeout(timer)
    for (const { job } of entries) job?.progress.delete(progress)
  }
  return resultData({ workers: entries.map(({ worker, result }) => ({
    id: worker.id, worker: worker.turn.worker, ...(result ?? { status: 'running' }),
  })) })
}

function send(message: object) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}

async function request(line: string) {
  let input: Record<string, unknown>
  try { input = object(JSON.parse(line)) } catch {
    return send({ id: null, error: { code: -32700, message: 'Parse error' } })
  }
  const { id, method } = input
  if (id === undefined && typeof method === 'string') return
  if (input.jsonrpc !== '2.0' || (typeof id !== 'string' && typeof id !== 'number') || typeof method !== 'string')
    return send({ id: null, error: { code: -32600, message: 'Invalid request' } })
  const params = object(input.params)
  if (method === 'initialize') return send({ id, result: {
    protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(String(params.protocolVersion))
      ? params.protocolVersion : '2025-11-25',
    serverInfo: { name: 'worker-bridge', version },
    capabilities: { tools: {}, experimental: { 'codex/sandbox-state': {} } }, instructions,
  } })
  if (method === 'ping') return send({ id, result: {} })
  if (method === 'tools/list') return send({ id, result: { tools } })
  if (method !== 'tools/call') return send({ id, error: { code: -32601, message: 'Method not found' } })
  const meta = object(params._meta)
  const progressToken = meta.progressToken
  let count = 0
  const progress: Progress = message => {
    if (typeof progressToken === 'number' || typeof progressToken === 'string') {
      send({ method: 'notifications/progress', params: { progressToken, progress: ++count, message } })
    }
  }
  const heartbeat = setInterval(() => progress('Still waiting for workers…'), 30_000)
  try {
    const result = await call(requiredText(params.name, 'name'), object(params.arguments), meta, progress)
    send({ id, result })
  } catch (error) {
    send({ id, result: { ...resultText(error instanceof Error ? error.message : String(error)), isError: true } })
  } finally {
    clearInterval(heartbeat)
  }
}

function shutdown() {
  killChildren()
  process.exit()
}

process.on('SIGTERM', shutdown)
process.on('exit', killChildren)
process.stdout.on('error', shutdown)
createInterface({ input: process.stdin }).on('line', line => { void request(line) }).on('close', shutdown)
