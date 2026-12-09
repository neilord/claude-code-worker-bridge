import type { EngineInterface } from 'claude-code'
import { EFFORTS, VERSION } from '../families'
import { createJournal, trackRun } from '../process'
import { messageWakes } from '../state'
import { short } from '../text'
import { progressOf } from './codex-exec'
import type { ConnectionOptions, Run, Usage, WorkerConnection } from './types'

const EXIT = 'worker-bridge app-server exit '
const PIPELINE = [
  'tail -n +1 -f "$1" | {',
  '"$2" app-server --stdio -c "$3"',
  // The shell can keep waiting on tail after Codex exits without reading.
  `printf "\\n${EXIT}%s\\n" "$?"`,
  '}',
].join('\n')
const FALLBACK = 'Codex app-server unavailable; using codex exec.'
const STEERED = 'Steered the running Codex turn.\n'
const QUEUED = 'Message received; it will be sent when the current run finishes.\n'
const DENIED = 'Worker bridge does not grant server requests.'

type RpcId = string | number
type Pending = { resolve: (result: any) => void; reject: (error: Error) => void }
type Turn = {
  run: Run
  id?: string
  done: boolean
  sending: boolean
  interrupting?: Promise<void>
  progress: string[]
  baseline?: Usage
}

class RpcError extends Error {
  constructor(message: string, readonly code: number) { super(message) }
}

const zeroUsage = (): Usage => ({ input: 0, cached: 0, output: 0 })
const tokens = (value: any): Usage => ({
  input: value?.inputTokens ?? 0,
  cached: value?.cachedInputTokens ?? 0,
  output: value?.outputTokens ?? 0,
})
const difference = (total: Usage, base: Usage): Usage => ({
  input: Math.max(0, total.input - base.input),
  cached: Math.max(0, total.cached - base.cached),
  output: Math.max(0, total.output - base.output),
})

const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }]

function refusal(id: RpcId, method: string) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { id, result: { decision: 'decline' } }
    case 'item/permissions/requestApproval':
      return { id, result: { permissions: {}, scope: 'turn' } }
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { id, result: { decision: { denied: { rejection: DENIED } } } }
    default:
      return { id, error: { code: -32601, message: DENIED } }
  }
}

