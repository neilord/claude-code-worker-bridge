import type { EngineInterface, PluginOptions, Register, ToolCallResult, TurnStepChunk, TurnStepInput, TurnStepResult, TurnUsage } from 'claude-code'

// Codex as native subagents. Each `codex:<family>` agent type is an ordinary
// Claude Code subagent (background by default, tasks pane, SendMessage,
// TaskStop, worktree isolation), but its model turns never reach the
// Anthropic API: the turn.step hook answers each one by running the Codex
// CLI, so the work happens in the Codex harness on OpenAI models.

// Like `sonnet` or `opus`, a family names no version: it resolves to the
// newest listed model of that family in the Codex model catalog, on every run,
// so a resumed thread moves to a newer model too.
type Family = { fallback: string; description: string; optIn?: true; claude?: true }

const FAMILIES: Record<string, Family> = {
  sol: {
    fallback: 'gpt-6.1-sol',
    description: 'Default for implementation, debugging, tests, refactors, scripts, research, and code review. Codex budget, low–max effort (low for chores, high/xhigh for hard problems).',
  },
  luna: {
    fallback: 'gpt-6-luna',
    description: 'Low-cost mechanical edits and lookups. Codex budget, low–max effort.',
    optIn: true,
  },
  astra: {
    fallback: 'gpt-6-astra',
    description: 'Read-only second opinions or plans for exceptionally hard problems. Codex budget, low–max effort.',
    optIn: true,
  },
}

// Antigravity CLI (`agy`) workers. A family is a Gemini 4 tier; the model slug is
// `gemini-4-<family>-<effort>`, picked from `agy models` on every run.
const AGY_FAMILIES: Record<string, Family> = {
  neon: {
    fallback: 'gemini-4-neon',
    description: 'Top Gemini model for an independent view, especially reviewing Codex or Claude work. Use when Codex is rate-limited. Antigravity budget, low–xhigh effort.',
  },
  carbon: {
    fallback: 'gemini-4-carbon',
    description: 'Balanced Gemini for routine work. Antigravity budget, low–high effort.',
    optIn: true,
  },
  hydrogen: {
    fallback: 'gemini-4-hydrogen',
    description: 'Fast Gemini lookups and mechanical edits. Antigravity budget, low–xhigh effort.',
    optIn: true,
  },
  // Claude models served through Antigravity: newest listed version, low/medium/high only.
  sonnet: {
    claude: true,
    fallback: 'claude-sonnet-5-5',
    description: 'Claude Sonnet for UI, frontend, and general work. Antigravity budget, low–high effort.',
    optIn: true,
  },
  opus: {
    claude: true,
    fallback: 'claude-opus-5-5',
    description: 'Claude Opus for architecture, subtle bugs, and critical review when Claude usage is tight. Antigravity budget, low–high effort.',
  },
}

// Written into every bridge log, so a log shows which build of the mod ran.
const VERSION = '0.7.1'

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
  workflow?: true
  workflowSpawnCwd?: string
  agentToolWorktree?: boolean
  outputSchema?: string
  originalSchema?: Schema
  spawnError?: string
  thread?: string
  answer?: string
  structuredAnswer?: Record<string, unknown>
  retryPrompt?: string
  schemaAttempt?: { turnId: string; answer: string; confirmed: boolean }
  // The bridge-managed worktree, its repository and starting commit.
  worktreePath?: string
  repo?: string
  base?: string
  manualWorktree?: boolean
  engineWorktree?: string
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
const closing = new Set<string>()
type Delivery = { text: string; toolId?: string }
type Inbox = {
  pending: Delivery[]
  turnId?: string
  transcript: string[]
  toolIds?: string[]
}

async function readInbox($: EngineInterface, agentId: string): Promise<Inbox> {
  const state = await $.store.get(`inbox:${agentId}`) as Inbox | string[] | undefined
  if (state && !Array.isArray(state)) return state
  return { pending: (state ?? []).map(text => ({ text: cleanMessage(text) })), transcript: [] }
}

async function withInbox<T>(agentId: string, action: () => Promise<T>): Promise<T> {
  const previous = inboxLocks.get(agentId) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(action)
  inboxLocks.set(agentId, current)
  try { return await current }
  finally { if (inboxLocks.get(agentId) === current) inboxLocks.delete(agentId) }
}

// A message for an agent whose run is in progress waits here; Codex
// cannot take input mid-run, so the bridge sends it once the run ends.
async function enqueue($: EngineInterface, agentId: string, message: string, toolId?: string) {
  const text = cleanMessage(message)
  const queued = await withInbox(agentId, async () => {
    if (closing.has(agentId)) return false
    if (!text) return true
    const inbox = await readInbox($, agentId)
    if (toolId && inbox.toolIds?.includes(toolId)) return true
    await $.store.set(`inbox:${agentId}`, {
      ...inbox,
      pending: [...inbox.pending, { text, toolId }],
      toolIds: toolId ? [...(inbox.toolIds ?? []), toolId] : inbox.toolIds,
    })
    return true
  })
  if (queued) messageWakes.get(agentId)?.()
  return queued
}

async function drainInbox($: EngineInterface, agentId: string): Promise<string[]> {
  return withInbox(agentId, async () => {
    const inbox = await readInbox($, agentId)
    const follow = inbox.pending.map(entry => entry.text).filter(Boolean)
    if (inbox.pending.length) await $.store.set(`inbox:${agentId}`, { ...inbox, pending: [] })
    // Coordinate the final empty check and core delivery with enqueue.
    if (!follow.length) closing.add(agentId)
    return follow
  })
}
export async function stopActiveRuns() {
  // SessionEnd has a short shared deadline: start native cleanup and flush
  // the stop marker promptly, rather than waiting out the TERM grace period.
  await Promise.all([...activeRuns].map(stop => stop()))
}

const backendOf = (agent: { backend?: Backend }): Backend => agent.backend ?? 'codex'
const label = (agent: { backend?: Backend }) => (backendOf(agent) === 'agy' ? 'Antigravity' : 'Codex')

const readOnly = (mode?: string) => !['default', 'acceptEdits', 'auto', 'bypassPermissions'].includes(mode ?? '')
const AGY_READ_ONLY_ERROR = 'Antigravity workers are unavailable in read-only permission modes. Use a Codex worker for this task.'

