import type { EngineInterface, ProcessRunInit } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { checkHealth, reportHealth } from '../hooks/bridge/health'
import { workerBin } from '../hooks/bridge/families'

const HOME = '/fixture/home'
const CONFIG = '/fixture/config'
const BIN = `${HOME}/.local/bin/codex`
const PATH_BIN = '/fixture/path/codex'
const LOG_DIR = `${CONFIG}/worker-bridge-logs`
const LOG = `${LOG_DIR}/codex-bridge-health.abcd1234.log`
const INSTALLED = `${CONFIG}/plugins/installed_plugins.json`
const KNOWN = `${CONFIG}/plugins/known_marketplaces.json`
const SHADOW = `${HOME}/.claude/remote/plugins/codex`
const OK = { exitCode: 0, stdout: '', stderr: '' }

function fixture(options: {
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
  const $ = {
    env: { get: async (name: string) => ({ HOME, CLAUDE_CONFIG_DIR: CONFIG })[name] },
    clock: { after: (_: number, fire: () => void) => { expire = fire; return { cancel() {} } } },
    fs: {
      exists: async (path: string) =>
        (path === BIN && options.binary !== false) || (path === LOG_DIR && !options.noLogDirectory)
        || (path === SHADOW && options.shadow === true) || Object.hasOwn(options.files ?? {}, path),
      stat: async (path: string) => ({ kind: path === LOG_DIR ? options.logKind ?? 'dir' : 'dir', isLink: path === LOG_DIR && options.logLink }),
      read: async (path: string) => options.files?.[path],
    },
    process: {
      run: async (argv: readonly string[], init: ProcessRunInit) => {
        runs.push({ argv, timeoutMs: init.timeoutMs })
        const custom = options.run?.(argv, expire)
        if (custom) return custom
        if (argv[3] === 'worker-bridge-path') return { ...OK, stdout: options.binary === false ? '' : `${PATH_BIN}\0` }
        if (argv[3] === 'worker-bridge-mode') return { ...OK, stdout: options.mode ?? '700' }
        if (argv[3] === 'worker-bridge-health') {
          logs.push(argv[6]!)
          return { ...OK, stdout: LOG }
        }
        if (argv[1] === '--version') return options.binary === false ? { ...OK, exitCode: 127 } : { ...OK, stdout: 'codex-cli 8.2.1' }
        if (argv[1] === 'login') return { ...OK, stderr: 'Logged in using ChatGPT' }
        if (argv[1] === 'debug') return { ...OK, stdout: '{"models":[{"slug":"gpt-12-sol","visibility":"list"}]}' }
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
  expect(report.copies).toEqual([{ path: BIN, version: '8.2.1' }, { path: PATH_BIN, version: '8.2.1' }])
  expect(runs.every(run => run.timeoutMs === 3000)).toBe(true)
  expect(toasts).toEqual([])
  expect(logs).toEqual([])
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
    await expect(workerBin($, backend)).rejects.toThrow(`${backend} was not found`)
    expect(runs.map(({ argv }) => argv[3])).toEqual(['worker-bridge-path', 'worker-bridge-path'])
    expect(runs.every(({ argv }) => argv[0] === '/bin/sh' && argv[2]?.includes('/*)'))).toBe(true)
  }
})

test('Codex reports a discovered CLI whose version cannot be read', async () => {
  const { $ } = fixture({
    run: argv => argv[0] === BIN && argv[1] === '--version' ? { ...OK, stdout: 'unexpected output' } : undefined,
  })
  const report = await checkHealth($, 'codex')
  expect(report.problems).toEqual([expect.stringContaining('Could not read the version of ~/.local/bin/codex')])
})

test('Codex checks both login exit status and login text', async () => {
  for (const failure of [{ ...OK, exitCode: 1, stdout: 'Logged in' }, { ...OK, stdout: 'Not logged in' }]) {
    const { $ } = fixture({ run: argv => argv[1] === 'login' ? failure : undefined })
    expect((await checkHealth($, 'codex')).problems).toEqual([expect.stringContaining('Codex login')])
  }
})

test('Codex distinguishes a missing default family from a failed catalog', async () => {
  const missing = fixture({
    run: argv => argv[1] === 'debug' ? { ...OK, stdout: '{"models":[{"slug":"gpt-6.1-sol","visibility":"hide"}]}' } : undefined,
  })
  expect((await checkHealth(missing.$, 'codex')).problems).toEqual([expect.stringContaining('no visible model for codex:sol')])
  const invalid = fixture({ run: argv => argv[1] === 'debug' ? { ...OK, stdout: '{' } : undefined })
  expect((await checkHealth(invalid.$, 'codex')).problems).toEqual([expect.stringContaining('did not return its model catalog')])
  const listed = fixture({
    run: argv => argv[1] === 'debug' ? { ...OK, stdout: '{"models":[{"slug":"gpt-6.1-sol","visibility":"list"}]}' } : undefined,
  })
  expect((await checkHealth(listed.$, 'codex')).problems).toEqual([])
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

test('Codex logs every problem and shows at most three in one toast', async () => {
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
  expect(toasts).toEqual([[...report.problems.slice(0, 3), `Bridge log at ${LOG}`].join('\n')])
  expect(logs).toHaveLength(1)
  expect(logs[0]?.split('\n').slice(1)).toEqual(report.problems)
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
    expect.stringContaining('Codex login'), expect.stringContaining('app-server help failed'),
  ])
  await reportHealth($, report)
  expect(runs.every(run => run.timeoutMs === 5)).toBe(true)
  expect(toasts[0]).toContain('Could not write a bridge health log')
})
