import type { EngineInterface, ProcessRunInit } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { checkHealth, reportHealth } from '../hooks/bridge/health'
import { CLI_SUPPORT, resetCliCache, resolveCli, resolveModel, VERSION } from '../hooks/bridge/families'

const HOME = '/fixture/home'
const CONFIG = '/fixture/config'
const BIN = `${HOME}/.local/bin/codex`
const PIN = '/fixture/pinned/codex binary'
const { minimum, tested } = CLI_SUPPORT.codex
const PATH_BIN = '/fixture/path/codex'
const LOG_DIR = `${CONFIG}/worker-bridge-logs`
const LOG = `${LOG_DIR}/codex-bridge-health.abcd1234.log`
const INSTALLED = `${CONFIG}/plugins/installed_plugins.json`
const KNOWN = `${CONFIG}/plugins/known_marketplaces.json`
const SHADOW = `${HOME}/.claude/remote/plugins/codex`
const OK = { exitCode: 0, stdout: '', stderr: '' }

function fixture(options: {
  version?: string
  pathVersion?: string
  store?: Map<string, unknown>
  storeGet?: (expire: () => void) => Promise<unknown>
  storeSet?: (expire: () => void) => Promise<unknown>
  binary?: boolean
  mode?: string
  logKind?: 'file' | 'dir'
  logLink?: boolean
  noLogDirectory?: boolean
  shadow?: boolean
  files?: Record<string, string>
  run?: (argv: readonly string[], expire: () => void) => typeof OK | Promise<typeof OK> | undefined
} = {}) {
  const toasts: string[] = []
  const logs: string[] = []
  const runs: { argv: readonly string[]; timeoutMs?: number }[] = []
  let expire = () => {}
  resetCliCache()
  const store = options.store ?? new Map<string, unknown>()
  const $ = {
    store: {
      get: async (key: string) => options.storeGet ? options.storeGet(expire) : store.get(key),
      set: async (key: string, value: unknown) => options.storeSet ? options.storeSet(expire) : store.set(key, value),
    },
    env: { get: async (name: string) => ({ HOME, CLAUDE_CONFIG_DIR: CONFIG })[name] },
    clock: { after: (_: number, fire: () => void) => { expire = fire; return { cancel() {} } } },
    fs: {
      exists: async (path: string) =>
        (path === LOG_DIR && !options.noLogDirectory)
        || (path === SHADOW && options.shadow === true) || Object.hasOwn(options.files ?? {}, path),
      stat: async (path: string) => ({ kind: path === LOG_DIR ? options.logKind ?? 'dir' : 'dir', isLink: path === LOG_DIR && options.logLink }),
      read: async (path: string) => options.files?.[path],
    },
    process: {
      run: async (argv: readonly string[], init: ProcessRunInit) => {
        runs.push({ argv, timeoutMs: init.timeoutMs })
        const custom = options.run?.(argv, expire)
        if (custom) return custom
        if (argv[3] === 'worker-bridge-cli-path') return { ...OK, exitCode: argv[4] === PIN ? 0 : 1 }
        if (argv[3] === 'worker-bridge-path') return { ...OK, stdout: options.binary === false ? '' : `${argv[5] ?? PATH_BIN}\0` }
        if (argv[3] === 'worker-bridge-mode') return { ...OK, stdout: options.mode ?? '700' }
        if (argv[3] === 'worker-bridge-health') {
          logs.push(argv[6]!)
          return { ...OK, stdout: LOG }
        }
        if (argv[1] === '--version') return options.binary === false ? { ...OK, exitCode: 127 } : { ...OK, stdout: `codex-cli ${argv[0] === PATH_BIN ? options.pathVersion ?? tested : options.version ?? tested}` }
        if (argv[1] === 'login') return { ...OK, stderr: 'Logged in using ChatGPT' }
        if (argv[1] === 'debug') return { ...OK, stdout: '{"models":[{"slug":"gpt-12-sol","visibility":"list"},{"slug":"gpt-12-astra","visibility":"list"}]}' }
        if (argv[1] === 'app-server') return OK
        throw new Error('Unexpected command')
      },
    },
    ui: { toast: (text: string) => toasts.push(text) },
  } as unknown as EngineInterface
  return { $, toasts, logs, runs }
}