async function permissionArgs($: EngineInterface, backend: Backend, mode?: string): Promise<string[]> {
  if (backend === 'agy') {
    if (mode === 'bypassPermissions') return ['--dangerously-skip-permissions', '--settings', '{"enableTerminalSandbox":false}']
    // agy's plan prompt still permits artifact writes and defers to tool rules.
    if (readOnly(mode)) throw new Error(AGY_READ_ONLY_ERROR)
    // A command allow rule can also approve a host command. Only auto-approve
    // commands through the sandbox policy, with no session command grants.
    const network = mode === 'auto'
    const settingsPath = `${await $.env.get('HOME')}/.gemini/antigravity-cli/settings.json`
    const rules = await $.fs.exists(settingsPath) ? JSON.parse(await $.fs.read(settingsPath))?.permissions : undefined
    const deny = ['unsandboxed(*)', ...(network ? [] : ['read_url(*)'])]
    return ['--sandbox', '--mode', 'accept-edits', '--settings', JSON.stringify({
      toolPermission: 'proceed-in-sandbox',
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: network ? ['read_url(*)'] : [],
        deny: [...new Set([...deny, ...(Array.isArray(rules?.deny) ? rules.deny : [])])],
        ...(Array.isArray(rules?.ask) ? { ask: rules.ask } : {}),
      },
    })]
  }
  if (mode === 'bypassPermissions') return ['--dangerously-bypass-approvals-and-sandbox']
  return [
    '-c', 'approval_policy="never"',
    '-c', `sandbox_mode="${readOnly(mode) ? 'read-only' : 'workspace-write'}"`,
    ...(readOnly(mode) ? [
      '--ignore-user-config', '--ignore-rules', '-c', 'mcp_servers={}',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
      '--disable', 'browser_use', '--disable', 'browser_use_external', '--disable', 'in_app_browser',
      '--disable', 'image_generation', '--disable', 'skill_mcp_dependency_install',
      '-c', 'web_search="disabled"',
    ] : []),
    // Always explicit: the user's config.toml must not widen network access.
    ...(readOnly(mode) ? [] : ['-c', `sandbox_workspace_write.network_access=${mode === 'auto'}`]),
  ]
}

// Share the in-flight request and cache a successful catalog per process.
let agyCatalog: Promise<string[]> | undefined
async function resolveAgyModel($: EngineInterface, family: string, effort?: string): Promise<string> {
  const fallback = AGY_FAMILIES[family]!.fallback
  agyCatalog ??= agyBin($).then(async bin => {
    const result = await $.process.run([bin, 'models'])
    if (result.exitCode !== 0) return []
    return result.stdout.split('\n').map(line => line.trim().split(/\s/)[0] ?? '').filter(Boolean)
  }).catch(() => []).then(models => {
    if (!models.length) agyCatalog = undefined
    return models
  })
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
  const lookup = await $.process.run(['sh', '-c', 'command -v agy'], { timeoutMs: 2000 }).catch(() => undefined)
  const path = lookup?.stdout.trim()
  return lookup?.exitCode === 0 && path?.startsWith('/') ? path : 'agy'
}

// Where Codex made a thread's worktree, and from which commit: the first line
// of the thread's rollout, its session_meta, records both.
async function worktreeOf(
  $: EngineInterface,
  thread: string,
): Promise<{ worktreePath: string; repo?: string; base?: string } | undefined> {
  const config = await $.env.get('CODEX_HOME') || `${await $.env.get('HOME')}/.codex`
  const found = await $.process.run(['find', `${config}/sessions`, '-name', `rollout-*${thread}.jsonl`])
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
      // agy worktrees share a parent directory.
      if (backendOf(agent) === 'codex' && !agent.manualWorktree)
        await $.process.run(['rmdir', path.replace(/\/[^/]+\/?$/, '')]).catch(() => undefined)
      return ''
    }
  }
  return `\n\nWorktree kept with changes: ${path}`
}

async function lookup($: EngineInterface, agentId: string, backend: Backend, family: string): Promise<CodexAgent> {
  const known = agents.get(agentId)
  if (known && backendOf(known) === backend && known.family === family) return known
  const stored = (await $.store.get(`agent:${agentId}`)) as CodexAgent | undefined
  if (stored && backendOf(stored) === backend && stored.family === family) {
    agents.set(agentId, stored)
    return stored
  }
  const fresh: CodexAgent = { backend, family, cwd: await $.session.cwd().catch(() => undefined) }
  agents.set(agentId, fresh)
  return fresh
}

async function remember($: EngineInterface, agentId: string, agent: CodexAgent) {
  agents.set(agentId, agent)
  await $.store.set(`agent:${agentId}`, agent)
}

// Harness text the engine adds to a subagent's conversation (reminders,
// hand-back nudges): meant for a Claude loop, never forwarded to Codex.
const STRUCTURED_NUDGE = '[structured-output-enforce]'
const SCHEMA_PREFIX = 'Worker output schema: '
const JSON_ENVELOPE = JSON.stringify({
  type: 'object', properties: { json: { type: 'string' } }, required: ['json'], additionalProperties: false,
})
const HARNESS = /<system-reminder>[\s\S]*?<\/system-reminder>|^\[(?:handback-[^\]]*|structured-output-enforce)\].*$/gm
// Receive may carry the engine's running-agent wrapper, or just the body.
const QUEUED = /sent (?:you )?a message while you were working:\s*\n?([\s\S]*?)(?=<\/system-reminder>|$)/gi
const cleanMessage = (text: string) => text.replace(HARNESS, '').trim()
  .replace(/\n*\s*Address this before completing your current task\.?\s*$/i, '')
  .replace(/^(?:the\s+coordinator|(?:the|a)\s+peer(?:\s+session)?|the\s+[^\n]+?agent)\s+sent\s+(?:you\s+)?a\s+message\s+while\s+you\s+were\s+working\s*:\s*/i, '').trim()

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {}
  return undefined
}

type Schema = Record<string, unknown>
const schemaObject = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value)
const SCHEMA_KEYS = new Set([
  'type', 'title', 'description', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', '$defs', 'definitions', '$ref', 'anyOf',
  'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'minItems', 'maxItems',
])
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

