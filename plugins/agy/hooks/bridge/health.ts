import type { EngineInterface, ProcessRunInit, ProcessRunResult } from 'claude-code'
import { agentRegistrations, catalogModel, cliDescription, CLI_SUPPORT, compareCliVersion, firstCliOnPath,
  readCliVersion, requireSupportedCli, resolveCli, VERSION, type Backend } from './families'

const TIMEOUT_MS = 3000
// Model catalogs fetch from the network (agy models took 3.7 s live); health runs off the hook path.
const CATALOG_FACTOR = 4
const LEGACY_MARKETPLACE = 'codex-subagents'

export type HealthReport = {
  backend: Backend
  binary?: string
  problems: string[]
  notes: string[]
  logDirectory?: string
  timeoutMs: number
}

export type HealthOptions = { timeoutMs?: number; cliPath?: unknown }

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

const AUTH_PROBLEM = /\b(?:not (?:logged|signed) in|unauthori[sz]ed|401|(?:invalid|missing|expired|no) credentials|(?:please|must|need to) (?:log|sign)[ -]?in|(?:log|sign)[ -]?in (?:required|first|to)|(?:credentials|authentication) (?:are |is )?(?:required|missing|invalid|expired|failed))\b|^\s*(?:log|sign)[ -]?in[.!]?\s*$/im
const OUTPUT_TAIL = 300

