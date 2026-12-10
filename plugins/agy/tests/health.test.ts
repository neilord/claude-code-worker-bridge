import type { EngineInterface, ProcessRunInit } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { checkHealth, reportHealth } from '../hooks/bridge/health'
import { CLI_SUPPORT, resetCliCache, resolveCli, VERSION } from '../hooks/bridge/families'

const HOME = '/fixture/agy-home'
const BIN = `${HOME}/.local/bin/agy`
const PIN = '/fixture/pinned/agy binary'
const { minimum, tested } = CLI_SUPPORT.agy
const PATH_FIRST = '/fixture/path-first/agy'
const PATH_LATER = '/fixture/path-later/agy'
const SHADOW = `${HOME}/.claude/remote/plugins/agy`
const LOG_DIR = `${HOME}/.claude/worker-bridge-logs`
const LOG = `${LOG_DIR}/agy-bridge-health.abcd1234.log`
const OK = { exitCode: 0, stdout: '', stderr: '' }
const MODELS = 'gemini-4-neon-high\tNeon (High)\nclaude-opus-5-5-high\tOpus (High)\n'

function fixture(options: {
  version?: string
  pathVersion?: string
  store?: Map<string, unknown>
  pathOnly?: boolean
  models?: (typeof OK)[]
  hangModels?: boolean
  shadow?: boolean
  throwOnShadow?: boolean
} = {}) {
  const writes: string[][] = []
  const toasts: string[] = []
  const runs: { argv: readonly string[]; timeoutMs?: number }[] = []
  let modelAttempts = 0
  let expire = () => {}
  resetCliCache()
  const store = options.store ?? new Map<string, unknown>()
  const $ = {
    store: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => store.set(key, value) },
    env: { get: async (name: string) => name === 'HOME' ? HOME : undefined },
    clock: { after: (_: number, fire: () => void) => { expire = fire; return { cancel() {} } } },
    fs: {
      exists: async (path: string) => {
        if (path === SHADOW && options.throwOnShadow) throw new Error('inaccessible')
        return path === SHADOW && options.shadow === true
      },
      stat: async () => ({ kind: 'dir' }),
      read: async () => { throw new Error('unexpected file read') },
    },
    process: {
      run: async (argv: readonly string[], init: ProcessRunInit) => {
        runs.push({ argv, timeoutMs: init.timeoutMs })
        if (argv[3] === 'worker-bridge-cli-path') return { ...OK, exitCode: argv[4] === PIN ? 0 : 1 }
        if (argv[3] === 'worker-bridge-path') return { ...OK, stdout: `${(options.pathOnly ? undefined : argv[5]) ?? PATH_FIRST}\0${PATH_LATER}\0` }
        if (argv[3] === 'worker-bridge-health') {
          writes.push(argv.slice(4))
          return { ...OK, stdout: LOG }
        }
        if (argv[1] === '--version') return { ...OK, stdout: argv[0] === PATH_FIRST ? options.pathVersion ?? tested : options.version ?? tested }
        if (argv[1] === 'models') {
          if (options.hangModels) {
            expire()
            return new Promise(() => {})
          }
          const attempt = modelAttempts++
          return options.models?.[attempt] ?? options.models?.at(-1) ?? { ...OK, stdout: MODELS }
        }
        throw new Error('unexpected command')
      },
    },
    ui: { toast: (text: string) => toasts.push(text) },
  } as unknown as EngineInterface
  return { $, writes, toasts, runs }
}

test('healthy Antigravity records the selected binary without a toast', async () => {
  const { $, writes, toasts, runs } = fixture()
  const report = await checkHealth($, 'agy')
  await reportHealth($, report)
  expect(report.problems).toEqual([])
  expect(report.binary).toBe(BIN)
  expect(runs.filter(({ argv }) => argv[1] === '--version').map(({ argv }) => argv[0])).toEqual([BIN, PATH_FIRST])
  expect(runs.filter(({ argv }) => argv[1] === 'models').map(({ argv }) => argv)).toEqual([[BIN, 'models']])
  expect(toasts).toEqual([])
  expect(writes[0]?.[2]).toBe(`Worker bridge ${VERSION} health check\nagy: using ${BIN} ${tested} (search); supported >=${minimum}, tested <=${tested}`)
})