function schemaReference(root: Schema, ref: unknown): Schema | undefined {
  if (ref === '#') return root
  if (typeof ref !== 'string') return undefined
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref)
  if (!match) return undefined
  const definitions = root[match[1]!]
  const key = match[2]!.replace(/~1/g, '/').replace(/~0/g, '~')
  const target = schemaObject(definitions) && Object.hasOwn(definitions, key) ? definitions[key] : undefined
  return schemaObject(target) ? target : undefined
}

// Strict Codex objects require every property. A null from an optional slot
// stands for omission when handing the result back to Claude Code.
function strictCodexSchema(root: Schema): Schema {
  function convert(node: unknown, path: string, inUnion = false): Schema {
    const reject = (reason: string): never => { throw new Error(`Codex output schema at ${path}: ${reason}.`) }
    if (!schemaObject(node)) return reject('expected a schema object')
    const out = { ...node }
    for (const key of Object.keys(node))
      if (!SCHEMA_KEYS.has(key)) reject(`unsupported keyword "${key}"`)
    const types = Array.isArray(node.type) ? node.type : [node.type]
    if (Object.hasOwn(node, 'type') && (types.some(t => !SCHEMA_TYPES.has(t)) ||
        (Array.isArray(node.type) && (types.length !== 2 || new Set(types).size !== 2 || !types.includes('null')))))
      reject('use a single type or a nullable type pair')
    if ('$ref' in node && (inUnion || !schemaReference(root, node.$ref) ||
        Object.keys(node).some(k => !['$ref', 'title', 'description'].includes(k))))
      reject('use a standalone reference to the root or one of its definitions, outside anyOf')
    if ('anyOf' in node) {
      if (!Array.isArray(node.anyOf) || !node.anyOf.length) return reject('anyOf must be a nonempty array')
      if ('type' in node || 'properties' in node || 'items' in node) reject('anyOf cannot be combined with type, properties, or items')
      out.anyOf = node.anyOf.map((child, i) => convert(child, `${path}.anyOf[${i}]`, true))
    }
    if (types.includes('object')) {
      if ('additionalProperties' in node && node.additionalProperties !== false) reject('additionalProperties must be false')
      const properties = node.properties ?? {}
      if (!schemaObject(properties)) return reject('properties must be an object')
      const required = node.required ?? []
      if (!Array.isArray(required) || required.some(key => typeof key !== 'string' || !Object.hasOwn(properties, key)))
        return reject('required must list declared property names')
      out.properties = Object.fromEntries(Object.entries(properties).map(([key, child]) => {
        const childSchema = convert(child, `${path}.properties[${JSON.stringify(key)}]`, inUnion)
        if (required.includes(key)) return [key, childSchema]
        if (inUnion) reject('optional properties inside anyOf are unsupported')
        return [key, { anyOf: [childSchema, { type: 'null' }] }]
      }))
      out.additionalProperties = false
      out.required = Object.keys(properties)
    } else if (['properties', 'required', 'additionalProperties'].some(k => k in node)) {
      reject('object keywords require an object type')
    }
    if (types.includes('array')) out.items = convert(node.items, `${path}.items`, inUnion)
    else if ('items' in node) reject('items requires an array type')
    for (const key of ['$defs', 'definitions']) {
      if (!(key in node)) continue
      const definitions = node[key]
      if (!schemaObject(definitions) || node !== root) return reject(`${key} must be an object at the root`)
      out[key] = Object.fromEntries(Object.entries(definitions).map(([name, child]) =>
        [name, convert(child, `${path}.${key}[${JSON.stringify(name)}]`)]))
    }
    if ('const' in node) {
      if ('enum' in node) reject('const cannot be combined with enum')
      delete out.const
      out.enum = [node.const]
    }
    if (!('type' in node || 'anyOf' in node || '$ref' in node || 'enum' in out))
      reject('expected a type, anyOf, enum, const or reference')
    return out
  }
  return convert(root, '$')
}

function omitOptionalNulls(root: Schema, result: Schema): Schema {
  function visit(value: unknown, node: Schema, followed = new Set<Schema>()): unknown {
    if (node.$ref) {
      const target = schemaReference(root, node.$ref)
      if (target && !followed.has(target)) {
        followed.add(target)
        return visit(value, target, followed)
      }
    }
    if (Array.isArray(value) && schemaObject(node.items)) {
      const items = node.items
      return value.map(item => visit(item, items))
    }
    if (!schemaObject(value) || !schemaObject(node.properties)) return value
    const properties = node.properties
    const required = Array.isArray(node.required) ? node.required : []
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
      const childSchema = Object.hasOwn(properties, key) ? properties[key] : undefined
      if (!schemaObject(childSchema)) return [[key, child]]
      if (child === null && !required.includes(key)) return []
      return [[key, visit(child, childSchema)]]
    }))
  }
  return visit(result, root) as Schema
}

function workflowPrompt(backend: Backend, prompt: string): { prompt: string; outputSchema?: string; originalSchema?: Schema } {
  if (!prompt.startsWith(SCHEMA_PREFIX)) return { prompt }
  const newline = prompt.indexOf('\n')
  const schema = newline < 0 ? undefined : jsonObject(prompt.slice(SCHEMA_PREFIX.length, newline))
  const brief = prompt.slice(newline + 1).trimStart()
  if (!schema || !brief) throw new Error('Worker output schema must be a single-line JSON object followed by the agent prompt.')
  return { prompt: brief, ...workerSchema(backend, schema) }
}

