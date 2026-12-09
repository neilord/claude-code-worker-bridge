import type { EngineInterface, Register, ToolCallResult, TurnUsage } from 'claude-code'

// Codex as native subagents. Each `codex:<family>` agent type is an ordinary
// Claude Code subagent (background by default, tasks pane, SendMessage,
// TaskStop, worktree isolation), but its model turns never reach the
// Anthropic API: the turn.step hook answers each one by running the Codex
// CLI, so the work happens in the Codex harness on OpenAI models.

// Like `sonnet` or `opus`, a family names no version: it resolves to the
// newest listed model of that family in the Codex model catalog, on every run,
// so a resumed thread moves to a newer model too.
const FAMILIES: Record<string, { fallback: string; description: string }> = {
  sol: {
    fallback: 'gpt-6.1-sol',
    description:
      "OpenAI's Sol (newest GPT Sol model) in the Codex harness, on Codex usage rather than Claude usage. The default worker for implementation, debugging, tests, research and review, except frontend.",
  },
  luna: {
    fallback: 'gpt-6-luna',
    description:
      "OpenAI's Luna (newest GPT Luna model) in the Codex harness, on Codex usage. A light, fast model for high-volume mechanical work that needs little judgment.",
  },
  astra: {
    fallback: 'gpt-6-astra',
    description:
      "OpenAI's Astra (newest GPT Astra model, OpenAI's largest) in the Codex harness, on Codex usage. For a second opinion or a plan on an exceptionally hard problem, not for implementation.",
  },
}

// Antigravity CLI (`agy`) workers. A family is a Gemini 4 tier; the model slug is
// `gemini-4-<family>-<effort>`, picked from `agy models` on every run.
const AGY_FAMILIES: Record<string, { fallback: string; description: string; claude?: boolean }> = {
  neon: {
    fallback: 'gemini-4-neon',
    description:
      "Google's Gemini 4 Neon in the Antigravity (agy) harness, on Antigravity usage rather than Claude usage. An alternative general worker for implementation, research, review and browser tasks; use it to spread load off Codex or for a second model's view.",
  },
  carbon: {
    fallback: 'gemini-4-carbon',
    description:
      "Google's Gemini 4 Carbon in the Antigravity (agy) harness, on Antigravity usage. A balanced Gemini worker for routine implementation and research.",
  },
  hydrogen: {
    fallback: 'gemini-4-hydrogen',
    description:
      "Google's Gemini 4 Hydrogen in the Antigravity (agy) harness, on Antigravity usage. A light, fast Gemini worker for lookups and mechanical edits.",
  },
  // Claude models served through Antigravity: newest listed version, low/medium/high only.
  sonnet: {
    claude: true,
    fallback: 'claude-sonnet-5-5',
    description:
      "Claude Sonnet (newest listed) in the Antigravity (agy) harness, on Antigravity usage rather than Claude usage. Claude-quality frontend, UI/UX and general work when the Claude budget is tight.",
  },
  opus: {
    claude: true,
    fallback: 'claude-opus-5-5',
    description:
      "Claude Opus (newest listed) in the Antigravity (agy) harness, on Antigravity usage rather than Claude usage. For the hardest work (architecture, subtle bugs, critical review) when the Claude budget is tight.",
  },
}

// Appended to the Agent tool's description, after the engine's own text, which
// still decides whether to delegate; this only says which worker to pick.
const ROUTING = {
  codex: `## Choosing a worker

- \`codex:sol\` handles general implementation and review. Use \`codex:luna\` for light tasks and \`codex:astra\` for difficult analysis.
- Codex workers select their own model, honor \`effort\`, and use the Codex CLI account.`,
  agy: `## Antigravity workers

- \`agy:neon\`, \`agy:carbon\` and \`agy:hydrogen\` run Gemini. \`agy:sonnet\` and \`agy:opus\` run Claude, with effort up to \`high\`.
- Antigravity workers select their own model, honor \`effort\`, and use the Antigravity CLI account.`,
}

// Written into every bridge log, so a log shows which build of the mod ran.
const VERSION = '0.6.0'

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

type Backend = 'codex' | 'agy'

type CodexAgent = {
  backend?: Backend
  family: string
  effort?: string
  permissionMode?: string
  worktree?: boolean
  cwd?: string
  spawnModel?: string
  initialPrompt?: string
  thread?: string
  answer?: string
  // The Codex-managed worktree of a `worktree` agent, its repository and the
  // commit it started from, known once its first run has made it.
  worktreePath?: string
  repo?: string
  base?: string
}