function redactOutput(output: string): string {
  return output
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b((?:[\w-]+[_-])?(?:api[ _-]?key|client[ _-]?secret|token|key|password|secret|authorization|credentials)["']?\s*[:=]\s*)(?:(?:Bearer|Basic)[ \t]+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]"'&<>]+)/gi, '$1[redacted]')
    .replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(?:sk-[\w-]+|AIza[\w-]+|ya29\.[\w.-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|xox[baprs]-[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?|[A-Za-z0-9_+/=-]{32,})/g, '[redacted]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
}

type CheckFailure = { problem: string; diagnostic: string }

async function checkCommand<T>(
  $: EngineInterface, backend: Backend, argv: string[], timeoutMs: number,
  read: (result: ProcessRunResult) => T | undefined, invalidOutput: string,
): Promise<{ value: T } | CheckFailure> {
  const command = [backend, ...argv.slice(1)].join(' ')
  const attempt = async () => {
    const started = Date.now()
    const result = await probe($, timeoutMs, async () => {
      try {
        return await $.process.run(argv, { timeoutMs })
      } catch (error) {
        return /\b(?:timed?\s*out|timeout|deadline exceeded)\b/i.test(String(error)) ? 'timed out' : 'could not run'
      }
    }) ?? 'timed out'
    const elapsed = Date.now() - started
    const value = typeof result !== 'string' && result.exitCode === 0 ? read(result) : undefined
    return { result, elapsed, value }
  }
  const first = await attempt()
  if (first.value !== undefined) return { value: first.value }
  const { result, elapsed, value } = await attempt()
  if (value !== undefined) return { value }

  const output = typeof result === 'string' ? undefined : result
  // Redact before slicing so a secret crossing the start of the tail is still masked.
  const stderr = redactOutput(output?.stderr ?? '')
  const stdout = redactOutput(output?.stdout ?? '')
  const status = typeof result === 'string' ? result : `exit ${result.exitCode}`
  const reason = typeof result === 'string' ? status
    : result.exitCode === 0 ? `${invalidOutput} (${status})` : `failed (${status})`
  const action = AUTH_PROBLEM.test(`${stderr}\n${stdout}`)
    ? backend === 'agy' ? 'Sign in to Antigravity.' : 'Sign in with codex login.'
    : 'See the health log.'
  return {
    problem: `${command} ${reason}. ${action}`,
    diagnostic: `${command} attempt 2: ${status} after ${elapsed} ms. stderr: ${JSON.stringify(stderr.trimEnd().slice(-OUTPUT_TAIL))}; stdout: ${JSON.stringify(stdout.trimEnd().slice(-OUTPUT_TAIL))}`,
  }
}

function readCodexCatalog({ stdout }: ProcessRunResult) {
  try {
    const parsed: Parameters<typeof catalogModel>[0] | null = JSON.parse(stdout)
    if (Array.isArray(parsed?.models))
      return agentRegistrations('codex').map(({ name }) => name).filter(name => !catalogModel(parsed, name))
  } catch {
    return undefined
  }
}

const checkingWarnings = new Set<string>()

async function reportVersionWarning($: EngineInterface, report: HealthReport, version: string, warning: string) {
  const { backend, timeoutMs, problems, notes } = report
  const key = `cli-version-warning:${backend}:${version}`
  if (checkingWarnings.has(key)) {
    notes.push(warning)
    return
  }
  checkingWarnings.add(key)
  try {
    if (await probe($, timeoutMs, () => $.store.get(key)) === true) {
      notes.push(warning)
    } else {
      problems.push(warning)
      await probe($, timeoutMs, () => $.store.set(key, true))
    }
  } finally {
    checkingWarnings.delete(key)
  }
}

async function checkCli($: EngineInterface, report: HealthReport, cliPath: unknown, run: Run) {
  const { backend, timeoutMs, problems, notes } = report
  const { minimum, tested } = CLI_SUPPORT[backend]
  let cli: Awaited<ReturnType<typeof resolveCli>>
  try {
    cli = await resolveCli($, backend, cliPath, timeoutMs)
    report.binary = cli.path
    notes.push(`${backend}: using ${cliDescription(cli)} (${cli.source}); supported >=${minimum}, tested <=${tested}`)
    requireSupportedCli(backend, cli)
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error))
    return
  }
  const { path: primary, version } = cli
  if (version && compareCliVersion(version, tested) > 0) {
    const warning = `${backend} at ${primary} reports ${version}, newer than tested ${tested}. The bridge will still use it.`
    await reportVersionWarning($, report, version, warning)
  }
  const onPath = await probe($, timeoutMs, () => firstCliOnPath($, backend, timeoutMs))
  if (onPath && onPath !== primary && cli.source === 'cliPath') {
    notes.push(`${backend}: a different executable is first on PATH at ${onPath.replace(/[\r\n]+/g, ' ')}.`)
  } else if (onPath && onPath !== primary) {
    const pathVersion = await probe($, timeoutMs, () => readCliVersion($, onPath, timeoutMs))
    if (!version || !pathVersion || pathVersion !== version)
      notes.push(`${backend}: first on PATH is ${cliDescription({ path: onPath, version: pathVersion, source: 'search' })}.`)
  }

  const catalogTimeout = timeoutMs * CATALOG_FACTOR
  if (backend === 'agy') {
    const catalog = await checkCommand($, backend, [primary, 'models'], catalogTimeout, ({ stdout }) =>
      stdout.split('\n').some(line => /^[\w]+(?:-[\w]+)+(?:\s|$)/.test(line.trim())) ? true : undefined,
    'returned no valid model catalog')
    if ('problem' in catalog) {
      problems.push(catalog.problem)
      notes.push(catalog.diagnostic)
    }
    return
  }

  const [login, catalog, server] = await Promise.all([
    checkCommand($, backend, [primary, 'login', 'status'], timeoutMs, ({ stdout, stderr }) =>
      /^\s*logged in\b/im.test(`${stdout}\n${stderr}`) ? true : undefined, 'did not confirm sign-in'),
    checkCommand($, backend, [primary, 'debug', 'models'], catalogTimeout, readCodexCatalog, 'returned no valid model catalog'),
    run([primary, 'app-server', '--help']),
  ])
  for (const check of [login, catalog]) {
    if ('problem' in check) {
      problems.push(check.problem)
      notes.push(check.diagnostic)
    }
  }
  if (server?.exitCode !== 0)
    problems.push('Codex app-server help failed. Update the Codex CLI and retry codex app-server --help.')
  if ('value' in catalog)
    for (const name of catalog.value) problems.push(`The Codex catalog has no visible model for codex:${name}. Update Codex and check model access.`)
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
  const mode = await run(['/bin/sh', '-c', DIRECTORY_MODE, 'worker-bridge-mode', directory])
  if (mode?.exitCode !== 0) return `Could not check permissions on ${directory}. Verify it has mode 0700.`
  if (mode.stdout.trim() !== '700') return `Set mode 0700 on the bridge log directory ${directory}.`
}

export async function checkHealth($: EngineInterface, backend: Backend, options: HealthOptions = {}): Promise<HealthReport> {
  const requested = options.timeoutMs ?? TIMEOUT_MS
  const timeoutMs = Number.isFinite(requested) ? Math.max(1, Math.min(TIMEOUT_MS, Math.floor(requested))) : TIMEOUT_MS
  const report: HealthReport = { backend, timeoutMs, problems: [], notes: [] }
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
    checkCli($, report, options.cliPath, run).catch(() => report.problems.push(`Could not complete ${backend} health checks. Verify the CLI can run from Claude Code.`)),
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
  '/usr/bin/find "$1" -maxdepth 1 -type f -name "$2.*.log" -mtime +6 -delete',
  'path=$(/usr/bin/mktemp "$1/$2.XXXXXXXX")',
  'printf "%s\\n" "$3" > "$path"',
  '/bin/mv "$path" "$path.log"',
  'printf "%s\\n" "$path.log"',
].join('\n')

const reported = new WeakSet<HealthReport>()

export async function reportHealth($: EngineInterface, report: HealthReport): Promise<void> {
  if (reported.has(report)) return
  reported.add(report)
  const { backend, logDirectory, timeoutMs, problems, notes } = report
  const lines = problems.map(problem => problem.replace(/[\r\n]+/g, ' '))
  let location = 'Could not write a bridge health log.'
  if (logDirectory) {
    const prefix = `${backend}-bridge-health`
    const result = await runner($, timeoutMs)(['/bin/sh', '-c', WRITE_LOG, 'worker-bridge-health', logDirectory, prefix,
      [`Worker bridge ${VERSION} health check`, ...notes, ...lines].join('\n')])
    const path = result?.stdout.trim()
    if (result?.exitCode === 0 && path?.startsWith(`${logDirectory}/${prefix}.`) && path.endsWith('.log'))
      location = `Bridge log at ${path}`
  }
  if (lines.length) {
    try { $.ui.toast([lines[0], location].join('\n')) } catch {}
  }
}