function workerSchema(backend: Backend, schema: Schema) {
  if (schema.type !== 'object') throw new Error(`${backend === 'agy' ? 'Antigravity' : 'Codex'} requires an output schema with root type "object".`)
  return {
    outputSchema: JSON.stringify(backend === 'codex' ? strictCodexSchema(schema) : schema),
    originalSchema: backend === 'codex' ? schema : undefined,
  }
}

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
  turnId: string,
  initialPrompt?: string,
  workflow?: boolean,
) {
  const signals: string[] = []
  const rows = await $.session.messages({ agentId }).catch(error => {
    if (!workflow) throw error
    return undefined
  })
  // Workflow agents can live outside the session transcript lookup. Their
  // spawn prompt is still sufficient for the initial step.
  const visible = Array.isArray(rows) ? rows : []
  if (visible.some(r => r.role === 'user' && r.text.includes('SubagentHandback('))) signals.push('rows')
  const api = await $.session.messages({ agentId, as: 'api' }).catch(() => undefined)
  const transcriptHidden = !Array.isArray(rows) && !Array.isArray(api)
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
  const trailing = (workflow && initialPrompt) || tail.map(cleanMessage).filter(Boolean).join('\n\n') || initialPrompt || ''
  // A message delivered mid-run is a meta row the rows form leaves out; the
  // API form may carry it after the last answer as an extra delivery channel.
  const start = Array.isArray(api) ? api.findLastIndex(m => m.role === 'assistant') + 1 : 0
  const since = Array.isArray(api) ? api.slice(start) : []
  const texts = since.flatMap(m => m.role === 'user' ? m.content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text as string) : [])
  const structuredNudge = texts.some(text => text.startsWith(STRUCTURED_NUDGE))
    || visible.some(row => row.role === 'user' && row.text.startsWith(STRUCTURED_NUDGE))
  const queued = since.flatMap((row, i) => row.role === 'user' ? row.content.flatMap((block, j) =>
    block.type === 'text' && typeof block.text === 'string'
      ? [...block.text.matchAll(QUEUED)].map((match, k) => ({
          id: `${start + i}:${j}:${k}`, text: cleanMessage(match[1] ?? ''),
        }))
      : []) : [])
  return withInbox(agentId, async () => {
    const inbox = await readInbox($, agentId)
    const transcript = new Set(inbox.turnId === turnId ? inbox.transcript : [])
    const messages = inbox.pending.map(entry => entry.text)
    for (const entry of queued) {
      if (!entry.text || transcript.has(entry.id)) continue
      transcript.add(entry.id)
      messages.push(entry.text)
    }
    if (inbox.pending.length || queued.length || inbox.turnId !== turnId)
      await $.store.set(`inbox:${agentId}`, {
        pending: [], turnId, transcript: [...transcript],
        toolIds: inbox.turnId === turnId ? inbox.toolIds : inbox.pending.flatMap(entry => entry.toolId ? [entry.toolId] : []),
      })
    return {
      text: [...messages, trailing].filter(Boolean).join('\n\n'),
      structuredNudge, signals, transcriptHidden,
    }
  })
}

export type Run = { answer: string; structuredOutput?: unknown; thread?: string; usage: { input: number; cached: number; output: number }; failure: string; stopped: boolean }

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

async function createLog($: EngineInterface, backend: Backend, agentId: string): Promise<string | undefined> {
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
  const journal: string[] = []
  let journalSize = 0
  let flushAt = 0
  const record = async (text: string, force = false) => {
    if (!log) return
    const now = await $.clock.now()
    const entry = `[${new Date(now).toISOString()}] ${short(text.trimEnd(), 2400)}\n`
    journal.push(entry)
    journalSize += entry.length
    while (journalSize > 250000) journalSize -= journal.shift()!.length
    if (!force && now < flushAt) return
    flushAt = now + 1000
    await $.fs.write(log, journal.join('')).catch(() => undefined)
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
  const child = $.process.spawn({ argv, input, ...(cwd ? { cwd } : {}) })
  const timer = $.clock.every(60000, () => { heartbeat = true; notify() })
  if (agentId) messageWakes.set(agentId, messageWake)
  signal.addEventListener('abort', notify, { once: true })
  let closing: Promise<unknown> | undefined
  const close = () => closing ??= child.return(undefined as never).catch(() => undefined)
  const stop = async () => {
    stopped.abort()
    void close()
    await record('stopped (session end)', true)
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
  const agyEvent = async (ev: any): Promise<string> => {
    if (ev.event === 'init' && typeof ev.init === 'object') {
      const id = ev.conversation_id
      if (typeof id === 'string') { run.thread = id; await onThread(id); await record(`init ${id}`, true) }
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
      run.structuredOutput = r.structured_output
      run.answer = r.response || (run.structuredOutput === undefined ? '' : JSON.stringify(run.structuredOutput))
      run.usage.input += r.usage?.input_tokens ?? 0
      run.usage.cached += r.usage?.cache_read_tokens ?? 0
      run.usage.output += (r.usage?.output_tokens ?? 0) + (r.usage?.thinking_tokens ?? 0)
      if (r.status && r.status !== 'SUCCESS') { failed = true; run.failure += `\nstatus ${r.status}: ${short(r.error)}` }
      if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
        // Not a failure by itself if agy still produced an answer; it explains an empty answer.
        run.failure += `\nDenied actions: ${r.denied_actions.map((d: any) => d.display_name ?? d.action).join(', ')}`
      }
      await record(`result ${r.status ?? 'unknown'} ${JSON.stringify(run.usage)}`)
    }
    return ''
  }
  const event = async (line: string): Promise<string> => {
    let ev: any
    try { ev = JSON.parse(line) } catch { return '' }
    if (backend === 'agy') return agyEvent(ev)
    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
      run.thread = ev.thread_id
      // Save before reading or yielding the next event: an abort can come at
      // any yield, including the very first command's start.
      await onThread(ev.thread_id)
      await record(`thread.started ${ev.thread_id}`, true)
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
    await record(`# ${note}\n$ ${argv.join(' ')}\ncwd: ${cwd ?? '(session directory)'}`, true)
    if (log && backend === 'agy' && !signal.aborted) {
      const result = await $.process.run([argv[0]!, '--version'], { cwd, timeoutMs: 2000 }).catch(() => undefined)
      const version = result?.exitCode === 0 ? result.stdout.trim() : ''
      await record(`agy binary: ${argv[0]}; version: ${version || 'unavailable'}`, true)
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
    failed = !signal.aborted
    if (!signal.aborted) run.failure = `${run.failure}\n${String(error)}`.slice(-4000)
  } finally {
    if (agentId && messageWakes.get(agentId) === messageWake) messageWakes.delete(agentId)
    timer.cancel()
    signal.removeEventListener('abort', notify)
    run.stopped = signal.aborted || endedBySignal || !finished
    // Closing the native stream terminates the child. An in-flight read is
    // rejected by next.signal before return(), so it cannot deadlock.
    if (!finished) await close()
    await pending
    activeRuns.delete(stop)
    await record(run.stopped ? 'stopped' : `exited ${exit}`, true)
  }
  const who = backend === 'agy' ? 'Antigravity' : 'Codex'
  if (run.stopped) run.failure = `${who} stopped. Thread ${run.thread ?? '(not started)'} can be resumed.\n${run.failure.trim()}`
  else if (exit !== 0 || failed || !run.answer)
    run.failure = `${who} exited ${exit ?? 'on a signal'}${run.answer ? '' : ' without an answer'}.\n${run.failure.trim().slice(-2000)}`
  else run.failure = ''
  if (run.failure && log) run.failure += `\nBridge log: ${log}`
  return run
}

// The engine prefixes the declared plugin name to each registered family.
export function agentRegistrations(backend: Backend, options: PluginOptions = {}): { name: string; description: string; prompt: string; tools: string[] }[] {
  const families = backend === 'agy' ? AGY_FAMILIES : FAMILIES
  return Object.entries(families)
    .filter(([name, family]) => !family.optIn || options[name] === true)
    .map(([name, { description }]) => ({
      name,
      description,
      // The bridge answers every worker step before the placeholder can be used.
      prompt: `${backend} subagent placeholder.`,
      tools: [],
    }))
}

const GUIDE_HEADING = '## Choosing a worker'
const GUIDE_RULES = 'Verify with a different model family than the builder. Workers process follow-ups between runs.'
const GUIDE_HANDOFF = '\n<!-- worker-bridge:guidance -->'
const MAX_GUIDE_BYTES = 32 * 1024
type GuideContribution = { routing: string; path?: string }

async function renderGuide($: EngineInterface, contributions: GuideContribution[]): Promise<string> {
  const home = await $.env.get('HOME').catch(() => undefined)
  const paths = contributions.flatMap(({ path }) => {
    const value = path?.trim()
    if (value?.startsWith('/')) return [value]
    if (value?.startsWith('~/') && home) return [`${home}/${value.slice(2)}`]
    return []
  })
  if (home) paths.push(`${home}/.config/worker-bridge/guide.md`)
  for (const path of new Set(paths)) {
    const stat = await $.fs.stat(path).catch(() => undefined)
    if (stat?.kind !== 'file' || stat.size === 0) continue
    if (stat.size > MAX_GUIDE_BYTES) break
    const custom = await $.fs.read(path).catch(() => undefined)
    if (!custom) continue
    // Check the returned text too in case the file changed after stat.
    if (custom.length > MAX_GUIDE_BYTES || encodeURI(custom).replace(/%[\dA-F]{2}/g, 'x').length > MAX_GUIDE_BYTES) break
    const text = custom.trim()
    if (!text) continue
    if (text.split('\n', 1)[0]?.trimEnd() === GUIDE_HEADING) return text
    return `${GUIDE_HEADING}\n\n${text}`
  }
  return `${GUIDE_HEADING}\n\n${contributions.map(c => c.routing).join('\n')}\n\n${GUIDE_RULES}`
}

async function* endStep(e: TurnStepInput, answer: string, usage: TurnUsage | null = null, index = 1): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  yield { kind: 'text', index, text: answer }
  yield { kind: 'stop', stopReason: 'end_turn', usage }
  return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage }
}

