import type { EngineInterface } from 'claude-code'
import { EFFORTS, VERSION } from '../families'
import { readOnly } from '../permissions'
import { createJournal, trackRun } from '../process'
import { closing, messageWakes, prependInbox, type Delivery } from '../state'
import { short } from '../text'
import { progressOf } from './codex-exec'
import { createTailInbox, InboxWriteError, TAIL_INBOX } from './tail-inbox'
import type { ConnectionOptions, Run, Usage, WorkerConnection } from './types'

const EXIT = 'worker-bridge app-server exit '
const PIPELINE = [
  TAIL_INBOX,
  '"$2" app-server --stdio -c "$3"',
  // The shell can keep waiting on tail after Codex exits without reading.
  `printf "\\n${EXIT}%s\\n" "$?"`,
  '}',
].join('\n')
const FALLBACK = 'Codex app-server unavailable; using codex exec.'
const STEERED = 'Steered the running Codex turn.\n'
const QUEUED = 'Message received; it will be sent when the current run finishes.\n'
export const STEER_UNCONFIRMED = 'Codex did not confirm the steer. Delivery is uncertain.'
const DENIED = 'Worker bridge does not grant server requests.'

type RpcId = string | number
type Pending = { resolve: (result: any) => void; reject: (error: Error) => void }
type Steer = Delivery & { echoed: boolean }
type Turn = {
  run: Run
  id?: string
  done: boolean
  sending: boolean
  steers: Map<string, Steer>
  interrupting?: Promise<void>
  progress: string[]
  baseline?: Usage
}

class RpcError extends Error {
  constructor(message: string, readonly code: number) { super(message) }
}
class PolicyError extends Error {}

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
const rejectedSteer = (error: unknown) => error instanceof RpcError &&
  /^(?:no active turn(?: to steer)?|expected turn is no longer active|expected active turn id .+ but found .+)\.?$/i.test(error.message)

function refusal(id: RpcId, method: string) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { id, result: { decision: 'decline' } }
    case 'item/permissions/requestApproval':
      // The permission response schema describes grants only.
      return { id, error: { code: -32000, message: DENIED } }
    case 'applyPatchApproval':
    case 'execCommandApproval':
      // The legacy ReviewDecision schema expects a rejection object.
      return { id, result: { decision: { denied: { rejection: DENIED } } } }
    default:
      return { id, error: { code: -32601, message: DENIED } }
  }
}

