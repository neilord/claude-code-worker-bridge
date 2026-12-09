import type { EngineInterface, ProcessRunInit } from 'claude-code'
import { agentRegistrations, agyBin, codexBin, resolveModel, VERSION, type Backend, binDirs } from './families'

const TIMEOUT_MS = 3000
const LEGACY_MARKETPLACE = 'codex-subagents'

export type HealthReport = {
  backend: Backend
  binary?: string
  copies: { path: string; version?: string }[]
  problems: string[]
  logDirectory?: string
  timeoutMs: number
}

export type HealthOptions = { timeoutMs?: number }

async function probe<T>($: EngineInterface, timeoutMs: number, run: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<EngineInterface['clock']['after']> | undefined
  try {
    let expire!: () => void
    const deadline = new Promise<undefined>(resolve => { expire = () => resolve(undefined) })
    timer = $.clock.after(timeoutMs, expire)
    return await Promise.race([deadline, run()])
  } catch {
    return undefined
  } finally {
    try { timer?.cancel() } catch {}
  }
}

function runner($: EngineInterface, timeoutMs: number) {
  return (argv: readonly string[], init?: ProcessRunInit) =>
    probe($, timeoutMs, () => $.process.run(argv, { ...init, timeoutMs: Math.min(init?.timeoutMs ?? timeoutMs, timeoutMs) }))
}

type Run = ReturnType<typeof runner>

const PATH_COPIES = [
  'rest=${PATH-}',
  'while :; do',
  '  dir=${rest%%:*}',
  '  case "$dir" in /*) ;; *) dir="$PWD/${dir:-.}";; esac',
  '  path="${dir%/}/$1"',
  '  if [ -f "$path" ] && [ -x "$path" ]; then printf "%s\\000" "$path"; fi',
  '  case "$rest" in *:*) rest=${rest#*:};; *) break;; esac',
  'done',
].join('\n')

function installedVersion(stdout: string, stderr: string) {
  return `${stdout}\n${stderr}`.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?/)?.[0]
}

