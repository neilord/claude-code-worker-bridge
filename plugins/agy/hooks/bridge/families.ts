import type { EngineInterface, PluginOptions } from 'claude-code'

// Like `sonnet` or `opus`, a family names no version: it resolves to the
// newest listed model of that family in the Codex model catalog, on every run,
// so a resumed thread moves to a newer model too.
type Family = { fallback: string; description: string; optIn?: true; claude?: true }

const FAMILIES: Record<string, Family> = {
  sol: {
    fallback: 'gpt-6.1-sol',
    description: 'Default for implementation, debugging, tests, refactors, scripts, research, and code review. Codex budget, low–max effort (low for chores, high/xhigh for hard problems; max runs ultra, which delegates to Codex subagents).',
  },
  luna: {
    fallback: 'gpt-6-luna',
    description: 'Low-cost mechanical edits and lookups. Codex budget, low–max effort.',
    optIn: true,
  },
  astra: {
    fallback: 'gpt-6.3-astra',
    description: 'Strongest Codex model for large-scope or high-stakes work: architecture, frontend and UI, cross-cutting changes, hard debugging, plans and second opinions. Effort max runs ultra, where Astra delegates to its own Codex subagents. Codex budget, low–max effort.',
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
export const VERSION = '0.9.0'

export const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
// What the bridge may send to Codex. `ultra` is reached only through `max`;
// `persistent` (a 24-hour, self-extending turn) is never sent. See ADR 0009.
export const WIRE_EFFORTS = new Set([...EFFORTS, 'ultra'])

// Catalog models that list the `ultra` effort, learned while resolving models.
const ultraModels = new Set<string>()

// The Agent tool's top effort is `max`. On a Codex model that lists `ultra`
// (maximum reasoning plus automatic delegation to Codex subagents), `max`
// means `ultra`; elsewhere it stays `max`.
export function codexEffort(model: string | undefined, effort: string | undefined): string | undefined {
  return effort === 'max' && model && ultraModels.has(model) ? 'ultra' : effort
}

export type Backend = 'codex' | 'agy'

export const CLI_SUPPORT = {
  // 0.154.0 added exec --worktree and has the required app-server schema and exec flags.
  codex: { minimum: '0.154.0', tested: '0.172.0' },
  // The exact floor for the full stream and sandbox contract is unverified. See ADR 0008.
  agy: { minimum: '1.5.20', tested: '1.5.28' },
}

export const backendOf = (agent: { backend?: Backend }): Backend => agent.backend ?? 'codex'
export const label = (agent: { backend?: Backend }) => (backendOf(agent) === 'agy' ? 'Antigravity' : 'Codex')

const CATALOG_TIMEOUT_MS = 5000

// Share the in-flight request for the selected executable, including across worker turns.
const agyCatalogs = new Map<string, Promise<string[]>>()
async function resolveAgyModel($: EngineInterface, family: string, bin: string, effort?: string): Promise<string> {
  const fallback = AGY_FAMILIES[family]!.fallback
  let agyCatalog = agyCatalogs.get(bin)
  if (!agyCatalog) {
    agyCatalog = $.process.run([bin, 'models'], { timeoutMs: CATALOG_TIMEOUT_MS }).then(result => result.exitCode === 0
      ? result.stdout.split('\n').map(line => line.trim().split(/\s/)[0] ?? '').filter(Boolean) : [])
      .catch(() => []).then(models => {
        if (!models.length && agyCatalogs.get(bin) === agyCatalog) agyCatalogs.delete(bin)
        return models
      })
    agyCatalogs.set(bin, agyCatalog)
  }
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

type Catalog = { models?: { slug: string; visibility?: string; supported_reasoning_levels?: unknown }[] }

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
  const levels = catalog.models?.find(m => m.slug === best)?.supported_reasoning_levels
  if (best && Array.isArray(levels) && levels.some(l => l === 'ultra' || (l as { effort?: unknown })?.effort === 'ultra')) ultraModels.add(best)
  else if (best) ultraModels.delete(best)
  return best
}

export async function resolveModel($: EngineInterface, family: string, backend: Backend, effort?: string, selected?: Cli, cliPath?: unknown): Promise<string | undefined> {
  const cli = selected ?? await resolveCli($, backend, cliPath)
  requireSupportedCli(backend, cli)
  const f = (backend === 'agy' ? AGY_FAMILIES : FAMILIES)[family]
  if (!f) return undefined
  if (backend === 'agy') return resolveAgyModel($, family, cli.path, effort)
  // The cache is only refreshed once Codex runs (and Codex Desktop writes it
  // too), so the first run after a release would read a stale list: ask the
  // CLI, which refreshes it first, and fall back to the cache as it stands.
  const catalogs: (() => Promise<Catalog>)[] = [
    async () => {
      const r = await $.process.run([cli.path, 'debug', 'models'], { timeoutMs: CATALOG_TIMEOUT_MS })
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
const binDirs = (home: string | undefined) =>
  [home && `${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', home && `${home}/.npm-global/bin`]
    .filter((dir): dir is string => Boolean(dir?.startsWith('/')))

const FIND_CLI = [
  'backend=$1; shift',
  'for path do',
  '  if [ -f "$path" ] && [ -x "$path" ]; then printf "%s\\000" "$path"; exit; fi',
  'done',
  'rest=${PATH-}',
  'while :; do',
  '  dir=${rest%%:*}',
  '  case "$dir" in',
  '    /*) path="${dir%/}/$backend"; if [ -f "$path" ] && [ -x "$path" ]; then printf "%s\\000" "$path"; exit; fi;;',
  '  esac',
  '  case "$rest" in *:*) rest=${rest#*:};; *) break;; esac',
  'done',
].join('\n')

async function findCli($: EngineInterface, backend: Backend, timeoutMs: number, candidates: string[] = []) {
  const lookup = await $.process.run(['/bin/sh', '-c', FIND_CLI, 'worker-bridge-path', backend, ...candidates], { timeoutMs }).catch(() => undefined)
  if (lookup?.exitCode === 0 && !lookup.isStdoutTruncated) return lookup.stdout.split('\0').find(path => path.startsWith('/'))
}

export function firstCliOnPath($: EngineInterface, backend: Backend, timeoutMs: number) {
  return findCli($, backend, timeoutMs)
}

export type Cli = { path: string; version?: string; source: 'cliPath' | 'search' }

export class CliConfigurationError extends Error {}

const cliVersions = new Map<string, Promise<string | undefined>>()

export function resetCliCache() {
  cliVersions.clear()
  agyCatalogs.clear()
}

export function parseCliVersion(output: string) {
  // Ignore diagnostics that merely mention a version number.
  return output.match(/^[ \t]*(?:(?:codex(?:-cli)?|agy|antigravity(?:[- ]cli)?)[ \t]+)?v?(\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)(?=[ \t\r]*$|[ \t]+\()/im)?.[1]
}

export async function readCliVersion($: EngineInterface, path: string, timeoutMs: number) {
  const cached = cliVersions.get(path)
  if (cached) return cached
  const version = $.process.run([path, '--version'], { timeoutMs }).then(result => {
    if (result.exitCode !== 0) return undefined
    const parsed = parseCliVersion(`${result.stdout}\n${result.stderr}`)
    return parsed === '0.0.0' ? undefined : parsed
  }).catch(() => undefined).then(parsed => {
    if (parsed === undefined && cliVersions.get(path) === version) cliVersions.delete(path)
    return parsed
  })
  cliVersions.set(path, version)
  return version
}

export async function resolveCli($: EngineInterface, backend: Backend, cliPath?: unknown, timeoutMs = 3000): Promise<Cli> {
  if (cliPath !== undefined && cliPath !== '') {
    if (typeof cliPath !== 'string') throw new CliConfigurationError(`${backend} cliPath must be an absolute path to an executable file. Correct or clear the cliPath option.`)
    const valid = cliPath.startsWith('/') && !cliPath.includes('\0') &&
      await $.process.run(['/bin/sh', '-c', 'test -f "$1" && test -x "$1"', 'worker-bridge-cli-path', cliPath], { timeoutMs }).catch(() => undefined)
    if (!valid || valid.exitCode !== 0) throw new CliConfigurationError(`${backend} cliPath ${JSON.stringify(cliPath)} must be an absolute path to an executable file. Correct or clear the cliPath option.`)
    return { path: cliPath, version: await readCliVersion($, cliPath, timeoutMs), source: 'cliPath' }
  }
  const home = await $.env.get('HOME')
  const path = await findCli($, backend, timeoutMs, binDirs(home).map(dir => `${dir}/${backend}`))
  if (!path) throw new CliConfigurationError(`${backend} was not found. Install the CLI and restart Claude Code with its absolute directory on PATH.`)
  return { path, version: await readCliVersion($, path, timeoutMs), source: 'search' }
}

// Both support bounds are releases. Build metadata does not affect precedence.
export function compareCliVersion(version: string, release: string): number {
  const [core, prerelease] = version.split('+', 1)[0]!.split('-', 2)
  const actual = core!.split('.').map(Number)
  const expected = release.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = actual[i]! - expected[i]!
    if (diff) return diff
  }
  return prerelease === undefined ? 0 : -1
}

export function requireSupportedCli(backend: Backend, cli: Cli) {
  const { minimum } = CLI_SUPPORT[backend]
  if (!cli.version || compareCliVersion(cli.version, minimum) >= 0) return
  const update = backend === 'codex' ? 'npm install -g @openai/codex@latest' : 'agy update'
  throw new CliConfigurationError(`${backend} at ${cli.path} reports ${cli.version}. Minimum required is ${minimum}. Upgrade with \`${update}\`.`)
}

export function cliDescription(cli: Cli) {
  return `${cli.path.replace(/[\r\n]+/g, ' ')} ${cli.version ?? '(version unavailable)'}`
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