test('healthy Codex checks both copies and stays silent', async () => {
  const { $, toasts, logs, runs } = fixture()
  const report = await checkHealth($, 'codex')
  await reportHealth($, report)
  expect(report.problems).toEqual([])
  expect(report.binary).toBe(BIN)
  expect(runs.filter(({ argv }) => argv[1] === '--version').map(({ argv }) => argv[0])).toEqual([BIN, PATH_BIN])
  expect(runs.filter(({ argv }) => argv[1] === 'debug').map(run => run.timeoutMs)).toEqual([12000])
  expect(runs.filter(({ argv }) => argv[1] !== 'debug').every(run => run.timeoutMs === 3000)).toBe(true)
  expect(toasts).toEqual([])
  expect(logs).toEqual([`Worker bridge ${VERSION} health check\ncodex: using ${BIN} ${tested} (search); supported >=${minimum}, tested <=${tested}`])
})

test('Codex reports a missing CLI without attempting login', async () => {
  const { $, runs } = fixture({ binary: false, noLogDirectory: true })
  const report = await checkHealth($, 'codex')
  expect(report.problems).toEqual([expect.stringContaining('codex was not found')])
  expect(report.binary).toBe(undefined)
  expect(runs.some(({ argv }) => argv[1] === 'login')).toBe(false)
})

test('health and worker launch skip cwd and relative PATH entries without running a bare CLI', async () => {
  for (const backend of ['codex', 'agy'] as const) {
    const { $, runs } = fixture({ binary: false, noLogDirectory: true,
      run: argv => argv[3] === 'worker-bridge-path'
        ? { ...OK, stdout: `./${backend}\0bin/${backend}\0${backend}\0` } : undefined,
    })
    expect((await checkHealth($, backend)).problems).toEqual([expect.stringContaining(`${backend} was not found`)])
    await expect(resolveCli($, backend)).rejects.toThrow(`${backend} was not found`)
    expect(runs.map(({ argv }) => argv[3])).toEqual(['worker-bridge-path', 'worker-bridge-path'])
    expect(runs.every(({ argv }) => argv[0] === '/bin/sh' && argv[2]?.includes('/*)'))).toBe(true)
  }
})

test('search skips a directory or non-executable file in the preferred bin directory', async () => {
  for (const rejected of ['directory', 'non-executable file']) {
    const { $, runs } = fixture({ files: { [BIN]: rejected }, run: argv => {
      if (argv[3] !== 'worker-bridge-path') return
      expect(argv[2]).toContain('[ -f "$path" ] && [ -x "$path" ]')
      expect(argv[2]).not.toContain(BIN)
      expect(argv.slice(4)).toEqual(['codex', BIN, '/opt/homebrew/bin/codex', '/usr/local/bin/codex', `${HOME}/.npm-global/bin/codex`])
      return { ...OK, stdout: `${PATH_BIN}\0` }
    } })
    expect(await resolveCli($, 'codex')).toEqual({ path: PATH_BIN, version: tested, source: 'search' })
    expect(runs.map(({ argv }) => argv[0])).toEqual(['/bin/sh', PATH_BIN])
  }
})

test('Codex reports a discovered CLI whose version cannot be read', async () => {
  const { $ } = fixture({
    run: argv => argv[0] === BIN && argv[1] === '--version' ? { ...OK, stdout: 'unexpected output' } : undefined,
  })
  const report = await checkHealth($, 'codex')
  expect(report.problems).toEqual([])
  expect(report.notes[0]).toContain(`${BIN} (version unavailable)`)
})