export function connectCodexAppServer($: EngineInterface, options: ConnectionOptions): WorkerConnection {
  const { agentId, cwd, signal, log, mode } = options
  if (readOnly(mode)) throw new Error('Codex app-server requires a writable worker permission mode.')
  const record = createJournal($, log)
  const network = mode === 'auto'
  const bypass = mode === 'bypassPermissions'
  const requests = new Map<number, Pending>()
  let sequence = 0
  const steerPrefix = `worker-bridge-${Math.random().toString(36).slice(2)}-`
  let inbox: Awaited<ReturnType<typeof createTailInbox>> | undefined
  let opening: Promise<void> | undefined
  let child: ReturnType<typeof $.process.spawn> | undefined
  let pump: Promise<void> | undefined
  let shutdown: Promise<void> | undefined
  let termination: Promise<unknown> | undefined
  let stopped = signal.aborted || closing.has(agentId)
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

  const write = (message: object, ms?: number, check?: () => void) =>
    inbox!.append(JSON.stringify(message), ms, () => {
      if (exited) throw exited
      check?.()
    }).catch(error => {
      if (error instanceof InboxWriteError) end(error)
      throw error
    })

  async function request(method: string, params: object, ms: number, receive?: (result: any) => void): Promise<any> {
    if (exited) throw exited
    const id = ++sequence
    const timeout = new Error(`${method} timed out`)
    let expired = false
    let expire!: (error: Error) => void
    const deadline = new Promise<never>((_, reject) => { expire = reject })
    const timer = $.clock.after(ms, () => { expired = true; expire(timeout) })
    try {
      const reply = new Promise<any>((resolve, reject) => {
        requests.set(id, { resolve: result => { receive?.(result); resolve(result) }, reject })
      })
      const written = write({ method, id, params }, ms, () => {
        if (expired) throw timeout
        if (stopped && method !== 'turn/interrupt') throw new Error('Codex app-server is stopping.')
      })
      const [result] = await Promise.race([Promise.all([reply, written]), deadline])
      return result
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
      turn.done = true
      await record(`turn/completed ${status} ${JSON.stringify(turn.run.usage)}`)
      notify()
    } else if (method === 'error') {
      const message = short(p.error?.message, 2000)
      if (!p.willRetry) turn.run.failure = message
      await record(`error ${message}`)
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = p.item
      if (item?.type === 'userMessage') {
        // The client ID distinguishes repeated text and duplicate item events.
        const steer = turn.steers.get(item.clientId)
        if (steer && !steer.echoed) {
          steer.echoed = true
          show(turn, STEERED)
          await record(STEERED)
        }
        return
      }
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
        for (const line of lines) {
          if (exited) break
          await receiveLine(line)
        }
      }
    } catch (error) {
      end(new Error(short(error, 2000)))
    }
  }

  async function open() {
    const opened = await createTailInbox($, log?.slice(0, log.lastIndexOf('/')), 'app-server', 'Codex app-server', 'codex-app-server')
    if (stopped || exited) {
      await opened.remove()
      return
    }
    inbox = opened
    const argv = ['sh', '-c', PIPELINE, 'worker-bridge-app-server', inbox.path, options.bin,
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
    if (stopped) return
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
      throw new PolicyError('Codex app-server did not apply the requested worker permissions.')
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
      .then(() => undefined, error => record(`turn/interrupt: ${short(error)}`).catch(() => undefined))
  }

  function markStopping() {
    closing.add(agentId)
    stopped = true
    notify()
  }

  const delivery = {
    interrupt: async () => {
      markStopping()
      await beginShutdown()
    },
    queued: () => show(current, QUEUED),
    async send(text: string, hasPending: boolean, remainingMs: number, toolId?: string) {
      // A steer carries only input. Queue schema follow-ups so turn/start
      // sets outputSchema explicitly on every request.
      if (options.schema) return false
      const turn = current
      const ms = Math.floor(Math.min(4000, remainingMs - 1000))
      if (!turn?.id || turn.done || stopped || exited || hasPending || ms < 500) return false
      const id = turn.id
      const clientId = steerPrefix + (sequence + 1)
      const steer: Steer = { text, toolId, echoed: false }
      turn.steers.set(clientId, steer)
      turn.sending = true
      try {
        const result = await request('turn/steer', {
          threadId: thread, expectedTurnId: id, clientUserMessageId: clientId, input: textInput(text),
        }, ms)
        if (result?.turnId !== id) throw new Error('Codex app-server returned a different turn ID.')
        return true
      } catch (error) {
        turn.steers.delete(clientId)
        void record(`turn/steer: ${short(error)}`).catch(() => undefined)
        if (steer.echoed) return true
        if (rejectedSteer(error)) return false
        show(turn, STEER_UNCONFIRMED + '\n')
        return 'unconfirmed' as const
      } finally {
        turn.sending = false
        notify()
      }
    },
  }

  const beginShutdown = () => shutdown ??= (async () => {
    await interrupt()
    end(new Error('Codex app-server connection closed.'))
    await inbox?.remove(false)
    if (messageWakes.get(agentId) === delivery) messageWakes.delete(agentId)
    signal.removeEventListener('abort', abort)
    untrack()
    await record(stopped || current?.run.stopped ? 'stopped' : 'app-server closed', true).catch(() => undefined)
    termination = child?.return(undefined as never).catch(() => undefined)
  })()
  const close = async () => {
    await beginShutdown()
    await opening?.catch(() => undefined)
    await termination
    await pump
  }
  const abort = () => { markStopping(); void close() }
  const untrack = trackRun(() => { markStopping(); return beginShutdown() })
  if (!signal.aborted) signal.addEventListener('abort', abort, { once: true })
  messageWakes.set(agentId, delivery)

  return {
    close,
    async *turn(prompt, note) {
      const run: Run = { thread, answer: '', usage: zeroUsage(), failure: '', stopped: false }
      const turn: Turn = { run, done: false, sending: false, steers: new Map(), progress: [], baseline: totalUsage }
      current = turn
      const timer = $.clock.every(60000, () => show(turn, 'Codex still working…\n'))
      let starting = false
      try {
        await record(`# ${note}; backend: codex app-server`, true)
        if (!stopped && !ready) {
          await (opening ??= open())
          if (!stopped) await configure()
        }
        run.thread = thread
        if (!stopped && !closing.has(agentId)) {
          if (exited) throw exited
          starting = true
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
        if (turn.done && !turn.sending) {
          const missing = [...turn.steers.values()].filter(steer => !steer.echoed)
          if (missing.length) {
            await prependInbox($, agentId, missing.map(({ text, toolId }) => ({ text, toolId })))
            await record(`Queued ${missing.length} steer(s) absent from the completed Codex turn.`)
          }
        }
      } catch (error) {
        if (!stopped && !turn.id && !(error instanceof PolicyError) &&
            ((!starting && (initializing || exited)) || (error instanceof RpcError && error.code === -32601))) {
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