async function checkCli($: EngineInterface, report: HealthReport, home: string | undefined, run: Run) {
  const { backend, timeoutMs, problems } = report
  const candidates = binDirs(home).map(dir => `${dir}/${backend}`)
  const [selected, pathResult, ...present] = await Promise.all([
    probe($, timeoutMs, () => backend === 'codex' ? codexBin($) : agyBin($)),
    run(['sh', '-c', PATH_COPIES, 'worker-bridge-path', backend]),
    ...candidates.map(path => probe($, timeoutMs, () => $.fs.exists(path))),
  ] as const)
  if (pathResult?.exitCode !== 0 || present.includes(undefined))
    problems.push(`Could not inspect all ${backend} locations. Check the Claude session's PATH and filesystem access.`)
  if (!selected) {
    problems.push(`Could not resolve the bridge's ${backend} binary. Check that Claude can access its install directory.`)
    return
  }

  const onPath = pathResult?.exitCode === 0 ? pathResult.stdout.split('\0').filter(Boolean) : []
  const primary = selected === backend ? onPath[0] ?? selected : selected
  const paths = [...new Set([primary, ...candidates.filter((_, i) => present[i]), ...onPath])]
  report.copies = await Promise.all(paths.map(async path => {
    const version = await run([path, '--version'])
    return { path, version: version?.exitCode === 0 ? installedVersion(version.stdout, version.stderr) : undefined }
  }))
  const version = report.copies[0]?.version
  const display = (path: string) => home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
  if (primary === backend && !version) {
    report.copies = report.copies.filter(copy => copy.path !== backend)
    problems.push(`${backend} was not found. Install the CLI and restart Claude Code with it on PATH.`)
    return
  }
  report.binary = primary
  for (const copy of report.copies) {
    if (!copy.version) problems.push(`Could not read the version of ${display(copy.path)}. Run it with --version or reinstall it.`)
  }
  const firstVersion = report.copies.find(copy => copy.path === onPath[0])?.version
  if (version && firstVersion && firstVersion !== version) {
    problems.push(`${backend} on PATH is ${firstVersion} but the bridge uses ${display(primary)} ${version}. Update PATH or align the installs.`)
  }

  if (backend === 'agy') {
    // resolveModel populates a shared catalog cache for real worker runs.
    const catalog = await run([primary, 'models'])
    if (catalog?.exitCode !== 0 || !catalog.stdout.split('\n').some(line => /^[\w]+(?:-[\w]+)+(?:\s|$)/.test(line.trim()))) {
      problems.push('agy models did not return a model catalog. Sign in to Antigravity and retry agy models.')
    }
    return
  }

  const [login, catalog, server] = await Promise.all([
    run([primary, 'login', 'status']),
    run([primary, 'debug', 'models']),
    run([primary, 'app-server', '--help']),
  ])
  if (login?.exitCode !== 0 || !/^\s*logged in\b/im.test(`${login.stdout}\n${login.stderr}`))
    problems.push('Codex login could not be verified. Run codex login, then codex login status.')
  if (server?.exitCode !== 0)
    problems.push('Codex app-server help failed. Update the Codex CLI and retry codex app-server --help.')

  const models = await probe($, timeoutMs, async () => {
    if (catalog?.exitCode !== 0) return undefined
    const parsed: { models?: ({ slug?: string; visibility?: string } | null)[] } | null = JSON.parse(catalog.stdout)
    if (!Array.isArray(parsed?.models)) return undefined
    const visible = new Set(parsed.models.flatMap(model =>
      typeof model?.slug === 'string' && model.visibility !== 'hide' ? [model.slug] : []))
    const catalogEngine = {
      env: { get: async () => home },
      fs: { exists: async () => false, read: async () => { throw new Error('Health uses the live catalog only') } },
      process: { run: async () => catalog },
    } as unknown as EngineInterface
    const missing: string[] = []
    for (const { name } of agentRegistrations('codex')) {
      const model = await resolveModel(catalogEngine, name, 'codex')
      if (!model || !visible.has(model)) missing.push(name)
    }
    return missing
  })
  if (!models) problems.push('Codex did not return its model catalog. Retry codex debug models after updating or signing in.')
  else for (const name of models) problems.push(`The Codex catalog has no visible model for codex:${name}. Update Codex and check model access.`)
}

async function checkRegistry($: EngineInterface, config: string, timeoutMs: number) {
  const read = (file: string) => probe($, timeoutMs, async () => {
    const path = `${config}/plugins/${file}`
    if (!await $.fs.exists(path)) return {}
    const data = JSON.parse(await $.fs.read(path))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
    throw new Error('Invalid plugin registry')
  })
  const [installed, known] = await Promise.all([read('installed_plugins.json'), read('known_marketplaces.json')])
  const problems: string[] = []
  const oldPlugin = Object.entries(installed?.plugins ?? {}).some(([id, installs]) =>
    id.endsWith(`@${LEGACY_MARKETPLACE}`) && Array.isArray(installs) && installs.length > 0)
  const oldMarketplace = Object.prototype.hasOwnProperty.call(known ?? {}, LEGACY_MARKETPLACE)
  if (oldPlugin || oldMarketplace)
    problems.push('Old codex-subagents plugins or marketplace remain. Follow the README migration steps for 0.6.0.')
  if (!installed || !known)
    problems.push('Could not read the Claude plugin registries. Check installed_plugins.json and known_marketplaces.json in the Claude config directory.')
  return problems
}

const DIRECTORY_MODE = '/usr/bin/stat -c %a "$1" 2>/dev/null || /usr/bin/stat -f %Lp "$1"'