test('Codex accepts a source build and logs its version as unavailable', async () => {
  const { $, logs } = fixture({ version: '0.0.0' })
  const report = await checkHealth($, 'codex')
  await reportHealth($, report)
  expect(report.problems).toEqual([])
  expect(logs[0]).toContain(`${BIN} (version unavailable)`)
})

test('model resolution checks the CLI minimum before returning for an unknown family', async () => {
  const { $, runs } = fixture({ version: '0.0.1' })
  await expect(resolveModel($, 'unknown', 'codex')).rejects.toThrow('Minimum required')
  expect(runs.some(({ argv }) => argv[1] === 'debug')).toBe(false)
  expect(await resolveModel($, 'unknown', 'codex', undefined, { path: BIN, version: tested, source: 'search' })).toBeUndefined()
})

test('Codex logs a different first PATH copy without a toast', async () => {
  const { $, toasts, logs } = fixture({ pathVersion: '0.0.1' })
  const report = await checkHealth($, 'codex')
  await reportHealth($, report)
  expect(report.problems).toEqual([])
  expect(logs[0]).toContain(`first on PATH is ${PATH_BIN} 0.0.1`)
  expect(toasts).toEqual([])
})

test('Codex retries login and checks both exit status and login text', async () => {
  for (const [failure, message] of [
    [{ ...OK, exitCode: 1, stdout: 'Logged in' }, 'codex login status failed (exit 1). See the health log.'],
    [{ ...OK, stdout: 'Not logged in' }, 'codex login status did not confirm sign-in (exit 0). Sign in with codex login.'],
  ] as const) {
    const { $, runs, logs } = fixture({ run: argv => argv[1] === 'login' ? failure : undefined })
    const report = await checkHealth($, 'codex')
    expect(report.problems).toEqual([message])
    expect(runs.filter(({ argv }) => argv[1] === 'login')).toHaveLength(2)
    await reportHealth($, report)
    expect(logs[0]).toContain(`codex login status attempt 2: exit ${failure.exitCode} after`)
  }
})

test('Codex distinguishes a missing default family from a failed catalog', async () => {
  const missing = fixture({
    run: argv => argv[1] === 'debug' ? { ...OK, stdout: '{"models":[{"slug":"gpt-6.1-sol","visibility":"hide"},{"slug":"gpt-6.3-astra","visibility":"list"}]}' } : undefined,
  })
  expect((await checkHealth(missing.$, 'codex')).problems).toEqual([expect.stringContaining('no visible model for codex:sol')])
  const invalid = fixture({ run: argv => argv[1] === 'debug' ? { ...OK, stdout: '{' } : undefined })
  expect((await checkHealth(invalid.$, 'codex')).problems).toEqual(['codex debug models returned no valid model catalog (exit 0). See the health log.'])
  expect(invalid.runs.filter(({ argv }) => argv[1] === 'debug')).toHaveLength(2)
  const listed = fixture({
    run: argv => argv[1] === 'debug' ? { ...OK, stdout: '{"models":[{"slug":"gpt-6.1-sol","visibility":"list"},{"slug":"gpt-6.3-astra","visibility":"list"}]}' } : undefined,
  })
  expect((await checkHealth(listed.$, 'codex')).problems).toEqual([])
})

test('Codex retries the catalog and login independently and accepts recovery', async () => {
  const attempts = { login: 0, debug: 0 }
  const { $, logs, toasts } = fixture({ run: argv => {
    const command = argv[1]
    if ((command === 'login' || command === 'debug') && attempts[command]++ === 0)
      return { ...OK, exitCode: 1, stderr: 'Temporary failure' }
  } })
  const report = await checkHealth($, 'codex')
  await reportHealth($, report)
  expect(report.problems).toEqual([])
  expect(attempts).toEqual({ login: 2, debug: 2 })
  expect(logs[0]).not.toContain('Temporary failure')
  expect(toasts).toEqual([])
})

