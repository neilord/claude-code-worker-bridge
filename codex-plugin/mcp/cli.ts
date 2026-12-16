import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { agyPermissionArgs, AGY_FAMILIES, parseAgyCatalog, selectAgyModel } from './agy.ts'
import { claudePolicy, object, type Authority } from './policy.ts'

const claudeWorkers = {
  opus: 'Architecture, subtle bugs, and critical review of Codex work.',
  sonnet: 'Frontend, UI, and general work.',
  fable: 'Rare read-only second opinion on exceptionally hard problems.',
  haiku: 'Quick lookups.',
}

export const workers = {
  ...Object.fromEntries(Object.entries(claudeWorkers).map(([name, role]) =>
    [`claude:${name}`, `${role} Claude subscription budget, low–max effort.`])),
  ...Object.fromEntries(Object.entries(AGY_FAMILIES).map(([name, family]) => [`agy:${name}`, family.description])),
}

export const agyReadOnly = 'Antigravity workers are unavailable in read-only mode. Use a Claude worker, or start Codex with a writable workspace.'
type Backend = 'claude' | 'agy'
export type Progress = (message: string) => void

function findCli(backend: Backend) {
  const override = process.env[`WORKER_BRIDGE_${backend.toUpperCase()}_BIN`]
  const dirs = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.npm-global/bin'),
    ...(process.env.PATH ?? '').split(delimiter)].filter(isAbsolute)
  for (const path of override === undefined ? dirs.map(dir => join(dir, backend)) : [override]) {
    try {
      if (isAbsolute(path) && statSync(path).isFile()) {
        accessSync(path, constants.X_OK)
        return path
      }
    } catch {}
  }
  if (override !== undefined) throw new Error(`WORKER_BRIDGE_${backend.toUpperCase()}_BIN must point to an executable file by absolute path.`)
  throw new Error(`${backend} was not found. Install the CLI and restart Codex with its absolute directory on PATH.`)
}

const groups = new Set<number>()

function killGroup(pid: number | undefined) {
  if (pid === undefined) return
  try { process.kill(-pid, 'SIGKILL') } catch {}
}

export function killChildren() {
  for (const group of groups) killGroup(group)
}

function run(bin: string, args: string[], options: { cwd: string; signal: AbortSignal; input?: string; line?: (line: string) => void }) {
  options.signal.throwIfAborted()
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: { ...process.env, WORKER_BRIDGE_DEPTH: '1' },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const pid = child.pid
    if (pid !== undefined) groups.add(pid)
    const stop = () => {
      killGroup(pid)
      child.stdout.destroy()
      child.stderr.destroy()
    }
    options.signal.addEventListener('abort', stop, { once: true })
    let stdout = ''
    let stderr = ''
    let failure: unknown
    child.on('error', error => { failure = error })
    child.on('close', code => {
      options.signal.removeEventListener('abort', stop)
      if (pid !== undefined) {
        killGroup(pid)
        groups.delete(pid)
      }
      if (options.signal.aborted) reject(options.signal.reason)
      else if (failure) reject(failure)
      else resolve({ code, stdout, stderr })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(options.input)
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000) })
    if (options.line) {
      createInterface({ input: child.stdout }).on('line', line => {
        try { options.line!(line) } catch (error) { failure = error; stop() }
      })
    } else child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-100_000) })
  })
}