const bridgeError = (backend: Backend, detail: unknown) =>
  `${label({ backend })} worker bridge failed: ${short(detail, 800)}`
const hookError = (error: { kind: string; message?: string }) =>
  error.message ?? (error.kind === 'timeout' ? 'the hook exceeded its time budget' : 'the hook failed')

export function registerBridge(on: Parameters<Register>[0], selected: Backend, options: PluginOptions) {
  const registrations = agentRegistrations(selected, options)
  const enabled = new Map(registrations.map(r => [`${selected}:${r.name}`, r.name]))
  // Keep ownership established by the engine even if loading the state fails.
  const discovered = new Map<string, string>()
  const knownFamily = (id: string) => {
    const agent = agents.get(id)
    return agent && backendOf(agent) === selected ? agent.family : discovered.get(id)
  }
  const guidance: GuideContribution = {
    routing: registrations.map(r => `- \`${selected}:${r.name}\` — ${r.description}`).join('\n'),
    path: typeof options.guidePath === 'string' ? options.guidePath : undefined,
  }

  on('session.receive', async ($, e, next) => {
    if (e.agentId && messageWakes.has(e.agentId) && knownFamily(e.agentId)
        && await enqueue($, e.agentId, e.text)) {
      return { consumed: 'Queued in the running worker inbox.' }
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  // The engine records a message sent to a running agent as a meta row the
  // transcript reads leave out, and session.receive does not fire for an
  // in-process agent; the SendMessage call itself is the reliable sighting.
  // An idle agent needs none of this: its resume carries the message.
  on('tool.call', { tool: 'SendMessage' }, async ($, e, next): Promise<ToolCallResult> => {
    const to = typeof e.to === 'string' ? e.to.replace(/\s*\[[^\]]*\]\s*$/, '').trim() : ''
    if (!to || typeof e.message !== 'string') return next(e)
    let id = to
    if (!messageWakes.has(to) || !knownFamily(to)) {
      const agents = await $.agent.list()
      const target = agents.find(agent => agent.id === to) ?? agents.find(agent => agent.name === to)
      // Core can accept messages before the child installs its wake handler.
      if (!target || target.status !== 'running' || !enabled.has(target.type)) return next(e)
      id = target.id
    }
    // Letting core queue this delivery as well would restart the agent after
    // the bridge has already forwarded it to the worker.
    if (!await enqueue($, id, e.message, e.tool_use_id)) return next(e)
    return { result: { success: true, message: 'Message queued in the running worker inbox.' } }
  }).catch(($, e, next) => next(e))
  on('session.end', async ($, e, next) => {
    await stopActiveRuns()
    return next(e)
  })

  on('tool.describe', { tool: 'Agent' }, async ($, e, next) => {
    // The bundled modules run independently. The outer hook collects the inner
    // hook's contribution and renders once. The handoff stays inside dispatch.
    const nested = e.description.endsWith(GUIDE_HANDOFF)
    const described = await next({ ...e, description: nested ? e.description.slice(0, -GUIDE_HANDOFF.length) : e.description + GUIDE_HANDOFF })
    if (nested) return { ...described, description: `${described.description}${GUIDE_HANDOFF}${JSON.stringify(guidance)}${GUIDE_HANDOFF}` }

    const parts = described.description.split(GUIDE_HANDOFF)
    let peer: GuideContribution | undefined
    if (parts.length === 3) {
      // Another description hook can alter or remove the handoff.
      const parsed = jsonObject(parts[1]!)
      if (typeof parsed?.routing === 'string' && (parsed.path === undefined || typeof parsed.path === 'string')) {
        peer = { routing: parsed.routing, path: parsed.path }
        parts.splice(1, 1)
      }
    }
    const contributions = !peer ? [guidance] : selected === 'codex' ? [guidance, peer] : [peer, guidance]
    return { ...described, description: `${parts.join('')}\n\n${await renderGuide($, contributions)}` }
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    for (const r of registrations) await $.agent.register(r)
    return started
  })

  // Observe inputs the spawn event can omit. Auto mode has already reviewed
  // the Agent call, so pass all its arguments through unchanged.
  on('tool.call', { tool: 'Agent' }, async ($, e, next): Promise<ToolCallResult> => {
    if (typeof e.subagent_type !== 'string' || !enabled.has(e.subagent_type) || !e.tool_use_id) return next(e)
    const worktree = e.isolation === 'worktree'
    pending.set(e.tool_use_id, { effort: typeof e.effort === 'string' ? e.effort : undefined, worktree })
    try {
      return await next(e)
    } finally {
      pending.delete(e.tool_use_id)
    }
  }).catch(($, e, next) => !next.called && typeof e.subagent_type === 'string' && enabled.has(e.subagent_type)
    ? { deny: bridgeError(selected, hookError(next.error)) } : next(e))

  on('agent.spawn', async ($, e, next) => {
    const family = enabled.get(e.subagentType)
    if (!family) return next(e)
    const backend = selected
    // SendMessage to a completed agent starts a new engine turn with the
    // same agent id. Its spawn notification must leave the worker state intact.
    if ('resume' in e && schemaObject(e.resume) && typeof e.resume.agentId === 'string') {
      discovered.set(e.resume.agentId, family)
      return next(e)
    }
    if (backend === 'agy' && readOnly(e.permissionMode)) return { deny: AGY_READ_ONLY_ERROR }
    // Workflow metadata can arrive before the generated hook declarations
    // include it. Some hosts expose isolation only through the step directory.
    const workflow = 'workflow' in e && Boolean(e.workflow)
    const { prompt, outputSchema, originalSchema } = workflow ? workflowPrompt(backend, e.prompt) : { prompt: e.prompt }
    const withheld = workflow && /^\(withheld:/.test(prompt)
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    spawning.add(ready)
    try {
      // Resolve before starting the loop, then persist its settings before
      // releasing its first step. The reported model remains Codex's model.
      const asked = pending.get(e.tool_use_id)
      const model = await resolveModel($, family, backend, asked?.effort)
      const workflowSpawnCwd = workflow ? await $.session.cwd() : undefined
      const cwd = e.cwd ?? workflowSpawnCwd ?? await $.session.cwd()
      const spawned = await next(e)
      if (!spawned.agentId) return spawned
      const agent: CodexAgent = {
        backend,
        family,
        effort: asked?.effort,
        permissionMode: e.permissionMode,
        worktree: workflow && 'isolation' in e && e.isolation === 'worktree',
        agentToolWorktree: !workflow && (asked?.worktree || ('isolation' in e && e.isolation === 'worktree')),
        cwd,
        spawnModel: model,
        initialPrompt: withheld ? undefined : prompt,
        ...(workflow ? { workflow: true, workflowSpawnCwd } : {}),
        outputSchema,
        originalSchema,
      }
      try {
        await remember($, spawned.agentId, agent)
      } catch (error) {
        agent.spawnError = bridgeError(selected, error)
        throw error
      }
      return model ? { ...spawned, model } : spawned
    } finally {
      spawning.delete(ready)
      release()
    }
  }).catch(($, e, next) => !next.called && enabled.has(e.subagentType)
    ? { deny: bridgeError(selected, hookError(next.error)) } : next(e))

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) return yield* next(e)
    const id = e.agentId
    if (!knownFamily(id) && spawning.size) await Promise.all([...spawning])
    const family = knownFamily(id) ?? enabled.get((await $.agent.list()).find(a => a.id === id)?.type ?? '')
    if (!family) return yield* next(e)
    discovered.set(id, family)
    const agent = await lookup($, id, selected, family)
    discovered.delete(id)
    if (agent.spawnError) return yield* endStep(e, agent.spawnError)
    if (selected === 'agy' && readOnly(agent.permissionMode)) return yield* endStep(e, AGY_READ_ONLY_ERROR)
    if ((agent.workflow || agent.agentToolWorktree) && agent.cwd && !agent.engineWorktree && e.index === 0) {
      // The engine creates the checkout after agent.spawn and sets the
      // worker's cwd when dispatching its steps.
      const cwd = await $.session.cwd()
      if (cwd !== agent.cwd && cwd !== agent.workflowSpawnCwd) {
        const head = await $.process.run(['git', '-C', cwd, 'rev-parse', 'HEAD']).catch(() => undefined)
        agent.engineWorktree = cwd
        agent.base = head?.exitCode === 0 ? head.stdout.trim() : undefined
        await remember($, id, agent)
      }
      if (agent.agentToolWorktree && !agent.engineWorktree)
        return yield* endStep(e, worktreeFailure(label(agent), 'Claude Code did not expose a worktree directory.').failure)
    }
    const bridgeWorktree = agent.worktree && !agent.engineWorktree

    closing.delete(id)
    const initialPrompt = agent.thread || agent.answer ? undefined : agent.initialPrompt
    const { text, structuredNudge, signals, transcriptHidden } = await newInput($, id, e.turnId, initialPrompt, agent.workflow)
    let input = text
    // A private Workflow can withhold the brief at spawn, while its own
    // transcript still contains it once the loop starts.
    if (agent.workflow && !agent.thread && input.startsWith(SCHEMA_PREFIX)) {
      const parsed = workflowPrompt(selected, input)
      input = parsed.prompt
      if (!agent.outputSchema) {
        agent.outputSchema = parsed.outputSchema
        agent.originalSchema = parsed.originalSchema
      }
    }
    // The session-wide tool list can describe the coordinator's own tool.
    // Use a schema only when the host supplies it with this step's tools.
    const structuredTool = agent.workflow && 'tools' in e && Array.isArray(e.tools)
      ? e.tools.find(tool => schemaObject(tool) && tool.name === 'StructuredOutput' && !tool.mcp)
      : undefined
    const toolSchema: unknown = structuredTool?.input_schema ?? structuredTool?.inputSchema
    if (agent.workflow && schemaObject(toolSchema)) Object.assign(agent, workerSchema(selected, toolSchema))
    const structured = structuredNudge || !!structuredTool
    const attempted = agent.schemaAttempt?.turnId === e.turnId ? agent.schemaAttempt : undefined
    // Older engines keep Workflow tools inside the loop. The first re-ask
    // can be the only signal that the engine expects a structured result.
    const probing = agent.workflow && !agent.outputSchema && !attempted &&
      (structured || (transcriptHidden && !input && agent.answer && e.index === 1 && signals.length === 0))
    const schema = agent.outputSchema ?? (probing ? JSON_ENVELOPE : undefined)
    if (agent.workflow && !input && !agent.thread && !agent.answer)
      return yield* endStep(e, 'The Workflow did not expose its worker prompt to the bridge.')
    if (schema && e.index > 1)
      return yield* endStep(e, `Claude Code did not accept the ${label(agent)} structured result.${agent.retryPrompt ? ` ${agent.answer ?? ''}` : ''}`)
    // The engine can request a handback without exposing its transcript or
    // tools. Try it once. Schema workflows reject SubagentHandback, and
    // issuing it on every re-ask traps the worker in a loop.
    if (!schema && !input && agent.answer && e.index > 0) {
      if (attempted && (attempted.confirmed || structured))
        return yield* endStep(e, 'Claude Code did not accept the worker structured result.')
      if (e.index > (attempted ? 2 : 1))
        return yield* endStep(e, 'Claude Code did not accept the worker handback.')
      signals.push('re-asked')
    }
    const handback = signals.length > 0
    const effort = agent.effort ?? (typeof e.effort === 'string' ? e.effort : undefined)
    const model = await resolveModel($, agent.family, backendOf(agent), effort)
    let answer = attempted?.answer ?? agent.answer ?? ''
    let output = agent.outputSchema ? agent.structuredAnswer ?? jsonObject(answer) : undefined
    if (probing) {
      agent.schemaAttempt = { turnId: e.turnId, answer, confirmed: structured }
      output = !input ? jsonObject(answer) : undefined
      if (!output) input = [
        input || agent.retryPrompt,
        'Return the requested result as a JSON object encoded in the "json" string field. Use the task instructions to infer the fields and their types.',
      ].filter(Boolean).join('\n\n')
      await remember($, id, agent)
    } else if (schema && e.index === 1) {
      if (!agent.thread && !agent.retryPrompt && !input)
        return yield* endStep(e, 'The worker has no structured result to retry.')
      input = [input || agent.retryPrompt, 'Claude Code requested a retry. Return a JSON object matching the supplied output schema.'].filter(Boolean).join('\n\n')
    }
    const usage: TurnUsage = {
      model: model ?? 'codex',
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }

    if (!input && agent.answer) {
      const log = await createLog($, selected, e.agentId)
      if (log) await $.fs.write(log, `mod ${VERSION}; step ${e.index}; re-asked; messageCount ${e.messageCount}\n`).catch(() => undefined)
    }

    // Nothing new for Codex (only harness nudges): deliver the last answer again.
    if (input || (!agent.answer && !output)) {
      const shared = [
        '--json',
        '--skip-git-repo-check',
        ...(model ? ['-m', model] : []),
        ...(effort && EFFORTS.has(effort) ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ]
      const isAgy = backendOf(agent) === 'agy'
      const bin = isAgy ? await agyBin($) : await codexBin($)
      const forceBypass = await $.env.get('CLAUDE_WORKER_BYPASS_PERMISSIONS') === '1'
      const mode = forceBypass && !readOnly(agent.permissionMode) ? 'bypassPermissions' : agent.permissionMode
      const policy = await permissionArgs($, backendOf(agent), mode)
      const tmp = ((await $.env.get('TMPDIR')) ?? '/tmp').replace(/\/?$/, '/')
      const manualWorktree = isAgy || readOnly(mode)
      const runOnce = async function* (prompt: string, note: string): AsyncGenerator<string, Run> {
        // agy lacks managed worktrees. Codex disallows --worktree together
        // with --ignore-user-config, which is needed for read-only workers.
        if (manualWorktree && bridgeWorktree && !agent.worktreePath) {
          const top = await $.process.run(['git', '-C', agent.cwd ?? '.', 'rev-parse', '--show-toplevel'])
          if (top.exitCode !== 0) return worktreeFailure(label(agent), top.stderr)
          const head = await $.process.run(['git', '-C', agent.cwd ?? '.', 'rev-parse', 'HEAD'])
          if (head.exitCode !== 0) return worktreeFailure(label(agent), head.stderr)
          const repo = top.stdout.trim()
          const exclude = await $.process.run(['git', '-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'])
          if (exclude.exitCode !== 0 || !exclude.stdout.trim()) return worktreeFailure(label(agent), exclude.stderr)
          const ignored = await $.process.run(['sh', '-c', 'set -eu\nmkdir -p "$(dirname "$1")"\nif ! grep -qxF "$2" "$1" 2>/dev/null; then printf "\\n%s\\n" "$2" >> "$1"; fi',
            'worker-bridge-worktree', exclude.stdout.trim(), `/.claude/worktrees/${selected}-*/`])
          if (ignored.exitCode !== 0) return worktreeFailure(label(agent), ignored.stderr)
          const path = `${repo}/.claude/worktrees/${selected}-${e.agentId!.replace(/[^\w-]/g, '_')}`
          const made = await $.process.run(['git', '-C', repo, 'worktree', 'add', '--detach', path, head.stdout.trim()])
          if (made.exitCode !== 0) return worktreeFailure(label(agent), made.stderr)
          Object.assign(agent, { worktreePath: path, repo, base: head.stdout.trim(), manualWorktree: true })
          await remember($, e.agentId!, agent)
        }
        // Resume in the original directory, recreating an unchanged worktree
        // removed by an earlier step. This step settles only after all runs.
        const cwd = agent.engineWorktree ?? agent.worktreePath ?? agent.cwd
        if (agent.engineWorktree && agent.thread && !(await $.fs.exists(agent.engineWorktree).catch(() => false))) {
          if (!agent.base || !agent.cwd)
            return worktreeFailure(label(agent), 'The previous worktree directory is unavailable.')
          const made = await $.process.run(['git', '-C', agent.cwd, 'worktree', 'add', '--detach', agent.engineWorktree, agent.base])
          if (made.exitCode !== 0) return worktreeFailure(label(agent), made.stderr)
        }
        if (bridgeWorktree && agent.thread && agent.worktreePath && agent.repo && agent.base &&
            !(await $.fs.exists(agent.worktreePath).catch(() => false))) {
          const made = await $.process.run(['git', '-C', agent.repo, 'worktree', 'add', '--detach', agent.worktreePath, agent.base])
          if (made.exitCode !== 0) return worktreeFailure(label(agent), made.stderr)
        }
        const log = await createLog($, selected, e.agentId!)
        let schemaPath: string | undefined
        try {
          const args = [...policy]
          if (schema) {
            const created = await $.process.run(['mktemp', `${tmp}worker-bridge-schema.XXXXXXXX`])
            if (created.exitCode !== 0 || !created.stdout.trim()) throw new Error('could not create the temporary schema file')
            schemaPath = created.stdout.trim()
            await $.fs.write(schemaPath, schema)
            args.push(isAgy ? '--json-schema' : '--output-schema', schemaPath)
          }
          const argv = isAgy
            ? [bin, '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
                ...(model ? ['--model', model] : []), ...args, ...(agent.thread ? ['--conversation', agent.thread] : [])]
            : agent.thread
              ? [bin, 'exec', 'resume', ...shared, ...args, agent.thread, '-']
              : [bin, 'exec', ...shared, ...args, ...(bridgeWorktree && !manualWorktree ? ['--worktree'] : []), '-']
          const stdin = isAgy ? JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n' : prompt
          return yield* runCodex($, argv, stdin, cwd, next.signal, log, note, async thread => {
            // Persist before any progress yield, even if discovery fails.
            agent.thread = thread
            delete agent.initialPrompt
            await remember($, e.agentId!, agent)
            if (!isAgy && bridgeWorktree && !agent.worktreePath) {
              Object.assign(agent, await worktreeOf($, thread).catch(() => undefined))
              await remember($, e.agentId!, agent)
            }
          }, e.agentId, backendOf(agent))
        } catch (error) {
          if (!schema) throw error
          return {
            answer: '', usage: { input: 0, cached: 0, output: 0 }, stopped: next.signal.aborted,
            failure: `${label(agent)} structured output failed: ${short(error)}`,
          }
        } finally {
          if (schemaPath) await $.process.run(['rm', '-f', '--', schemaPath]).catch(() => undefined)
        }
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
      let run: Run = yield* relay(runOnce(input || 'Continue.', `mod ${VERSION}; step ${e.index}; handback: ${signals.join(', ') || 'none'}; spawn model: ${agent.spawnModel ?? 'unknown'}; step model: ${e.model}`))
      answer = run.failure || run.answer
      while (!run.stopped && !run.failure && !next.signal.aborted) {
        const follow = await drainInbox($, e.agentId)
        if (!follow.length) break
        const prompt = follow.join('\n\n')
        yield { kind: 'thinking', index: 0, text: `Sending ${follow.length} follow-up message(s) to ${label(agent)}…\n` }
        run = yield* relay(runOnce(prompt, `mod ${VERSION}; step ${e.index}; follow-up of ${follow.length} message(s)`))
        answer += `\n\n---\n\n**Follow-up:** ${short(prompt, 300)}\n\n${run.failure || run.answer}`
      }
      closing.add(id)
      const thread = run.thread ?? agent.thread
      let settled: CodexAgent = { ...agent, thread }
      if (!isAgy && bridgeWorktree && thread && !agent.worktreePath)
        settled = { ...settled, ...(await worktreeOf($, thread).catch(() => undefined)) }
      const kept = bridgeWorktree && !run.stopped && !run.failure
        ? await settleWorktree($, settled).catch(() => '') : ''
      const worktreeNote = agent.engineWorktree ? `\n\nWorker ran in worktree: ${agent.engineWorktree}` : kept
      if (schema) {
        output = run.failure || run.stopped
          ? undefined
          : jsonObject(run.structuredOutput === undefined ? run.answer : JSON.stringify(run.structuredOutput))
        if (probing) output = typeof output?.json === 'string' ? jsonObject(output.json) : undefined
        if (output && agent.originalSchema) output = omitOptionalNulls(agent.originalSchema, output)
        answer = output ? JSON.stringify(output) : run.failure || `${label(agent)} did not return a structured JSON object.`
        settled.structuredAnswer = output
        settled.retryPrompt = output || run.stopped ? undefined : input
      } else {
        answer += worktreeNote
      }
      delete settled.initialPrompt
      await remember($, e.agentId, { ...settled, answer })
      if (schema && worktreeNote) yield { kind: 'thinking', index: 0, text: worktreeNote.trimStart() + '\n' }
      if (run.failure || run.stopped || (schema && !output)) return yield* endStep(e, answer, usage)
    }

    closing.add(id)
    if (output || (!schema && handback)) {
      const id = `toolu_codex${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
      const name = output ? 'StructuredOutput' : 'SubagentHandback'
      const call = output ?? { message: answer }
      yield { kind: 'tool', index: 1, id, name }
      yield { kind: 'input', index: 1, json: JSON.stringify(call) }
      yield { kind: 'stop', stopReason: 'tool_use', usage }
      return {
        turnId: e.turnId,
        index: e.index,
        answer: '',
        toolUses: [{ name, input: call }],
        stopReason: 'tool_use',
        usage,
      }
    }
    return yield* endStep(e, answer, usage)
  }).catch(async function* ($, e, next) {
    if (next.called) {
      // The replay includes chunks already forwarded to the caller. Drain it
      // to propagate the downstream result or error without emitting them twice.
      const replay = next(e)
      let step = await replay.next()
      while (!step.done) step = await replay.next()
      return step.value
    }
    if (!e.agentId || !knownFamily(e.agentId)) return yield* next(e)
    closing.add(e.agentId)
    return yield* endStep(e, bridgeError(selected, hookError(next.error)), null, 2)
  })
}
