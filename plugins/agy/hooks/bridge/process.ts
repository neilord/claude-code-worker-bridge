import type { EngineInterface } from 'claude-code'
import { AGY_EOF, AGY_EXIT, AGY_QUEUED, agyInboxCommand, agyUserLine } from './backends/agy-stream'
import { transports } from './backends/index'
import { createTailInbox } from './backends/tail-inbox'
import type { Run, StreamContext } from './backends/types'
import type { Backend } from './families'
import { flushInbox, messageWakes } from './state'
import { followUpAnswer, short } from './text'
import { externalGitMetadata } from './worktree'

const activeRuns = new Set<() => Promise<void>>()
const AGY_CLOSE_GRACE_MS = 5000
class AgyDeliveryExpired extends Error {}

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
      'find "$1" -maxdepth 1 -type d \\( -name "codex-app-server.*" -o -name "agy.*" \\) -mtime +6 -exec rm -rf -- {} +',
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
  queueAgyTurns = false,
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
  let agyQueued = false
  let heartbeat = false
  let wake: (() => void) | undefined
  const notify = () => wake?.()
  const messageWake = () => { messageReceived = true; notify() }
  let inbox: Awaited<ReturnType<typeof createTailInbox>> | undefined
  let opening: Promise<void> | undefined
  let child = queueAgyTurns ? undefined : $.process.spawn({ argv, input, ...(cwd ? { cwd } : {}) })
  const followUps: string[] = []
  const answers: string[] = []
  let appendError: unknown
  let agyExited = false
  let completed = false
  let closeTimer: ReturnType<EngineInterface['clock']['after']> | undefined
  let closeExpired = false
  const append = async (text: string, due = Infinity) => {
    await inbox!.append(agyUserLine(text), async () => {
      if (due !== Infinity && await $.clock.now() >= due) throw new AgyDeliveryExpired()
      signal.throwIfAborted()
      followUps.push(text)
    })
    agyQueued = true
    notify()
  }
  const timer = $.clock.every(60000, () => { heartbeat = true; notify() })
  let closing: Promise<unknown> | undefined
  const close = () => closing ??= (async () => {
    if (opening) await opening.catch(() => undefined)
    if (!finished) await child?.return(undefined as never).catch(() => undefined)
    await inbox?.remove()
  })()
  const stop = async (reason: string) => {
    stopped.abort()
    const cleanup = close()
    await record(`stopped (${reason})`, true)
    if (queueAgyTurns) await cleanup
  }
  const delivery = {
    queued: messageWake,
    send: queueAgyTurns ? async (text: string, hasPending: boolean, remainingMs: number) => {
      if (!child || hasPending || signal.aborted || agyExited || appendError || remainingMs < 1500) return false
      const due = remainingMs === Infinity ? Infinity : await $.clock.now() + remainingMs - 1000
      try { await append(text, due) } catch (error) {
        if (error instanceof AgyDeliveryExpired) return false
        // The write may have reached agy. End the run rather than replay it.
        appendError = error
        notify()
        return 'unconfirmed' as const
      }
      return true
    } : undefined,
    interrupt: queueAgyTurns ? () => stop('TaskStop') : undefined,
  }
  if (agentId) messageWakes.set(agentId, delivery)
  signal.addEventListener('abort', notify, { once: true })
  const untrack = trackRun(() => stop('session end'))
  let pending: Promise<void> | undefined
  let received: Awaited<ReturnType<NonNullable<typeof child>['next']>> | undefined
  let readError: unknown
  const read = () => {
    pending = child!.next().then(s => { received = s; notify() }, error => { readError = error; notify() })
  }

  const transport = transports[backend]
  const stream: StreamContext = { run, failed: false, onThread, record }
  const event = async (line: string): Promise<string> => {
    if (queueAgyTurns && line.startsWith(AGY_EXIT)) {
      agyExited = true
      exit = Number(line.slice(AGY_EXIT.length))
      return ''
    }
    let ev: any
    try { ev = JSON.parse(line) } catch { return '' }
    const progress = await transport.event(ev, line, stream)
    if (queueAgyTurns && ev?.event === 'result' && ev.result) {
      if (answers.length > followUps.length) throw new Error('Antigravity sent a result without a matching user line.')
      answers.push(run.answer)
      stream.failed ||= !run.answer
    }
    return progress
  }
  try {
    if (queueAgyTurns && !signal.aborted) {
      opening = (async () => {
        const parent = log ? log.slice(0, log.lastIndexOf('/')) : (await $.env.get('TMPDIR'))?.replace(/\/+$/, '') || '/tmp'
        inbox = await createTailInbox($, parent, 'agy', 'Antigravity')
        if (signal.aborted) return
        await inbox.append(input)
        if (!signal.aborted) child = $.process.spawn({ argv: agyInboxCommand(inbox.path, argv), cwd })
      })()
      await opening
    }
    await record(`# ${note}; backend: ${backend === 'agy' ? 'agy-stream' : 'codex exec'}\n$ ${argv.join(' ')}\ncwd: ${cwd ?? '(session directory)'}`, true)
    if (log && transport.probeVersion && !signal.aborted) {
      const result = await $.process.run([argv[0]!, '--version'], { cwd, timeoutMs: 2000 }).catch(() => undefined)
      const version = result?.exitCode === 0 ? result.stdout.trim() : ''
      await record(`${backend} binary: ${argv[0]}; version: ${version || 'unavailable'}`, true)
    }
    if (!signal.aborted) read()
    while (!signal.aborted) {
      if (closeExpired) {
        await record('Antigravity did not exit within 5 seconds of EOF; closing the process group.', true)
        exit = 0
        break
      }
      if (appendError) throw appendError
      if (readError) throw readError
      if (agyQueued) {
        agyQueued = false
        yield AGY_QUEUED + '\n'
        if (signal.aborted) break
      }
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
      if (agyExited) break
      if (!completed && queueAgyTurns && agentId && answers.length === followUps.length + 1) {
        completed = await flushInbox($, agentId, signal, () =>
          !appendError && answers.length === followUps.length + 1, stream.failed ? undefined : append)
        if (completed) {
          closeTimer = $.clock.after(AGY_CLOSE_GRACE_MS, () => { closeExpired = true; notify() })
          await inbox!.append(AGY_EOF)
        }
      }
      if (!signal.aborted && !appendError) read()
    }
  } catch (error) {
    stream.failed = !signal.aborted
    if (!signal.aborted) run.failure = `${run.failure}\n${String(error)}`.slice(-4000)
  } finally {
    if (agentId && messageWakes.get(agentId) === delivery) messageWakes.delete(agentId)
    timer.cancel()
    closeTimer?.cancel()
    signal.removeEventListener('abort', notify)
    run.stopped = signal.aborted || endedBySignal || (!queueAgyTurns && !finished)
    // Closing the native stream terminates the child. An in-flight read is
    // rejected by next.signal before return(), so it cannot deadlock.
    if (!finished || inbox) await close()
    await pending
    untrack()
    await record(run.stopped ? 'stopped' : completed ? 'Antigravity closed after all turn results' : `exited ${exit}`, true)
  }
  if (agyQueued && !run.stopped) yield AGY_QUEUED + '\n'
  if (queueAgyTurns && !run.stopped) {
    if (answers.length !== followUps.length + 1) {
      stream.failed = true
      run.failure += `\nReceived ${answers.length} of ${followUps.length + 1} Antigravity turn results.`
    }
    run.answer = answers.reduce((text, answer, index) =>
      index === 0 ? answer : text + followUpAnswer(followUps[index - 1] ?? '', answer), '')
  }
  const who = backend === 'agy' ? 'Antigravity' : 'Codex'
  const denied = stream.deniedActions?.length ? `\nDenied actions: ${short(stream.deniedActions.join(', '), 2000)}` : ''
  if (run.stopped) run.failure = `${who} stopped. Thread ${run.thread ?? '(not started)'} can be resumed.\n${run.failure.trim()}${denied}`
  else if (exit !== 0 || stream.failed || !run.answer) {
    const metadata = stream.deniedGit && argv.includes('--sandbox') && await externalGitMetadata($, cwd)
      ? '\nThis linked worktree keeps Git metadata outside the Antigravity workspace. The sandbox can block Git operations that write there. To check status without refreshing the on-disk index, use git --no-optional-locks status --short.'
      : ''
    const hasAnswer = queueAgyTurns ? answers.some(Boolean) : !!run.answer
    const outcome = queueAgyTurns && !child ? 'Antigravity could not start the worker stream.'
      : `${who} exited ${exit ?? 'on a signal'}${hasAnswer ? '' : ' without an answer'}.`
    const summary = `${outcome}\n${run.failure.trim().slice(-2000)}${denied}${metadata}`
    run.failure = queueAgyTurns && followUps.length && hasAnswer ? `${run.answer.trimEnd()}\n\n${summary}` : summary
  }
  else run.failure = ''
  if (run.failure && log) run.failure += `\nBridge log: ${log}`
  return run
}