// agentId -> its Codex settings and thread. Mirrored in $.store so a module
// reload or a resumed session can still continue a Codex thread.
const agents = new Map<string, CodexAgent>()
// Agent tool_use_id -> what the call asked for, until agent.spawn names the id.
const pending = new Map<string, { effort?: string; worktree: boolean }>()
// Core starts the loop before agent.spawn returns. Its first step must wait
// for the spawn hook to save settings, rather than inventing a bare agent.
const spawning = new Set<Promise<void>>()
const activeRuns = new Set<() => Promise<void>>()
// Store owns the inbox; these locks only serialize concurrent read/modify/write.
const inboxLocks = new Map<string, Promise<unknown>>()
const messageWakes = new Map<string, () => void>()
async function withInbox<T>(agentId: string, action: () => Promise<T>): Promise<T> {
  const previous = inboxLocks.get(agentId) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(action)
  inboxLocks.set(agentId, current)
  try { return await current }
  finally { if (inboxLocks.get(agentId) === current) inboxLocks.delete(agentId) }
}

// A message for an agent whose run is in progress waits here; Codex
// cannot take input mid-run, so the bridge sends it once the run ends.
async function enqueue($: EngineInterface, agentId: string, text: string) {
  await withInbox(agentId, async () => {
    const inbox = (await $.store.get(`inbox:${agentId}`) as string[] | undefined) ?? []
    await $.store.set(`inbox:${agentId}`, [...inbox, text])
  })
  messageWakes.get(agentId)?.()
}
// Inbox messages not sent yet, marked sent; the inbox is emptied.
async function drainInbox($: EngineInterface, agentId: string): Promise<string[]> {
  return withInbox(agentId, async () => {
    const inbox = (await $.store.get(`inbox:${agentId}`) as string[] | undefined) ?? []
    if (!inbox.length) return []
    const seen = (await $.store.get(`seen:${agentId}`) as string[] | undefined) ?? []
    const messages = [...new Set(inbox.map(cleanMessage))].filter(text => text && !seen.includes(text))
    await $.store.set(`inbox:${agentId}`, [])
    await $.store.set(`seen:${agentId}`, [...seen, ...messages].slice(-50))
    return messages
  })
}
export async function stopActiveRuns() {
  // SessionEnd has a short shared deadline: start native cleanup and flush
  // the stop marker promptly, rather than waiting out the TERM grace period.
  await Promise.all([...activeRuns].map(stop => stop()))
}

const parseType = (type: string | undefined): { backend: Backend; family: string } | undefined => {
  if (type?.startsWith('codex:') && Object.hasOwn(FAMILIES, type.slice(6))) return { backend: 'codex', family: type.slice(6) }
  if (type?.startsWith('agy:') && Object.hasOwn(AGY_FAMILIES, type.slice(4))) return { backend: 'agy', family: type.slice(4) }
  return undefined
}
const backendOf = (agent: { backend?: Backend }): Backend => agent.backend ?? 'codex'
const label = (agent: { backend?: Backend }) => (backendOf(agent) === 'agy' ? 'Antigravity' : 'Codex')

function permissionArgs(backend: Backend, mode?: string): string[] {
  if (backend === 'agy') {
    if (mode === 'bypassPermissions') return ['--dangerously-skip-permissions']
    if (mode === 'plan') return ['--sandbox', '--mode', 'plan']
    if (mode === 'acceptEdits') return ['--sandbox', '--mode', 'accept-edits']
    if (mode === 'auto') return ['--sandbox', '--mode', 'auto']
    return ['--sandbox']
  }
  if (mode === 'bypassPermissions') return ['--dangerously-bypass-approvals-and-sandbox']
  return ['-c', 'approval_policy="never"', '-c', `sandbox_mode="${mode === 'plan' ? 'read-only' : 'workspace-write'}"`]
}

// agy catalog, read once per process (`agy models` fetches over the network).
let agyCatalog: Promise<string[]> | undefined
async function resolveAgyModel($: EngineInterface, family: string, effort?: string): Promise<string> {
  const fallback = AGY_FAMILIES[family]!.fallback
  agyCatalog ??= $.process.run([await agyBin($), 'models']).then(
    r => r.stdout.split('\n').map(l => l.split(/\s/)[0] ?? '').filter(Boolean),
    () => [] as string[],
  )
  const all = await agyCatalog
  let prefix = fallback
  if (AGY_FAMILIES[family]!.claude) {
    // Newest listed version of this Claude family, e.g. claude-sonnet-5-5 over claude-sonnet-5-4.
    const re = new RegExp(`^(claude-${family}-(\\d+(?:-\\d+)*))-(?:low|medium|high)$`)
    const found = new Map<string, number[]>()
    for (const m of all) { const x = re.exec(m); if (x) found.set(x[1]!, x[2]!.split('-').map(Number)) }
    const newer = (a: number[], b: number[]) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); return false }
    for (const [name, v] of found) if (name === prefix || !found.has(prefix) || newer(v, found.get(prefix)!)) prefix = name
  }
  const slugs = all.filter(m => m.startsWith(`${prefix}-`))
  // Gemini has an xhigh variant (`max` maps to it); Claude stops at high.
  const top = AGY_FAMILIES[family]!.claude ? 'high' : 'xhigh'
  const want = effort === 'max' || effort === 'xhigh' ? top : effort ?? 'high'
  return slugs.includes(`${prefix}-${want}`) ? `${prefix}-${want}` : slugs.find(m => m.endsWith('-high')) ?? slugs[0] ?? `${prefix}-${want}`
}