test('Codex logs both failed account checks and shows one problem in the toast', async () => {
  const { $, logs, toasts } = fixture({ run: argv => {
    if (argv[1] === 'login') throw new Error('process timed out')
    if (argv[1] === 'debug') return { ...OK, exitCode: 1, stderr: 'HTTP 401 Unauthorized' }
  } })
  const report = await checkHealth($, 'codex')
  expect(report.problems).toEqual([
    'codex login status timed out. See the health log.',
    'codex debug models failed (exit 1). Sign in with codex login.',
  ])
  await reportHealth($, report)
  expect(logs[0]).toContain('codex login status attempt 2: timed out after')
  expect(logs[0]).toContain('stderr: "HTTP 401 Unauthorized"; stdout: ""')
  expect(toasts).toEqual([`${report.problems[0]}\nBridge log at ${LOG}`])
})

test('Codex detects legacy installations and registrations independently', async () => {
  const registries: Record<string, string>[] = [
    { [INSTALLED]: JSON.stringify({ version: 2, plugins: { 'codex@codex-subagents': [{ scope: 'user', version: '0.6.0' }] } }) },
    { [KNOWN]: JSON.stringify({ 'codex-subagents': { source: { source: 'dir', path: '/fixture/marketplace' } } }) },
  ]
  for (const files of registries) {
    expect((await checkHealth(fixture({ files }).$, 'codex')).problems).toEqual([expect.stringContaining('codex-subagents')])
  }
  const invalid = fixture({ files: { [INSTALLED]: '{' } })
  expect((await checkHealth(invalid.$, 'codex')).problems).toEqual([expect.stringContaining('Could not read the Claude plugin registries')])
})

test('Codex accepts an absent log directory and diagnoses bad modes and file types', async () => {
  expect((await checkHealth(fixture({ noLogDirectory: true }).$, 'codex')).problems).toEqual([])
  expect((await checkHealth(fixture({ mode: '750' }).$, 'codex')).problems).toEqual([expect.stringContaining('Set mode 0700')])
  for (const opts of [{ logKind: 'file' as const }, { logLink: true }])
    expect((await checkHealth(fixture(opts).$, 'codex')).problems).toEqual([expect.stringContaining('with a private directory')])
})

test('Codex logs every problem and shows the first in one toast', async () => {
  const { $, toasts, logs } = fixture({
    mode: '755',
    shadow: true,
    files: { [KNOWN]: '{"codex-subagents":{}}' },
    run: argv => argv[1] === 'app-server' ? { ...OK, exitCode: 1 } : undefined,
  })
  const report = await checkHealth($, 'codex')
  expect(report.problems).toHaveLength(4)
  expect(report.problems).toEqual(expect.arrayContaining([
    expect.stringContaining('app-server help failed'), expect.stringContaining('shadows the marketplace plugin'),
  ]))
  await Promise.all([reportHealth($, report), reportHealth($, report)])
  expect(toasts).toEqual([[report.problems[0], `Bridge log at ${LOG}`].join('\n')])
  expect(logs).toHaveLength(1)
  expect(logs[0]?.split('\n').slice(1)).toEqual([...report.notes, ...report.problems])
})

test('Codex bounds stalled probes and contains thrown ones', async () => {
  const { $, toasts, runs } = fixture({
    run: (argv, expire) => {
      if (argv[1] === 'login') {
        expire()
        return new Promise(() => {})
      }
      if (argv[1] === 'app-server' || argv[3] === 'worker-bridge-health') throw new Error('mock host failure')
      return undefined
    },
  })
  const report = await checkHealth($, 'codex', { timeoutMs: 5 })
  expect(report.problems).toEqual([
    'codex login status timed out. See the health log.', expect.stringContaining('app-server help failed'),
  ])
  await reportHealth($, report)
  expect(runs.filter(({ argv }) => argv[1] === 'debug').map(run => run.timeoutMs)).toEqual([20])
  expect(runs.filter(({ argv }) => argv[1] !== 'debug').every(run => run.timeoutMs === 5)).toBe(true)
  expect(toasts[0]).toContain('Could not write a bridge health log')
})

