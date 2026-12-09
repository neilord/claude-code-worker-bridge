import type { EngineInterface } from 'claude-code'
import { transports } from './backends/index'
import type { Run, StreamContext } from './backends/types'
import type { Backend } from './families'
import { messageWakes } from './state'
import { short } from './text'

const activeRuns = new Set<() => Promise<void>>()

export function trackRun(stop: () => Promise<void>) {
  activeRuns.add(stop)
  return () => activeRuns.delete(stop)
}

export async function stopActiveRuns() {
  // SessionEnd has a short shared deadline: start native cleanup and flush
  // the stop marker promptly, rather than waiting out the TERM grace period.
  await Promise.all([...activeRuns].map(stop => stop()))
}

export async function createLog($: EngineInterface, backend: Backend, agentId: string): Promise<string | undefined> {
  try {
    const config = await $.env.get('CLAUDE_CONFIG_DIR')
    const home = config ? undefined : await $.env.get('HOME')
    if (!config && !home) return undefined
    const dir = `${config || `${home}/.claude`}/worker-bridge-logs`
    const prefix = `${backend}-bridge-${agentId.replace(/[^\w-]/g, '_')}`
    const result = await $.process.run(['sh', '-c', [
      'set -eu', 'umask 077',
      'test ! -L "$1"', 'mkdir -p "$1"', 'chmod 700 "$1"',
      'find "$1" -maxdepth 1 -type f \\( -name "codex-bridge-*.log" -o -name "agy-bridge-*.log" \\) -mtime +6 -delete',
      'path=$(mktemp "$1/$2.XXXXXXXX")', 'mv "$path" "$path.log"', 'printf "%s\\n" "$path.log"',
    ].join('\n'), 'worker-bridge-log', dir, prefix])
    const path = result.stdout.trim()
    if (result.exitCode === 0 && path.startsWith(`${dir}/${prefix}.`) && path.endsWith('.log')) return path
  } catch {}
  return undefined
}

export function createJournal($: EngineInterface, log?: string) {
  const journal: string[] = []
  let journalSize = 0
  let flushAt = 0
  let flushing = Promise.resolve()
  return async (text: string, force = false) => {
    if (!log) return
    const now = await $.clock.now()
    const entry = `[${new Date(now).toISOString()}] ${short(text.trimEnd(), 2400)}\n`
    journal.push(entry)
    journalSize += entry.length
    while (journalSize > 250000) journalSize -= journal.shift()!.length
    if (!force && now < flushAt) return
    flushAt = now + 1000
    flushing = flushing.then(() => $.fs.write(log, journal.join('')).catch(() => undefined))
    await flushing
  }
}