async function checkLogDirectory($: EngineInterface, directory: string, timeoutMs: number, run: Run) {
  const entry = await probe($, timeoutMs, async () => await $.fs.exists(directory) ? $.fs.stat(directory) : null)
  if (entry === null) return undefined
  if (!entry) return `Could not inspect ${directory}. Check access to the bridge log directory.`
  if (entry.isLink || entry.kind !== 'dir') return `Replace ${directory} with a private directory with mode 0700.`
  const mode = await run(['sh', '-c', DIRECTORY_MODE, 'worker-bridge-mode', directory])
  if (mode?.exitCode !== 0) return `Could not check permissions on ${directory}. Verify it has mode 0700.`
  if (mode.stdout.trim() !== '700') return `Set mode 0700 on the bridge log directory ${directory}.`
}

export async function checkHealth($: EngineInterface, backend: Backend, options: HealthOptions = {}): Promise<HealthReport> {
  const requested = options.timeoutMs ?? TIMEOUT_MS
  const timeoutMs = Number.isFinite(requested) ? Math.max(1, Math.min(TIMEOUT_MS, Math.floor(requested))) : TIMEOUT_MS
  const report: HealthReport = { backend, timeoutMs, copies: [], problems: [] }
  const run = runner($, timeoutMs)
  const [home, configured] = await Promise.all([
    probe($, timeoutMs, async () => await $.env.get('HOME') ?? ''),
    probe($, timeoutMs, async () => await $.env.get('CLAUDE_CONFIG_DIR') ?? ''),
  ])
  const config = configured || (home ? `${home}/.claude` : undefined)
  report.logDirectory = config && `${config}/worker-bridge-logs`
  if (home === undefined || configured === undefined || !config)
    report.problems.push('Could not determine the complete Claude environment. Check HOME and CLAUDE_CONFIG_DIR.')

  const shadow = home && `${home}/.claude/remote/plugins/${backend}`
  const [, registry, remote, log] = await Promise.all([
    checkCli($, report, home, run).catch(() => report.problems.push(`Could not complete ${backend} health checks. Verify the CLI can run from Claude Code.`)),
    config ? checkRegistry($, config, timeoutMs) : [],
    shadow ? probe($, timeoutMs, async () => await $.fs.exists(shadow) && (await $.fs.stat(shadow)).kind === 'dir') : false,
    report.logDirectory ? checkLogDirectory($, report.logDirectory, timeoutMs, run) : undefined,
  ])
  report.problems.push(...registry)
  if (remote) report.problems.push(`A Claude account plugin at ~/.claude/remote/plugins/${backend} shadows the marketplace plugin. Remove the account copy.`)
  if (remote === undefined) report.problems.push(`Could not inspect ~/.claude/remote/plugins/${backend}. Check for a duplicate Claude account plugin.`)
  if (log) report.problems.push(log)
  return report
}

const WRITE_LOG = [
  'set -eu', 'umask 077',
  'test ! -L "$1"', '/bin/mkdir -p "$1"',
  'path=$(/usr/bin/mktemp "$1/$2.XXXXXXXX")',
  'printf "%s\\n" "$3" > "$path"',
  '/bin/mv "$path" "$path.log"',
  'printf "%s\\n" "$path.log"',
].join('\n')

const reported = new WeakSet<HealthReport>()

export async function reportHealth($: EngineInterface, report: HealthReport): Promise<void> {
  if (!report.problems.length || reported.has(report)) return
  reported.add(report)
  const { backend, logDirectory, timeoutMs, problems } = report
  const lines = problems.map(problem => problem.replace(/[\r\n]+/g, ' '))
  let location = 'Could not write a bridge health log.'
  if (logDirectory) {
    const prefix = `${backend}-bridge-health`
    const result = await runner($, timeoutMs)(['sh', '-c', WRITE_LOG, 'worker-bridge-health', logDirectory, prefix,
      [`Worker bridge ${VERSION} health check`, ...lines].join('\n')])
    const path = result?.stdout.trim()
    if (result?.exitCode === 0 && path?.startsWith(`${logDirectory}/${prefix}.`) && path.endsWith('.log'))
      location = `Bridge log at ${path}`
  }
  try { $.ui.toast([...lines.slice(0, 3), location].join('\n')) } catch {}
}