test('Antigravity uses its shared PATH fallback when no candidate exists', async () => {
  const { $, runs } = fixture({ pathOnly: true })
  const report = await checkHealth($, 'agy')
  expect(report.problems).toEqual([])
  expect(report.binary).toBe(PATH_FIRST)
  expect(runs.some(({ argv }) => argv[3] === 'worker-bridge-path')).toBe(true)
})

test('Antigravity reports PATH version skew and an account plugin that shadows the marketplace', async () => {
  const { $, writes, toasts } = fixture({ pathVersion: '0.0.1', shadow: true })
  const report = await checkHealth($, 'agy')
  expect(report.problems).toEqual([
    expect.stringContaining('~/.claude/remote/plugins/agy shadows the marketplace plugin'),
  ])
  await reportHealth($, report)
  expect(toasts).toEqual([[...report.problems, `Bridge log at ${LOG}`].join('\n')])
  expect(writes[0]?.[0]).toBe(LOG_DIR)
  expect(writes[0]?.[2]).toContain(`first on PATH is ${PATH_FIRST} 0.0.1`)
  expect(writes[0]?.[2]?.split('\n').slice(1)).toEqual([...report.notes, ...report.problems])
})

test('Antigravity retries a failed catalog and distinguishes auth, other errors, and empty output', async () => {
  for (const [models, message] of [
    [{ ...OK, exitCode: 1, stderr: 'Not signed in' }, 'agy models failed (exit 1). Sign in to Antigravity.'],
    [{ ...OK, exitCode: 7, stderr: 'Fetching available models...\nNetwork unavailable', stdout: MODELS }, 'agy models failed (exit 7). See the health log.'],
    [OK, 'agy models returned no valid model catalog (exit 0). See the health log.'],
  ] as const) {
    const { $, writes, toasts, runs } = fixture({ models: [models] })
    await reportHealth($, await checkHealth($, 'agy'))
    expect(runs.filter(({ argv }) => argv[1] === 'models')).toHaveLength(2)
    expect(toasts).toEqual([`${message}\nBridge log at ${LOG}`])
    expect(writes[0]?.[2]).toMatch(new RegExp(`agy models attempt 2: exit ${models.exitCode} after \\d+ ms`))
    expect(writes[0]?.[2]).toContain(`stderr: ${JSON.stringify(models.stderr.trimEnd())}; stdout: ${JSON.stringify(models.stdout.trimEnd())}`)
  }
})

test('Antigravity accepts a catalog on retry and keeps the transient error out of the log', async () => {
  const { $, writes, toasts, runs } = fixture({ models: [
    { ...OK, exitCode: 1, stderr: 'Network unavailable' },
    { ...OK, stdout: MODELS, stderr: 'Fetching available models...' },
  ] })
  const report = await checkHealth($, 'agy')
  await reportHealth($, report)
  expect(report.problems).toEqual([])
  expect(runs.filter(({ argv }) => argv[1] === 'models')).toHaveLength(2)
  expect(toasts).toEqual([])
  expect(writes[0]?.[2]).not.toContain('Network unavailable')
})

test('Antigravity logs bounded output tails with tokens and keys removed', async () => {
  const { $, writes, toasts } = fixture({ models: [{
    ...OK, exitCode: 1,
    stderr: `Dropped stderr\n${'!'.repeat(290)}\nAuthorization: Bearer fixture-auth-value\nNetwork unavailable`,
    stdout: `Dropped stdout\n${'?'.repeat(320)}\n{"api_key":"fixture-key-value"} sk-fixture-openai-key`,
  }] })
  await reportHealth($, await checkHealth($, 'agy'))
  const log = writes[0]?.[2]
  expect(log).toContain('Authorization: [redacted]\\nNetwork unavailable')
  expect(log).toContain('\\"api_key\\":[redacted]} [redacted]')
  expect(log).not.toContain('fixture-auth-value')
  expect(log).not.toContain('fixture-key-value')
  expect(log).not.toContain('sk-fixture-openai-key')
  expect(log).not.toContain('Dropped stderr')
  expect(log).not.toContain('Dropped stdout')
  expect(log).not.toContain('!'.repeat(300))
  expect(log).not.toContain('?'.repeat(300))
  expect(toasts).toEqual([`agy models failed (exit 1). See the health log.\nBridge log at ${LOG}`])
})