// Keep exactly one child read pending across timer ticks. Starting another
// next() on each heartbeat would lose events and queue reads behind silence.
// clock.every runs outside the generator's wait budget and is fakeable in tests.
export async function* runCodex(
  $: EngineInterface,
  argv: string[],
  input: string,
  cwd: string | undefined,
  signal: AbortSignal,
  log: string | undefined,
  note: string,
  onThread: (thread: string) => Promise<void> = async () => {},
  agentId?: string,
  backend: Backend = 'codex',
): AsyncGenerator<string, Run> {
  const stopped = new AbortController()
  signal = AbortSignal.any([signal, stopped.signal])
  const run: Run = { answer: '', usage: { input: 0, cached: 0, output: 0 }, failure: '', stopped: false }
  const record = createJournal($, log)
  let buffered = ''
  let exit: number | null = null
  let endedBySignal = false
  let finished = false
  let messageReceived = false
  let heartbeat = false
  let wake: (() => void) | undefined
  const notify = () => wake?.()
  const messageWake = () => { messageReceived = true; notify() }
  const child = $.process.spawn({ argv, input, ...(cwd ? { cwd } : {}) })
  const timer = $.clock.every(60000, () => { heartbeat = true; notify() })
  const delivery = { queued: messageWake }
  if (agentId) messageWakes.set(agentId, delivery)
  signal.addEventListener('abort', notify, { once: true })
  let closing: Promise<unknown> | undefined
  const close = () => closing ??= child.return(undefined as never).catch(() => undefined)
  const stop = async () => {
    stopped.abort()
    void close()
    await record('stopped (session end)', true)
  }
  const untrack = trackRun(stop)
  let pending: Promise<void> | undefined
  let received: Awaited<ReturnType<typeof child.next>> | undefined
  let readError: unknown
  const read = () => {
    pending = child.next().then(s => { received = s; notify() }, error => { readError = error; notify() })
  }

  const transport = transports[backend]
  const stream: StreamContext = { run, failed: false, onThread, record }
  const event = async (line: string): Promise<string> => {
    let ev: any
    try { ev = JSON.parse(line) } catch { return '' }
    return transport.event(ev, line, stream)
  }
  try {
    await record(`# ${note}; backend: ${backend === 'agy' ? 'agy-stream' : 'codex exec'}\n$ ${argv.join(' ')}\ncwd: ${cwd ?? '(session directory)'}`, true)
    if (log && transport.probeVersion && !signal.aborted) {
      const result = await $.process.run([argv[0]!, '--version'], { cwd, timeoutMs: 2000 }).catch(() => undefined)
      const version = result?.exitCode === 0 ? result.stdout.trim() : ''
      await record(`${backend} binary: ${argv[0]}; version: ${version || 'unavailable'}`, true)
    }
    if (!signal.aborted) read()
    while (!signal.aborted) {
      if (readError) throw readError
      if (messageReceived) {
        messageReceived = false
        yield 'Message received; it will be sent when the current run finishes.\n'
        if (signal.aborted) break
      }
      if (heartbeat) {
        heartbeat = false
        const progress = `${backend === 'agy' ? 'Antigravity' : 'Codex'} still working…\n`
        await record(`heartbeat ${progress}`)
        yield progress
        if (signal.aborted) break
      }
      if (!received) {
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
        continue
      }
      const step = received
      received = undefined
      pending = undefined
      if (step.done) {
        finished = true
        exit = step.value.code
        endedBySignal = step.value.signal !== null
        if (buffered.trim()) {
          const progress = await event(buffered)
          if (progress) yield progress
        }
        break
      }
      if (step.value.stream === 'stderr') {
        run.failure = (run.failure + step.value.text).slice(-4000)
        await record(`stderr ${short(step.value.text, 2000)}`)
      } else {
        buffered += step.value.text
        const lines = buffered.split('\n')
        buffered = lines.pop() ?? ''
        for (const line of lines) {
          if (signal.aborted) break
          const progress = await event(line)
          if (progress) yield progress
        }
      }
      if (!signal.aborted) read()
    }
  } catch (error) {
    stream.failed = !signal.aborted
    if (!signal.aborted) run.failure = `${run.failure}\n${String(error)}`.slice(-4000)
  } finally {
    if (agentId && messageWakes.get(agentId) === delivery) messageWakes.delete(agentId)
    timer.cancel()
    signal.removeEventListener('abort', notify)
    run.stopped = signal.aborted || endedBySignal || !finished
    // Closing the native stream terminates the child. An in-flight read is
    // rejected by next.signal before return(), so it cannot deadlock.
    if (!finished) await close()
    await pending
    untrack()
    await record(run.stopped ? 'stopped' : `exited ${exit}`, true)
  }
  const who = backend === 'agy' ? 'Antigravity' : 'Codex'
  if (run.stopped) run.failure = `${who} stopped. Thread ${run.thread ?? '(not started)'} can be resumed.\n${run.failure.trim()}`
  else if (exit !== 0 || stream.failed || !run.answer)
    run.failure = `${who} exited ${exit ?? 'on a signal'}${run.answer ? '' : ' without an answer'}.\n${run.failure.trim().slice(-2000)}`
  else run.failure = ''
  if (run.failure && log) run.failure += `\nBridge log: ${log}`
  return run
}