async function resolveModel($: EngineInterface, family: string, backend: Backend = 'codex', effort?: string): Promise<string | undefined> {
  if (backend === 'agy') return resolveAgyModel($, family, effort)
  const f = FAMILIES[family]
  if (!f) return undefined
  type Catalog = { models?: { slug: string; visibility?: string }[] }
  // The cache is only refreshed once Codex runs (and Codex Desktop writes it
  // too), so the first run after a release would read a stale list: ask the
  // CLI, which refreshes it first, and fall back to the cache as it stands.
  const catalogs: (() => Promise<Catalog>)[] = [
    async () => {
      const r = await $.process.run([await codexBin($), 'debug', 'models'])
      if (r.exitCode !== 0) throw new Error(r.stderr)
      return JSON.parse(r.stdout)
    },
    async () => JSON.parse(await $.fs.read(`${await $.env.get('HOME')}/.codex/models_cache.json`)),
  ]
  const version = (slug: string) => (slug.split('-')[1] ?? '0').split('.').map(Number)
  const newer = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++)
      if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
    return false
  }
  for (const catalog of catalogs) {
    let best: string | undefined
    try {
      for (const m of (await catalog()).models ?? []) {
        if (m.visibility === 'hide' || !new RegExp(`^gpt-[\\d.]+-${family}$`).test(m.slug)) continue
        if (!best || newer(version(m.slug), version(best))) best = m.slug
      }
    } catch {}
    if (best) return best
  }
  return f.fallback
}