test('Codex health and resolution both prefer cliPath and reject invalid overrides', async () => {
  const { $, runs } = fixture()
  const report = await checkHealth($, 'codex', { cliPath: PIN })
  expect(report.problems).toEqual([])
  expect(report.binary).toBe(PIN)
  expect(report.notes[0]).toContain(`${PIN} ${tested} (cliPath)`)
  expect(report.notes[1]).toContain(`first on PATH at ${PATH_BIN}`)
  expect(await resolveCli($, 'codex', PIN)).toEqual({ path: PIN, version: tested, source: 'cliPath' })
  expect(runs.filter(({ argv }) => argv[1] === '--version').map(({ argv }) => argv[0])).toEqual([PIN])
  expect(runs.filter(({ argv }) => argv[1] === 'login').map(({ argv }) => argv[0])).toEqual([PIN])

  for (const cliPath of ['relative/codex', '/fixture/non-executable/codex']) {
    const invalid = fixture()
    const report = await checkHealth(invalid.$, 'codex', { cliPath })
    expect(report.problems).toEqual([expect.stringContaining(`cliPath "${cliPath}" must be an absolute path to an executable file`)])
    expect(invalid.runs.some(({ argv }) => argv[1] === '--version' || argv[3] === 'worker-bridge-path')).toBe(false)
  }
})

test('Codex health refuses a prerelease of the minimum before account probes', async () => {
  const version = `${minimum}-rc.1`
  const { $, runs, toasts } = fixture({ version })
  const report = await checkHealth($, 'codex')
  await reportHealth($, report)
  expect(report.problems).toEqual([expect.stringContaining(`${BIN} reports ${version}. Minimum required is ${minimum}.`)])
  expect(toasts[0]).toContain('npm install -g @openai/codex@latest')
  expect(runs.some(({ argv }) => argv[1] === 'login')).toBe(false)
})

test('Codex rechecks a changed version across sessions and warns once per newer version', async () => {
  const store = new Map<string, unknown>()
  for (const [version, shouldWarn] of [[tested, false], ['2.10.0', true], ['2.10.0', false], ['2.11.0', true]] as const) {
    const { $, toasts, runs, logs } = fixture({ version, store })
    const report = await checkHealth($, 'codex')
    await reportHealth($, report)
    expect(report.notes[0]).toContain(`${BIN} ${version}`)
    expect(toasts).toHaveLength(shouldWarn ? 1 : 0)
    if (shouldWarn) expect(toasts[0]).toContain(`newer than tested ${tested}`)
    if (version !== tested) expect(logs[0]).toContain(`newer than tested ${tested}`)
    expect(runs.some(({ argv }) => argv[0] === BIN && argv[1] === 'login')).toBe(true)
  }
})

for (const operation of ['read', 'write'] as const) {
  test(`Codex shows and logs the newer-version warning when the store ${operation} times out`, async () => {
    const version = '2.10.0'
    const store = new Map<string, unknown>()
    const stall = (expire: () => void) => {
      expire()
      return new Promise(() => {})
    }
    const { $, toasts, logs } = fixture({ version, store,
      ...(operation === 'read' ? { storeGet: stall } : { storeSet: expire => {
        // The store can persist the marker before its acknowledgement arrives.
        store.set(`cli-version-warning:codex:${version}`, true)
        return stall(expire)
      } }),
    })
    const report = await checkHealth($, 'codex', { timeoutMs: 5 })
    expect(report.problems).toEqual([expect.stringContaining(`newer than tested ${tested}`)])
    await reportHealth($, report)
    expect(toasts[0]).toContain(`newer than tested ${tested}`)
    expect(logs[0]).toContain(`newer than tested ${tested}`)
    const later = fixture({ version, store })
    await reportHealth(later.$, await checkHealth(later.$, 'codex'))
    expect(later.toasts).toEqual([])
    expect(later.logs[0]).toContain(`newer than tested ${tested}`)
  })
}