test('Antigravity bounds a stalled catalog and contains a thrown filesystem probe', async () => {
  const { $, runs } = fixture({ hangModels: true, throwOnShadow: true })
  const report = await checkHealth($, 'agy', { timeoutMs: 15 })
  expect(report.problems).toEqual([
    'agy models timed out. See the health log.',
    expect.stringContaining('Could not inspect ~/.claude/remote/plugins/agy'),
  ])
  expect(report.notes).toEqual(expect.arrayContaining([expect.stringContaining('agy models attempt 2: timed out after')]))
  expect(runs.filter(({ argv }) => argv[1] === 'models').map(run => run.timeoutMs)).toEqual([60, 60])
  expect(runs.filter(({ argv }) => argv[1] !== 'models').every(run => run.timeoutMs === 15)).toBe(true)
})

test('Antigravity health and resolution both prefer cliPath and reject invalid overrides', async () => {
  const { $, runs } = fixture()
  const report = await checkHealth($, 'agy', { cliPath: PIN })
  expect(report.problems).toEqual([])
  expect(report.binary).toBe(PIN)
  expect(report.notes[0]).toContain(`${PIN} ${tested} (cliPath)`)
  expect(report.notes[1]).toContain(`first on PATH at ${PATH_FIRST}`)
  expect(await resolveCli($, 'agy', PIN)).toEqual({ path: PIN, version: tested, source: 'cliPath' })
  expect(runs.filter(({ argv }) => argv[1] === '--version').map(({ argv }) => argv[0])).toEqual([PIN])
  expect(runs.filter(({ argv }) => argv[1] === 'models').map(({ argv }) => argv[0])).toEqual([PIN])

  for (const cliPath of ['relative/agy', '/fixture/non-executable/agy']) {
    const invalid = fixture()
    const report = await checkHealth(invalid.$, 'agy', { cliPath })
    expect(report.problems).toEqual([expect.stringContaining(`cliPath "${cliPath}" must be an absolute path to an executable file`)])
    expect(invalid.runs.some(({ argv }) => argv[1] === '--version' || argv[3] === 'worker-bridge-path')).toBe(false)
  }
})

test('Antigravity health refuses a prerelease of the minimum before account probes', async () => {
  const version = `${minimum}-rc.1`
  const { $, runs, toasts } = fixture({ version })
  const report = await checkHealth($, 'agy')
  await reportHealth($, report)
  expect(report.problems).toEqual([expect.stringContaining(`${BIN} reports ${version}. Minimum required is ${minimum}.`)])
  expect(toasts[0]).toContain('agy update')
  expect(runs.some(({ argv }) => argv[1] === 'models')).toBe(false)
})

test('Antigravity rechecks a changed version across sessions and warns once per newer version', async () => {
  const store = new Map<string, unknown>()
  for (const [version, shouldWarn] of [[tested, false], ['2.10.0', true], ['2.10.0', false], ['2.11.0', true]] as const) {
    const { $, toasts, runs } = fixture({ version, store })
    const report = await checkHealth($, 'agy')
    await reportHealth($, report)
    expect(report.notes[0]).toContain(`${BIN} ${version}`)
    expect(toasts).toHaveLength(shouldWarn ? 1 : 0)
    if (shouldWarn) expect(toasts[0]).toContain(`newer than tested ${tested}`)
    expect(runs.some(({ argv }) => argv[0] === BIN && argv[1] === 'models')).toBe(true)
  }
})

test('Antigravity logs an unreadable version and still checks the model catalog', async () => {
  const { $, writes, toasts, runs } = fixture({ version: 'unknown' })
  const report = await checkHealth($, 'agy')
  await reportHealth($, report)
  expect(writes[0]?.[2]).toContain(`${BIN} (version unavailable)`)
  expect(toasts).toEqual([])
  expect(runs.some(({ argv }) => argv[0] === BIN && argv[1] === 'models')).toBe(true)
})