export function connectCodexAppServer($: EngineInterface, options: ConnectionOptions): WorkerConnection {
  const { agentId, cwd, signal, log, mode } = options
  const record = createJournal($, log)
  const network = mode === 'auto'
  const bypass = mode === 'bypassPermissions'
  const requests = new Map<number, Pending>()
  let sequence = 0
  let writes = Promise.resolve()
  let inboxDir: string | undefined
  let opening: Promise<void> | undefined
  let child: ReturnType<typeof $.process.spawn> | undefined
  let pump: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let stopped = false
  let exited: Error | undefined
  let initializing = true
  let thread = options.thread
  let ready = false
  let totalUsage: Usage | undefined
  let current: Turn | undefined
  let wake: (() => void) | undefined
  let stderr = ''
  const notify = () => wake?.()
  const show = (turn: Turn | undefined, text: string) => {
    if (!turn) return
    turn.progress.push(text)
    if (turn.progress.length > 256) turn.progress.shift()
    notify()
  }

  const write = (message: object, timeoutMs = 2000) => {
    const stdin = JSON.stringify(message) + '\n'
    const written = writes.then(async () => {
      if (exited) throw exited
      // Read the line from stdin so large prompts do not hit argv limits
      // and the brief stays out of the append process's argument list.
      const result = await $.process.run(
        ['sh', '-c', 'IFS= read -r line && printf "%s\\n" "$line" >> "$1"', 'worker-bridge-app-server-write', `${inboxDir}/inbox`],
        { stdin, timeoutMs },
      )
      if (result.exitCode !== 0) throw new Error('Could not append to the Codex app-server inbox.')
    })
    writes = written.catch(() => undefined)
    return written
  }

  async function request(method: string, params: object, ms: number, receive?: (result: any) => void): Promise<any> {
    if (exited) throw exited
    const id = ++sequence
    const timer = $.clock.after(ms, () => requests.get(id)?.reject(new Error(`${method} timed out`)))
    try {
      return await new Promise<any>((resolve, reject) => {
        requests.set(id, { resolve: result => { receive?.(result); resolve(result) }, reject })
        void write({ method, id, params }, Math.min(2000, ms)).catch(reject)
      })
    } finally {
      timer.cancel()
      requests.delete(id)
    }
  }

  function end(error: Error) {
    exited ??= error
    for (const pending of requests.values()) pending.reject(exited)
    notify()
  }

  async function receiveLine(line: string) {
    if (line.startsWith(EXIT)) {
      end(new Error(`Codex app-server exited ${short(line.slice(EXIT.length))}.`))
      return
    }
    let ev: any
    try { ev = JSON.parse(line) } catch { return }
    if (!ev || typeof ev !== 'object') return
    const { id, method, params: p } = ev
    if ((typeof id === 'number' || typeof id === 'string') && typeof method === 'string') {
      await record(`server request ${method} (id ${id}) denied`, true)
      await write(refusal(id, method))
      return
    }
    if (typeof id === 'number') {
      const pending = requests.get(id)
      if (ev.error) pending?.reject(new RpcError(short(ev.error.message, 1000), ev.error.code))
      else pending?.resolve(ev.result)
      return
    }
    if (!thread || p?.threadId !== thread) return
    const turn = current
    if (method === 'thread/tokenUsage/updated') {
      const reported = p.tokenUsage
      if (!reported?.total) return
      const total = tokens(reported.total)
      if (turn && !turn.done && turn.id === p.turnId) {
        // A resumed thread can first report usage with its first new model
        // response. Its last breakdown excludes the earlier conversation.
        turn.baseline ??= options.thread ? difference(total, tokens(reported.last)) : zeroUsage()
        turn.run.usage = difference(total, turn.baseline)
      } else if (turn && !turn.id) {
        turn.baseline = total
      }
      totalUsage = total
      return
    }
    if (!turn || turn.done) return
    if (method === 'turn/started' && typeof p.turn?.id === 'string') turn.id ??= p.turn.id
    if (turn.id !== (p.turn?.id ?? p.turnId) || !turn.id) return
    if (method === 'turn/completed') {
      const { status, error } = p.turn
      turn.run.stopped = status === 'interrupted'
      if (status === 'failed' || (status !== 'completed' && !turn.run.stopped))
        turn.run.failure ||= short(error?.message ?? `Turn status: ${status}`, 2000)
      await record(`turn/completed ${status} ${JSON.stringify(turn.run.usage)}`)
      turn.done = true
      notify()
    } else if (method === 'error') {
      const message = short(p.error?.message, 2000)
      if (!p.willRetry) turn.run.failure = message
      await record(`error ${message}`)
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = p.item
      if (method === 'item/completed' && item?.type === 'agentMessage' &&
          (item.phase === 'final_answer' || item.phase == null)) turn.run.answer = item.text ?? ''
      if (!item) return
      const progress = progressOf({
        ...item,
        type: item.type.replace(/[A-Z]/g, (letter: string) => '_' + letter.toLowerCase()),
        aggregated_output: item.aggregatedOutput,
        exit_code: item.exitCode,
        text: item.type === 'reasoning' ? item.summary?.join('\n') : item.text,
      }, method === 'item/started')
      if (progress) {
        await record(`${method} ${item.type} ${progress}`)
        show(turn, progress)
      }
    }
  }

  async function read(stream: NonNullable<typeof child>) {
    let buffered = ''
    try {
      while (!exited) {
        const chunk = await stream.next()
        if (chunk.done) {
          if (buffered.trim()) await receiveLine(buffered)
          end(new Error(`Codex app-server exited ${chunk.value.code ?? chunk.value.signal}.`))
          break
        }
        if (chunk.value.stream === 'stderr') {
          stderr = (stderr + chunk.value.text).slice(-2000)
          await record(`stderr ${short(chunk.value.text, 2000)}`)
          continue
        }
        const lines = (buffered + chunk.value.text).split('\n')
        buffered = lines.pop() ?? ''
        for (const line of lines) await receiveLine(line)
      }
    } catch (error) {
      end(new Error(short(error, 2000)))
    }
  }

  async function open() {
    if (!log) throw new Error('No private worker bridge directory is available.')
    const parent = log.slice(0, log.lastIndexOf('/'))
    const created = await $.process.run(['sh', '-c', [
      'set -eu', 'umask 077', 'dir=$(mktemp -d "$1/codex-app-server.XXXXXXXX")',
      'trap \'rmdir "$dir"\' EXIT', ': > "$dir/inbox"', 'trap - EXIT', 'printf "%s\\n" "$dir"',
    ].join('\n'), 'worker-bridge-app-server-inbox', parent])
    const dir = created.stdout.trim()
    if (created.exitCode !== 0 || !dir.startsWith(`${parent}/codex-app-server.`))
      throw new Error('Could not create the private Codex app-server inbox.')
    inboxDir = dir
    if (stopped) return
    const argv = ['sh', '-c', PIPELINE, 'worker-bridge-app-server', `${dir}/inbox`, options.bin,
      `sandbox_workspace_write.network_access=${network}`]
    await record(`$ ${argv.join(' ')}\ncwd: ${cwd ?? '(session directory)'}`, true)
    if (stopped) return
    child = $.process.spawn({ argv, cwd })
    // Replies must be read even when Claude Code pauses at a progress yield
    // or awaits a concurrent SendMessage hook.
    pump = read(child)
  }

  async function configure() {
    await request('initialize', { clientInfo: { name: 'worker-bridge', title: null, version: VERSION }, capabilities: null }, 10000)
    await write({ method: 'initialized' })
    initializing = false
    const policy = { model: options.model, cwd, approvalPolicy: 'never', sandbox: bypass ? 'danger-full-access' : 'workspace-write' }
    const result = thread
      ? await request('thread/resume', { ...policy, threadId: thread, excludeTurns: true }, 30000)
      : await request('thread/start', policy, 30000)
    if (typeof result?.thread?.id !== 'string' || (thread && result.thread.id !== thread))
      throw new Error('Codex app-server returned an invalid thread ID.')
    if (result.approvalPolicy !== 'never' || result.sandbox?.type !== (bypass ? 'dangerFullAccess' : 'workspaceWrite') ||
        (!bypass && result.sandbox.networkAccess !== network))
      throw new Error('Codex app-server did not apply the requested worker permissions.')
    const threadId: string = result.thread.id
    thread = threadId
    await options.onThread(threadId)
    await record(`thread ${thread}`, true)
    ready = true
  }

  async function interrupt() {
    const turn = current
    if (!turn?.id || turn.done || exited) return
    return turn.interrupting ??= request('turn/interrupt', { threadId: thread, turnId: turn.id }, 1250)
      .then(() => undefined, error => record(`turn/interrupt: ${short(error)}`))
  }

  const delivery = {
    interrupt,
    queued: () => show(current, QUEUED),
    async send(text: string) {
      const turn = current
      if (!turn?.id || turn.done || stopped || exited) return false
      const id = turn.id
      turn.sending = true
      try {
        const result = await request('turn/steer', { threadId: thread, expectedTurnId: id, input: textInput(text) }, 4000)
        if (result?.turnId !== id) throw new Error('Codex app-server returned a different turn ID.')
        show(turn, STEERED)
        await record(STEERED).catch(() => undefined)
        return true
      } catch (error) {
        await record(`turn/steer failed: ${short(error)}`)
        return false
      } finally {
        turn.sending = false
        notify()
      }
    },
  }

  const close = () => closing ??= (async () => {
    await opening?.catch(() => undefined)
    await interrupt()
    end(new Error('Codex app-server connection closed.'))
    await child?.return(undefined as never).catch(() => undefined)
    await pump
    await writes
    if (inboxDir) await $.process.run(['rm', '-f', '--', `${inboxDir}/inbox`]).catch(() => undefined)
    if (inboxDir) await $.process.run(['rmdir', inboxDir]).catch(() => undefined)
    if (messageWakes.get(agentId) === delivery) messageWakes.delete(agentId)
    signal.removeEventListener('abort', stop)
    untrack()
    await record(stopped || current?.run.stopped ? 'stopped' : 'app-server closed', true)
  })()
  const stop = () => { stopped = true; notify(); return close() }
  const untrack = trackRun(stop)
  if (signal.aborted) stopped = true
  else signal.addEventListener('abort', stop, { once: true })
  messageWakes.set(agentId, delivery)

  return {
    send: delivery.send,
    close,
    async *turn(prompt, note) {
      const run: Run = { thread, answer: '', usage: zeroUsage(), failure: '', stopped: false }
      const turn: Turn = { run, done: false, sending: false, progress: [], baseline: totalUsage }
      current = turn
      const timer = $.clock.every(60000, () => show(turn, 'Codex still working…\n'))
      try {
        await record(`# ${note}; backend: codex app-server`, true)
        if (!stopped && !ready) {
          await (opening ??= open())
          if (!stopped) await configure()
        }
        run.thread = thread
        if (!stopped) {
          const result = await request('turn/start', {
            threadId: thread, input: textInput(prompt),
            effort: options.effort && EFFORTS.has(options.effort) ? options.effort : undefined,
            outputSchema: options.schema ? JSON.parse(options.schema) : undefined,
          }, 30000, result => {
            if (typeof result?.turn?.id === 'string') turn.id ??= result.turn.id
          })
          if (typeof result?.turn?.id !== 'string') throw new Error('Codex app-server returned an invalid turn ID.')
        }
        while (!stopped) {
          const progress = turn.progress.shift()
          if (progress) yield progress
          else if (turn.done && !turn.sending) break
          else if (exited) throw exited
          else await new Promise<void>(resolve => { wake = resolve })
        }
      } catch (error) {
        if (!stopped && !turn.id && (initializing || exited || (error instanceof RpcError && error.code === -32601))) {
          run.fallback = short(error, 2000)
          await record(`${FALLBACK} ${run.fallback}`, true)
        } else {
          run.failure ||= short(error, 2000)
        }
      } finally {
        timer.cancel()
        wake = undefined
      }

      run.stopped ||= stopped
      if (run.stopped) run.failure = `Codex stopped. Thread ${thread ?? '(not started)'} can be resumed.\n${run.failure.trim()}`
      else if (!run.fallback && (run.failure || !run.answer))
        run.failure = `Codex app-server failed${run.answer ? '' : ' without an answer'}.\n${run.failure || stderr}`
      if (run.failure && log) run.failure += `\nBridge log: ${log}`
      return run
    },
  }
}