async function probe(bin: string, arg: string, cwd: string, signal: AbortSignal) {
  try {
    const result = await run(bin, [arg], { cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    if (result.code === 0) return `${result.stdout}\n${result.stderr}`
  } catch { signal.throwIfAborted() }
  return ''
}

function agyPolicy(policy: Authority) {
  if (policy.mode === 'read-only') throw new Error(agyReadOnly)
  const mode = policy.mode === 'danger-full-access' ? 'bypassPermissions' : policy.network ? 'auto' : 'default'
  if (mode === 'bypassPermissions') return { mode, args: agyPermissionArgs(mode) }
  let rules
  try {
    rules = JSON.parse(readFileSync(join(homedir(), '.gemini/antigravity-cli/settings.json'), 'utf8'))?.permissions
  } catch (error) {
    if (object(error).code !== 'ENOENT') throw new Error('Could not read Antigravity settings. Check ~/.gemini/antigravity-cli/settings.json.')
  }
  const protectedWrites = policy.protectedPaths.map(path => {
    // A directory rule already covers its descendants.
    if (/[\n\r()*?\[\]\\]/.test(path)) throw new Error('Antigravity cannot apply this workspace path restriction. Use a read-only Claude worker.')
    return `write_file(${path})`
  })
  const deny = ['mcp(*)', ...protectedWrites, ...(policy.network ? [] : ['execute_url(*)', 'download_url(*)'])]
  return { mode, args: agyPermissionArgs(mode, rules, deny) }
}

export type Turn = {
  worker: string
  effort?: string
  model?: string
  mode?: string
  session?: string
  usage?: unknown
  cost?: number
}

function text(value: unknown) {
  return typeof value === 'string' ? value : ''
}

function safeUsage(value: unknown) {
  // Keep counters only. Logs and footers must never contain raw CLI payloads.
  return Object.fromEntries(Object.entries(object(value)).filter(([key, count]) => /^[a-z_]+$/.test(key) && typeof count === 'number'))
}

export async function startCli(turn: Turn, prompt: string, policy: Authority, signal: AbortSignal, progress: Progress,
  record: (line: string, header?: boolean) => void) {
  const [backend, family] = turn.worker.split(':') as [Backend, string]
  const permissions = backend === 'agy' ? agyPolicy(policy) : claudePolicy(policy, family === 'fable')
  turn.mode = permissions.mode
  const bin = findCli(backend)
  const version = (await probe(bin, '--version', policy.cwd, signal)).match(/^\s*(?:(?:claude(?: code)?|agy|antigravity(?: cli)?)\s+)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?=\s|$)/im)?.[1]
  record(`${bin.replace(/[\r\n]/g, ' ')} ${version ?? '(version unavailable)'}; worker ${turn.worker}; effort: ${turn.effort ?? (backend === 'agy' ? 'high' : 'CLI default')}; mode: ${turn.mode}`, true)
  const args = backend === 'claude'
    ? ['-p', '--output-format', 'stream-json', '--verbose']
    : ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands']
  turn.model = backend === 'claude' ? family
    : selectAgyModel(family, parseAgyCatalog(await probe(bin, 'models', policy.cwd, signal)), turn.effort)
  args.push('--model', turn.model, ...permissions.args)
  if (backend === 'claude' && turn.effort) args.push('--effort', turn.effort)
  if (turn.session) args.push(backend === 'claude' ? '--resume' : '--conversation', turn.session)
  let answer: string | undefined
  let failed = false
  let diagnostic = ''
  // Each MCP turn is a fresh process. Parse only the stream fields needed for
  // progress and the final result, without the Claude-hosted inbox/state machine.
  const { code, stderr } = await run(bin, args, {
    cwd: policy.cwd, signal,
    input: backend === 'claude' ? prompt : JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n',
    line(line) {
      let ev: Record<string, unknown>
      try { ev = object(JSON.parse(line)) } catch { return }
      if (backend === 'claude') {
        if ((ev.type === 'system' && ev.subtype === 'init') || ev.type === 'result') {
          turn.session = text(ev.session_id) || turn.session
        }
        if (ev.type === 'assistant') {
          const content = object(ev.message).content
          if (Array.isArray(content)) for (const block of content.map(object)) {
            if (block.type === 'tool_use') progress(`Claude tool ${text(block.name).slice(0, 100)}`)
          }
        }
        if (ev.type !== 'result') return
        failed = ev.is_error === true || ev.subtype !== 'success'
        answer = text(ev.result)
        diagnostic = Array.isArray(ev.errors) ? ev.errors.map(text).join('\n') : failed ? answer : ''
        turn.usage = safeUsage(ev.usage)
        turn.cost = typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined
      } else {
        const update = object(ev.step_update)
        if (ev.event === 'init' || ev.event === 'step_update') {
          turn.session = text(ev.conversation_id) || text(update.conversation_id) || turn.session
        }
        if (ev.event === 'step_update' && update.step_type === 'tool') {
          progress(`Antigravity tool ${text(update.tool_name).slice(0, 100)} ${text(update.state).slice(0, 20)}`)
        }
        if (ev.event !== 'result') return
        const result = object(ev.result)
        turn.session = text(ev.conversation_id) || text(result.conversation_id) || turn.session
        failed = !!result.status && result.status !== 'SUCCESS'
        answer = text(result.response)
        diagnostic = text(result.error)
        turn.usage = safeUsage(result.usage)
      }
    },
  })
  if (code !== 0 || failed || !answer) {
    const details = [diagnostic, stderr.trim()].filter(Boolean).join('\n')
    const verify = /verify your account/i.test(details)
    const auth = /not logged|(?:please|must) (?:log|sign) in|unauthenticated|authentication (?:failed|required)|\b401\b/i.test(details)
    const login = backend === 'claude' ? 'claude auth login' : 'agy login'
    const action = verify ? `Your provider requires browser verification. Run ${login} and complete verification.`
      : auth ? `Run ${login}.` : `Check the ${backend} CLI configuration and model access.`
    const tail = verify || auth ? '' : details
      .replace(/https?:\/\/[^\s"']+/gi, '[URL removed]')
      .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
      .replace(/\b(token|secret|password|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2[redacted]')
      .slice(-2000)
    throw new Error(`${backend} ${failed || code !== 0 ? `failed (exit ${code ?? 'by signal'})` : 'returned no final answer'}. ${action}${tail ? '\n' + tail : ''}`)
  }
  return answer.trimEnd()
}