// The codex binary. A session started over SSH may run without the login
// shell's PATH, so look in the usual install places before trusting PATH.
async function codexBin($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME')
  for (const dir of [`${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', `${home}/.npm-global/bin`])
    if (await $.fs.exists(`${dir}/codex`).catch(() => false)) return `${dir}/codex`
  return 'codex'
}

async function agyBin($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME')
  for (const dir of [`${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', `${home}/.npm-global/bin`])
    if (await $.fs.exists(`${dir}/agy`).catch(() => false)) return `${dir}/agy`
  return 'agy'
}

// Where Codex made a thread's worktree, and from which commit: the first line
// of the thread's rollout, its session_meta, records both.
async function worktreeOf(
  $: EngineInterface,
  thread: string,
): Promise<{ worktreePath: string; repo?: string; base?: string } | undefined> {
  const home = await $.env.get('HOME')
  const found = await $.process.run(['find', `${home}/.codex/sessions`, '-name', `rollout-*${thread}.jsonl`])
  const file = found.stdout.split('\n')[0]?.trim()
  if (!file) return undefined
  const head = await $.process.run(['head', '-n', '1', file])
  const meta = JSON.parse(head.stdout).payload as { cwd?: string; git?: { commit_hash?: string } }
  if (!meta.cwd) return undefined
  // Keep the resume directory even if Git metadata is not yet available.
  if (!meta.git?.commit_hash) return { worktreePath: meta.cwd }
  const common = await $.process.run(['git', '-C', meta.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (common.exitCode !== 0) return { worktreePath: meta.cwd }
  return { worktreePath: meta.cwd, repo: common.stdout.trim().replace(/\/\.git\/?$/, ''), base: meta.git.commit_hash }
}

// As a native worktree agent's: a worktree the run left as it found it (no
// changed or untracked files, no new commits) is removed; one with changes is
// kept, and the report says where. Returns that note, or '' once removed.
async function settleWorktree($: EngineInterface, agent: CodexAgent): Promise<string> {
  const { worktreePath: path, repo, base } = agent
  if (!path || !repo) return ''
  const status = await $.process.run(['git', '-C', path, 'status', '--porcelain'])
  if (status.exitCode !== 0) return ''
  const head = (await $.process.run(['git', '-C', path, 'rev-parse', 'HEAD'])).stdout.trim()
  if (!status.stdout.trim() && head === base) {
    const removed = await $.process.run(['git', '-C', repo, 'worktree', 'remove', path])
    if (removed.exitCode === 0) {
      // Codex nests each worktree in a directory of its own; rmdir leaves a non-empty one.
      // agy worktrees live directly under TMPDIR, so never rmdir their parent.
      if (backendOf(agent) === 'codex')
        await $.process.run(['rmdir', path.replace(/\/[^/]+\/?$/, '')]).catch(() => undefined)
      return ''
    }
  }
  return `\n\nWorktree kept with changes: ${path}`
}

async function lookup($: EngineInterface, agentId: string | undefined): Promise<CodexAgent | undefined> {
  if (!agentId) return undefined
  if (spawning.size) await Promise.all([...spawning])
  const known = agents.get(agentId)
  if (known) return known
  const stored = (await $.store.get(`agent:${agentId}`)) as CodexAgent | undefined
  if (stored) {
    agents.set(agentId, stored)
    return stored
  }
  const info = (await $.agent.list()).find(a => a.id === agentId)
  const parsed = parseType(info?.type)
  if (!parsed) return undefined
  const fresh: CodexAgent = { ...parsed, cwd: await $.session.cwd().catch(() => undefined) }
  agents.set(agentId, fresh)
  return fresh
}

async function remember($: EngineInterface, agentId: string, agent: CodexAgent) {
  agents.set(agentId, agent)
  await $.store.set(`agent:${agentId}`, agent)
}

// Harness text the engine adds to a subagent's conversation (reminders,
// hand-back nudges): meant for a Claude loop, never forwarded to Codex.
const HARNESS = /<system-reminder>[\s\S]*?<\/system-reminder>|^\[handback-[^\]]*\].*$/gm
// Receive may carry the engine's running-agent wrapper, or just the body.
const QUEUED = /sent (?:you )?a message while you were working:\s*\n?([\s\S]*?)(?=<\/system-reminder>|$)/gi
const cleanMessage = (text: string) => text.replace(HARNESS, '').trim()
  .replace(/\n*\s*Address this before completing your current task\.?\s*$/i, '')
  .replace(/^(?:the\s+coordinator|(?:the|a)\s+peer(?:\s+session)?|the\s+[^\n]+?agent)\s+sent\s+(?:you\s+)?a\s+message\s+while\s+you\s+were\s+working\s*:\s*/i, '').trim()

// What the subagent was told since it last answered (the Agent prompt on the
// first step, a SendMessage on a later one), and whether this session wants
// the report through SubagentHandback rather than as plain text. The rows
// leave out meta messages (reminders, hand-back nudges), which keeps them out
// of Codex's input but hides the hand-back request too; the API form may hide
// it as well (reminders promoted to system turns), so the tool's presence also
// counts. `signals` names what was seen, for the bridge log.
async function newInput(
  $: EngineInterface,
  agentId: string,
  initialPrompt?: string,
): Promise<{ text: string; handback: boolean; signals: string[]; inboxCount: number; queued: number; shape: string }> {
  const signals: string[] = []
  const rows = await $.session.messages({ agentId })
  const visible = Array.isArray(rows) ? rows : []
  if (visible.some(r => r.role === 'user' && r.text.includes('SubagentHandback('))) signals.push('rows')
  const api = await $.session.messages({ agentId, as: 'api' }).catch(() => undefined)
  if (
    Array.isArray(api) &&
    api.some(
      m =>
        m.role === 'user' &&
        m.content.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.includes('SubagentHandback(')),
    )
  )
    signals.push('api')
  const tools = await $.tool.list().catch(() => [])
  if (tools.some(t => t.name === 'SubagentHandback')) signals.push('tool')
  const tail: string[] = []
  for (let i = visible.length - 1; i >= 0 && visible[i]!.role === 'user'; i--) tail.unshift(visible[i]!.text)
  const trailing = tail.map(cleanMessage).filter(Boolean).join('\n\n') || initialPrompt || ''
  // A message delivered mid-run is a meta row the rows form leaves out; the
  // API form may carry it after the last answer as an extra delivery channel.
  const since = Array.isArray(api) ? api.slice(api.findLastIndex(m => m.role === 'assistant') + 1) : []
  const texts = since.flatMap(m => m.role === 'user' ? m.content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text as string) : [])
  const queued = texts.flatMap(t => [...t.matchAll(QUEUED)].map(m => cleanMessage(m[1] ?? '')))
  const shape = since.map(m => `${m.role}[${m.content.map(b => b.type).join(',')}]`).join(' ') + (texts.length ? ` text0="${short(texts[0], 60)}"` : '')
  return withInbox(agentId, async () => {
    const inbox = (await $.store.get(`inbox:${agentId}`) as string[] | undefined) ?? []
    const seen = (await $.store.get(`seen:${agentId}`) as string[] | undefined) ?? []
    const messages: string[] = []
    for (const text of [...inbox.map(cleanMessage), ...queued])
      if (text && !trailing.includes(text) && !messages.includes(text) && !seen.includes(text)) messages.push(text)
    if (messages.length) await $.store.set(`seen:${agentId}`, [...seen, ...messages].slice(-50))
    // Clear only this snapshot, under the same lock as receive, before running.
    if (inbox.length) await $.store.set(`inbox:${agentId}`, [])
    return { text: [...messages, trailing].filter(Boolean).join('\n\n'), handback: signals.length > 0, signals, inboxCount: inbox.length, queued: queued.length, shape }
  })
}

export type Run = { answer: string; thread?: string; usage: { input: number; cached: number; output: number }; failure: string; stopped: boolean }

// Progress is bounded even when a command or message contains megabytes.
const short = (text: unknown, limit = 400) => {
  const clean = String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

function worktreeFailure(backend: string, diagnostic: string): Run {
  return {
    answer: '',
    usage: { input: 0, cached: 0, output: 0 },
    failure: `${backend} could not set up the requested worktree.${diagnostic.trim() ? ` ${short(diagnostic.trim())}` : ''}`,
    stopped: false,
  }
}

export function progressOf(item: any, started = false): string {
  switch (item?.type) {
    case 'command_execution': {
      const command = short(item.command).replace(/\s+/g, ' ')
      const tail = short(String(item.aggregated_output ?? '').trim().split('\n').slice(-3).join('\n').slice(-600), 600)
      return started ? `$ ${command} (running)\n` : `$ ${command} (exit ${item.exit_code ?? '?'})\n${tail ? `${tail}\n` : ''}`
    }
    case 'reasoning':
    case 'agent_message':
      return !started && item.text ? `${short(item.text, 800)}\n` : ''
    case 'file_change':
      return `${started ? 'editing' : 'edited'} ${short((item.changes ?? []).map((c: any) => c.path).join(', '))}\n`
    case 'mcp_tool_call':
      return `mcp ${short(item.server)}/${short(item.tool)}${started ? ' (running)' : ''}\n`
    case 'web_search':
      return `search ${short(item.query)}\n`
    default:
      return ''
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
  log: string,
  note: string,
  onThread: (thread: string) => Promise<void> = async () => {},
  agentId?: string,
  backend: Backend = 'codex',
): AsyncGenerator<string, Run> {
  const stopped = new AbortController()
  signal = AbortSignal.any([signal, stopped.signal])
  const run: Run = { answer: '', usage: { input: 0, cached: 0, output: 0 }, failure: '', stopped: false }
  let journal = ''
  // The fs API writes snapshots; flush each event, not just finally. Bound the
  // journal so long noisy tasks cannot exhaust the hook's memory or fs limit.
  const record = async (text: string) => {
    journal = (journal + `[${new Date(await $.clock.now()).toISOString()}] ${text.trimEnd()}\n`).slice(-250000)
    await $.fs.write(log, journal).catch(() => undefined)
  }
  let buffered = ''
  let exit: number | null = null
  let endedBySignal = false
  let finished = false
  let failed = false
  let messageReceived = false
  let heartbeat = false
  let wake: (() => void) | undefined
  const notify = () => wake?.()
  const messageWake = () => { messageReceived = true; notify() }
  if (agentId) messageWakes.set(agentId, messageWake)
  const timer = $.clock.every(60000, () => { heartbeat = true; notify() })
  signal.addEventListener('abort', notify, { once: true })
  const child = $.process.spawn({ argv, input, ...(cwd ? { cwd } : {}) })
  let closing: Promise<unknown> | undefined
  const close = () => closing ??= child.return(undefined as never).catch(() => undefined)
  const stop = async () => {
    stopped.abort()
    void close()
    await record('stopped (session end)')
  }
  activeRuns.add(stop)
  let pending: Promise<void> | undefined
  let received: Awaited<ReturnType<typeof child.next>> | undefined
  let readError: unknown
  const read = () => {
    pending = child.next().then(s => { received = s; notify() }, error => { readError = error; notify() })
  }
  // Antigravity stream-json: init (conversation id), step_update (tool steps,
  // streamed text) and a final result carrying the whole answer and usage.
  const agyEvent = async (ev: any, line: string): Promise<string> => {
    if (ev.event === 'init' && typeof ev.init === 'object') {
      const id = ev.conversation_id
      if (typeof id === 'string') { run.thread = id; await onThread(id); await record(`init ${id}`) }
    } else if (ev.event === 'step_update') {
      const u = ev.step_update ?? {}
      if (typeof u.conversation_id === 'string' && !run.thread) { run.thread = u.conversation_id; await onThread(u.conversation_id) }
      if (u.step_type === 'tool') {
        const target = short(Object.values(u.tool_info?.parameters ?? {}).join(' '), 200)
        const progress = u.state === 'ACTIVE' ? `${u.tool_name} ${target} (running)\n`
          : u.state === 'ERROR' ? `${u.tool_name} ${target} (error: ${short(u.tool_info?.error?.message, 160)})\n`
          : u.state === 'DONE' ? `${u.tool_name} ${target}\n` : ''
        if (progress) await record(`tool ${progress}`)
        return progress
      }
    } else if (ev.event === 'result' && ev.result) {
      const r = ev.result
      run.answer = r.response ?? ''
      run.usage.input += r.usage?.input_tokens ?? 0
      run.usage.cached += r.usage?.cache_read_tokens ?? 0
      run.usage.output += (r.usage?.output_tokens ?? 0) + (r.usage?.thinking_tokens ?? 0)
      if (r.status && r.status !== 'SUCCESS') { failed = true; run.failure += `\nstatus ${r.status}` }
      if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
        // Not a failure by itself if agy still produced an answer; it explains an empty answer.
        run.failure += `\nDenied actions: ${r.denied_actions.map((d: any) => d.display_name ?? d.action).join(', ')}`
      }
      await record(`result ${short(line, 2000)}`)
    }
    return ''
  }
  const event = async (line: string): Promise<string> => {
    let ev: any
    try { ev = JSON.parse(line) } catch { return '' }
    if (backend === 'agy') return agyEvent(ev, line)
    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
      run.thread = ev.thread_id
      // Save before reading or yielding the next event: an abort can come at
      // any yield, including the very first command's start.
      await onThread(ev.thread_id)
      await record(`thread.started ${ev.thread_id}`)
    } else if (ev.type === 'item.started' || ev.type === 'item.completed') {
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') run.answer = ev.item.text ?? ''
      const progress = progressOf(ev.item, ev.type === 'item.started')
      await record(`${ev.type} ${ev.item?.type ?? 'unknown'} ${progress}`)
      return progress
    } else if (ev.type === 'turn.completed' && ev.usage) {
      run.usage.input += ev.usage.input_tokens ?? 0
      run.usage.cached += ev.usage.cached_input_tokens ?? 0
      run.usage.output += ev.usage.output_tokens ?? 0
      await record(`turn.completed ${JSON.stringify(ev.usage)}`)
    } else if (ev.type === 'turn.failed' || ev.type === 'error') {
      failed = true
      run.failure = (run.failure + `\n${ev.error?.message ?? ev.message ?? line}`).slice(-4000)
      await record(`${ev.type} ${short(run.failure, 2000)}`)
    }
    return ''
  }
  try {
    // Antigravity's print prompt is the final argument. Keep it out of the
    // command header just as Codex's stdin prompt stays out of that header.
    const loggedArgv = backend === 'agy' ? [...argv.slice(0, -1), '[prompt omitted]'] : argv
    await record(`# ${note}\n$ ${loggedArgv.join(' ')}\ncwd: ${cwd ?? '(session directory)'}`)
    read()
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
    failed = !signal.aborted
    if (!signal.aborted) run.failure = `${run.failure}\n${String(error)}`.slice(-4000)
  } finally {
    if (agentId && messageWakes.get(agentId) === messageWake) messageWakes.delete(agentId)
    timer.cancel()
    signal.removeEventListener('abort', notify)
    run.stopped = signal.aborted || endedBySignal || !finished
    // The native spawn stream kills the process group AND descendants (TERM,
    // then KILL), on abort, return or module/session disposal. An in-flight
    // read is rejected by next.signal before return(), so it cannot deadlock.
    if (!finished) await close()
    await pending
    activeRuns.delete(stop)
    await record(run.stopped ? 'stopped' : `exited ${exit}`)
  }
  const who = backend === 'agy' ? 'Antigravity' : 'Codex'
  if (run.stopped) run.failure = `${who} stopped. Thread ${run.thread ?? '(not started)'} can be resumed.\n${run.failure.trim()}`
  else if (exit !== 0 || failed || !run.answer)
    run.failure = `${who} exited ${exit ?? 'on a signal'}${run.answer ? '' : ' without an answer'}.\n${run.failure.trim().slice(-2000)}`
  else run.failure = ''
  if (run.failure) run.failure += `\nBridge log: ${log}`
  return run
}

// The engine prefixes the declared plugin name to each registered family.
export function agentRegistrations(backend: Backend): { name: string; description: string; prompt: string }[] {
  const families = backend === 'agy' ? AGY_FAMILIES : FAMILIES
  return Object.entries(families).map(([name, { description }]) => ({
    name,
    description,
    // The bridge answers every worker step before the placeholder can be used.
    prompt: `${backend} subagent placeholder.`,
  }))
}

async function ownAgent($: EngineInterface, selected: Backend, agentId?: string) {
  const agent = await lookup($, agentId)
  return agent && backendOf(agent) === selected ? agent : undefined
}

export function registerBridge(on: Parameters<Register>[0], selected: Backend) {
  on('session.receive', async ($, e, next) => {
    if (e.agentId && await ownAgent($, selected, e.agentId)) {
      await enqueue($, e.agentId, e.text)
    }
    return next(e)
  })
  // The engine records a message sent to a running agent as a meta row the
  // transcript reads leave out, and session.receive does not fire for an
  // in-process agent; the SendMessage call itself is the reliable sighting.
  // An idle agent needs none of this: its resume carries the message.
  on('tool.call', { tool: 'SendMessage' }, async ($, e, next): Promise<ToolCallResult> => {
    const to = typeof e.to === 'string' ? e.to.replace(/\s*\[[^\]]*\]\s*$/, '').trim() : ''
    if (to && typeof e.message === 'string' && messageWakes.has(to) && await ownAgent($, selected, to)) await enqueue($, to, e.message)
    return next(e)
  })
  on('session.end', async ($, e, next) => {
    await stopActiveRuns()
    return next(e)
  })

  on('tool.describe', { tool: 'Agent' }, async ($, e, next) => {
    const described = await next(e)
    return { ...described, description: `${described.description}\n\n${ROUTING[selected]}` }
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    for (const r of agentRegistrations(selected)) await $.agent.register(r)
    return started
  })

  // Note what the Agent call asked for. Worktree isolation goes to Codex's own
  // managed worktree, since the subagent's loop never runs tools itself.
  on('tool.call', { tool: 'Agent' }, async ($, e, next): Promise<ToolCallResult> => {
    if (typeof e.subagent_type !== 'string' || parseType(e.subagent_type)?.backend !== selected || !e.tool_use_id) return next(e)
    const worktree = e.isolation === 'worktree'
    pending.set(e.tool_use_id, { effort: typeof e.effort === 'string' ? e.effort : undefined, worktree })
    if (!worktree) return next(e)
    const { isolation: _, ...rest } = e
    return next(rest)
  })

  on('agent.spawn', async ($, e, next) => {
    const parsed = parseType(e.subagentType)
    if (parsed?.backend !== selected) return next(e)
    const { family, backend } = parsed
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    spawning.add(ready)
    try {
      // Resolve before starting the loop, then persist its settings before
      // releasing its first step. The reported model remains Codex's model.
      const asked = pending.get(e.tool_use_id)
      const model = await resolveModel($, family, backend, asked?.effort)
      const spawned = await next(e)
      if (!spawned.agentId) return spawned
      pending.delete(e.tool_use_id)
      await remember($, spawned.agentId, {
        backend,
        family,
        effort: asked?.effort,
        permissionMode: e.permissionMode,
        worktree: asked?.worktree,
        cwd: e.cwd ?? await $.session.cwd().catch(() => undefined),
        spawnModel: model,
        initialPrompt: e.prompt,
      })
      return model ? { ...spawned, model } : spawned
    } finally {
      spawning.delete(ready)
      release()
    }
  })

  on('turn.step', async function* ($, e, next) {
    const agent = await ownAgent($, selected, e.agentId)
    if (!agent || !e.agentId) return yield* next(e)

    const initialPrompt = agent.thread || agent.answer ? undefined : agent.initialPrompt
    const { text: input, signals, inboxCount, queued, shape } = await newInput($, e.agentId, initialPrompt)
    // The engine can request a handback without exposing its transcript or
    // tools. Try it once. Schema workflows reject SubagentHandback, and
    // issuing it on every re-ask traps the worker in a loop.
    if (!input && agent.answer && e.index > 0) {
      if (e.index > 1) throw new Error('Claude Code did not accept the worker handback. For an external Workflow agent, omit the schema option.')
      signals.push('re-asked')
    }
    const handback = signals.length > 0
    const model = await resolveModel($, agent.family, backendOf(agent), agent.effort)
    let answer = agent.answer ?? ''
    const usage: TurnUsage = {
      model: model ?? 'codex',
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }

    if (!input && agent.answer) {
      // No run: still leave a trace of what this step saw, to diagnose lost input.
      const tmp = ((await $.env.get('TMPDIR')) ?? '/tmp').replace(/\/?$/, '/')
      const api = await $.session.messages({ agentId: e.agentId, as: 'api' }).catch(() => undefined)
      const tailApi = Array.isArray(api) ? api.slice(-4).map(m => `${m.role}[${m.content.map(b => b.type + (b.type === 'text' && typeof b.text === 'string' ? `:"${short(b.text, 90)}"` : '')).join(', ')}]`).join('\n  ') : String(api && JSON.stringify(api).slice(0, 200))
      const rows = await $.session.messages({ agentId: e.agentId }).catch(() => undefined)
      const tailRows = Array.isArray(rows) ? rows.slice(-4).map(r => `${r.role}:"${short(r.text, 60)}"`).join(' | ') : ''
      await $.fs.write(`${tmp}codex-bridge-${e.agentId}-${Date.now()}-reask.log`, `mod ${VERSION}; step ${e.index}; re-asked; messageCount ${e.messageCount}; inbox ${inboxCount}; queued ${queued}; since: ${shape}\napi tail (${Array.isArray(api) ? api.length : '?'}):\n  ${tailApi}\nrows tail: ${tailRows}\n`).catch(() => undefined)
    }

    // Nothing new for Codex (only harness nudges): deliver the last answer again.
    if (input || !agent.answer) {
      const shared = [
        '--json',
        '--skip-git-repo-check',
        ...(model ? ['-m', model] : []),
        ...(agent.effort && EFFORTS.has(agent.effort) ? ['-c', `model_reasoning_effort="${agent.effort}"`] : []),
      ]
      const isAgy = backendOf(agent) === 'agy'
      const bin = isAgy ? await agyBin($) : await codexBin($)
      const forceBypass = await $.env.get('CLAUDE_WORKER_BYPASS_PERMISSIONS') === '1'
      const policy = permissionArgs(backendOf(agent), forceBypass ? 'bypassPermissions' : agent.permissionMode)
      const tmp = ((await $.env.get('TMPDIR')) ?? '/tmp').replace(/\/?$/, '/')
      let runNumber = 0
      const runOnce = async function* (prompt: string, note: string): AsyncGenerator<string, Run> {
        // agy has no managed worktrees: make one ourselves before the first run.
        if (isAgy && agent.worktree && !agent.worktreePath) {
          const top = await $.process.run(['git', '-C', agent.cwd ?? '.', 'rev-parse', '--show-toplevel'])
          if (top.exitCode !== 0) return worktreeFailure('Antigravity', top.stderr)
          const head = await $.process.run(['git', '-C', agent.cwd ?? '.', 'rev-parse', 'HEAD'])
          if (head.exitCode !== 0) return worktreeFailure('Antigravity', head.stderr)
          const path = `${tmp}agy-worktree-${e.agentId}`
          const made = await $.process.run(['git', '-C', top.stdout.trim(), 'worktree', 'add', '--detach', path, head.stdout.trim()])
          if (made.exitCode !== 0) return worktreeFailure('Antigravity', made.stderr)
          Object.assign(agent, { worktreePath: path, repo: top.stdout.trim(), base: head.stdout.trim() })
          await remember($, e.agentId!, agent)
        }
        const agyArgv = [
          bin,
          '--output-format', 'stream-json',
          ...(model ? ['--model', model] : []),
          ...policy,
          ...(agent.thread ? ['--conversation', agent.thread] : []),
          '-p', prompt,
        ]
        const argv = isAgy ? agyArgv : agent.thread
          ? [bin, 'exec', 'resume', ...shared, ...policy, agent.thread, '-']
          : [bin, 'exec', ...shared, ...policy, ...(agent.worktree ? ['--worktree'] : []), '-']
        // Resume in the original directory, recreating an unchanged worktree
        // removed by an earlier step. This step settles only after all runs.
        const cwd = agent.worktreePath ?? agent.cwd
        if (agent.thread && agent.worktreePath && agent.repo && agent.base &&
            !(await $.fs.exists(agent.worktreePath).catch(() => false))) {
          const made = await $.process.run(['git', '-C', agent.repo, 'worktree', 'add', '--detach', agent.worktreePath, agent.base])
          if (made.exitCode !== 0) return worktreeFailure(label(agent), made.stderr)
        }
        const log = `${tmp}${isAgy ? 'agy' : 'codex'}-bridge-${e.agentId}-${Date.now()}-${runNumber++}.log`
        return yield* runCodex($, argv, isAgy ? '' : prompt, cwd, next.signal, log, note, async thread => {
          // Persist before any progress yield, even if discovery fails.
          agent.thread = thread
          delete agent.initialPrompt
          await remember($, e.agentId!, agent)
          if (!isAgy && agent.worktree && !agent.worktreePath) {
            Object.assign(agent, await worktreeOf($, thread).catch(() => undefined))
            await remember($, e.agentId!, agent)
          }
        }, e.agentId, backendOf(agent))
      }
      const relay = async function* (stream: AsyncGenerator<string, Run>) {
        try {
          let step = await stream.next()
          while (!step.done) {
            yield { kind: 'thinking' as const, index: 0, text: step.value }
            step = await stream.next()
          }
          usage.input_tokens += step.value.usage.input - step.value.usage.cached
          usage.output_tokens += step.value.usage.output
          usage.cache_read_input_tokens += step.value.usage.cached
          return step.value
        } finally {
          // Consumer return at a progress yield still closes the process group.
          await stream.return(undefined as never)
        }
      }
      let run: Run = yield* relay(runOnce(input || 'Continue.', `mod ${VERSION}; step ${e.index}; inbox consumed: ${inboxCount}; queued in transcript: ${queued}; since last answer: ${shape || 'none'}; handback: ${signals.join(', ') || 'none'}; spawn model: ${agent.spawnModel ?? 'unknown'}; step model: ${e.model}`))
      answer = run.failure || run.answer
      while (!run.stopped && !run.failure && !next.signal.aborted) {
        const follow = await drainInbox($, e.agentId)
        if (!follow.length) break
        const prompt = follow.join('\n\n')
        yield { kind: 'thinking', index: 0, text: `Sending ${follow.length} follow-up message(s) to ${label(agent)}…\n` }
        run = yield* relay(runOnce(prompt, `mod ${VERSION}; step ${e.index}; follow-up of ${follow.length} message(s)`))
        answer += `\n\n---\n\n**Follow-up:** ${short(prompt, 300)}\n\n${run.failure || run.answer}`
      }
      const thread = run.thread ?? agent.thread
      let settled: CodexAgent = { ...agent, thread }
      if (!isAgy && agent.worktree && thread && !agent.worktreePath)
        settled = { ...settled, ...(await worktreeOf($, thread).catch(() => undefined)) }
      const kept = agent.worktree && !run.stopped && !run.failure ? await settleWorktree($, settled).catch(() => '') : ''
      answer += kept
      delete settled.initialPrompt
      await remember($, e.agentId, { ...settled, answer })
    }

    if (handback) {
      const id = `toolu_codex${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
      const call = { message: answer }
      yield { kind: 'tool', index: 1, id, name: 'SubagentHandback' }
      yield { kind: 'input', index: 1, json: JSON.stringify(call) }
      yield { kind: 'stop', stopReason: 'tool_use', usage }
      return {
        turnId: e.turnId,
        index: e.index,
        answer: '',
        toolUses: [{ name: 'SubagentHandback', input: call }],
        stopReason: 'tool_use',
        usage,
      }
    }
    yield { kind: 'text', index: 1, text: answer }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage }
  })
}
