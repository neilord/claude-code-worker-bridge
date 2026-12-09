import type { EngineInterface, PluginOptions } from 'claude-code'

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
export const VERSION = '0.7.1'

export const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

export type Backend = 'codex' | 'agy'

export const backendOf = (agent: { backend?: Backend }): Backend => agent.backend ?? 'codex'
export const label = (agent: { backend?: Backend }) => (backendOf(agent) === 'agy' ? 'Antigravity' : 'Codex')

// Share the in-flight request and cache a successful catalog per process.
let agyCatalog: Promise<string[]> | undefined
async function resolveAgyModel($: EngineInterface, family: string, effort?: string, bin?: string): Promise<string> {
  const fallback = AGY_FAMILIES[family]!.fallback
  agyCatalog ??= (bin ? Promise.resolve(bin) : workerBin($, 'agy')).then(async bin => {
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

type Catalog = { models?: { slug: string; visibility?: string }[] }

export function catalogModel(catalog: Catalog, family: string): string | undefined {
  const version = (slug: string) => (slug.split('-')[1] ?? '0').split('.').map(Number)
  const newer = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++)
      if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
    return false
  }
  let best: string | undefined
  for (const m of catalog.models ?? []) {
    if (typeof m?.slug !== 'string' || m.visibility === 'hide' || !new RegExp(`^gpt-[\\d.]+-${family}$`).test(m.slug)) continue
    if (!best || newer(version(m.slug), version(best))) best = m.slug
  }
  return best
}

export async function resolveModel($: EngineInterface, family: string, backend: Backend = 'codex', effort?: string, bin?: string): Promise<string | undefined> {
  if (backend === 'agy') return resolveAgyModel($, family, effort, bin)
  const f = FAMILIES[family]
  if (!f) return undefined
  // The cache is only refreshed once Codex runs (and Codex Desktop writes it
  // too), so the first run after a release would read a stale list: ask the
  // CLI, which refreshes it first, and fall back to the cache as it stands.
  const catalogs: (() => Promise<Catalog>)[] = [
    async () => {
      const executable = bin ?? await workerBin($, 'codex')
      const r = await $.process.run([executable, 'debug', 'models'])
      if (r.exitCode !== 0) throw new Error(r.stderr)
      return JSON.parse(r.stdout)
    },
    async () => JSON.parse(await $.fs.read(`${await $.env.get('HOME')}/.codex/models_cache.json`)),
  ]
  for (const catalog of catalogs) {
    try {
      const best = catalogModel(await catalog(), family)
      if (best) return best
    } catch {}
  }
  return f.fallback
}

// Where the bridge looks for worker CLIs before PATH, in order.
export const binDirs = (home: string | undefined) =>
  [home && `${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', home && `${home}/.npm-global/bin`]
    .filter((dir): dir is string => Boolean(dir?.startsWith('/')))

export const PATH_COPIES = [
  'rest=${PATH-}',
  'while :; do',
  '  dir=${rest%%:*}',
  '  case "$dir" in',
  '    /*) path="${dir%/}/$1"; if [ -f "$path" ] && [ -x "$path" ]; then printf "%s\\000" "$path"; fi;;',
  '  esac',
  '  case "$rest" in *:*) rest=${rest#*:};; *) break;; esac',
  'done',
].join('\n')

export function absolutePathCopies(stdout: string) {
  return stdout.split('\0').filter(path => path.startsWith('/'))
}

export async function workerBin($: EngineInterface, backend: Backend): Promise<string> {
  const home = await $.env.get('HOME')
  for (const dir of binDirs(home)) {
    const path = `${dir}/${backend}`
    if (await $.fs.exists(path).catch(() => false)) return path
  }
  const lookup = await $.process.run(['/bin/sh', '-c', PATH_COPIES, 'worker-bridge-path', backend], { timeoutMs: 2000 }).catch(() => undefined)
  const path = lookup?.exitCode === 0 && !lookup.isStdoutTruncated ? absolutePathCopies(lookup.stdout)[0] : undefined
  if (!path) throw new Error(`${backend} was not found. Install the CLI and restart Claude Code with its absolute directory on PATH.`)
  return path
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
