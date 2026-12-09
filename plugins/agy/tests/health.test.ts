import type { EngineInterface, ProcessRunInit } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { checkHealth, reportHealth } from '../hooks/bridge/health'

const HOME = '/fixture/agy-home'
const BIN = `${HOME}/.local/bin/agy`
const EXTRA = `${HOME}/.npm-global/bin/agy`
const PATH_FIRST = '/fixture/path-first/agy'
const PATH_LATER = '/fixture/path-later/agy'
const SHADOW = `${HOME}/.claude/remote/plugins/agy`
const LOG_DIR = `${HOME}/.claude/worker-bridge-logs`
const LOG = `${LOG_DIR}/agy-bridge-health.abcd1234.log`
const OK = { exitCode: 0, stdout: '', stderr: '' }
const MODELS = 'gemini-4-neon-high\tNeon (High)\nclaude-opus-5-5-high\tOpus (High)\n'

function fixture(options: {
  skew?: boolean
  pathOnly?: boolean
  models?: typeof OK
  hangModels?: boolean
  shadow?: boolean
  throwOnShadow?: boolean
} = {}) {
  const writes: string[][] = []
  const toasts: string[] = []
  const runs: { argv: readonly string[]; timeoutMs?: number }[] = []
  let expire = () => {}
  const $ = {
    env: { get: async (name: string) => name === 'HOME' ? HOME : undefined },
    clock: { after: (_: number, fire: () => void) => { expire = fire; return { cancel() {} } } },
    fs: {
      exists: async (path: string) => {
        if (path === SHADOW && options.throwOnShadow) throw new Error('inaccessible')
        return (!options.pathOnly && (path === BIN || path === EXTRA)) || (path === SHADOW && options.shadow === true)
      },
      stat: async () => ({ kind: 'dir' }),
      read: async () => { throw new Error('unexpected file read') },
    },
    process: {
      run: async (argv: readonly string[], init: ProcessRunInit) => {
        runs.push({ argv, timeoutMs: init.timeoutMs })
        if (argv[2] === 'command -v agy') return { ...OK, stdout: `${PATH_FIRST}\n` }
        if (argv[3] === 'worker-bridge-path') return { ...OK, stdout: `${PATH_FIRST}\0${PATH_LATER}\0` }
        if (argv[3] === 'worker-bridge-health') {
          writes.push(argv.slice(4))
          return { ...OK, stdout: LOG }
        }
        if (argv[1] === '--version') return { ...OK, stdout: options.skew && argv[0] === PATH_FIRST ? '4.2.3' : '4.2.9' }
        if (argv[1] === 'models') {
          if (options.hangModels) {
            expire()
            return new Promise(() => {})
          }
          return options.models ?? { ...OK, stdout: MODELS }
        }
        throw new Error('unexpected command')
      },
    },
    ui: { toast: (text: string) => toasts.push(text) },
  } as unknown as EngineInterface
  return { $, writes, toasts, runs }
}

test('healthy Antigravity checks every candidate and PATH copy without a toast', async () => {
  const { $, writes, toasts, runs } = fixture()
  const report = await checkHealth($, 'agy')
  await reportHealth($, report)
  expect(report.problems).toEqual([])
  expect(report.binary).toBe(BIN)
  expect(report.copies.map(copy => copy.path)).toEqual([BIN, EXTRA, PATH_FIRST, PATH_LATER])
  expect(runs.filter(({ argv }) => argv[1] === 'models').map(({ argv }) => argv)).toEqual([[BIN, 'models']])
  expect(toasts).toEqual([])
  expect(writes).toEqual([])
})

test('Antigravity uses its shared PATH fallback when no candidate exists', async () => {
  const { $, runs } = fixture({ pathOnly: true })
  const report = await checkHealth($, 'agy')
  expect(report.problems).toEqual([])
  expect(report.binary).toBe(PATH_FIRST)
  expect(runs.some(({ argv }) => argv[2] === 'command -v agy')).toBe(true)
})

test('Antigravity reports PATH version skew and an account plugin that shadows the marketplace', async () => {
  const { $, writes, toasts } = fixture({ skew: true, shadow: true })
  const report = await checkHealth($, 'agy')
  expect(report.problems).toEqual([
    expect.stringContaining('agy on PATH is 4.2.3 but the bridge uses ~/.local/bin/agy 4.2.9'),
    expect.stringContaining('~/.claude/remote/plugins/agy shadows the marketplace plugin'),
  ])
  await reportHealth($, report)
  expect(toasts).toEqual([[...report.problems, `Bridge log at ${LOG}`].join('\n')])
  expect(writes[0]?.[0]).toBe(LOG_DIR)
  expect(writes[0]?.[2]?.split('\n').slice(1)).toEqual(report.problems)
})

test('Antigravity requires successful models with a model slug', async () => {
  for (const models of [
    { ...OK, exitCode: 1, stdout: MODELS },
    { ...OK, stdout: '\nAvailable models:\n' },
  ]) {
    expect((await checkHealth(fixture({ models }).$, 'agy')).problems).toEqual([
      expect.stringContaining('agy models did not return a model catalog'),
    ])
  }
})

test('Antigravity bounds a stalled catalog and contains a thrown filesystem probe', async () => {
  const { $, runs } = fixture({ hangModels: true, throwOnShadow: true })
  const report = await checkHealth($, 'agy', { timeoutMs: 15 })
  expect(report.problems).toEqual([
    expect.stringContaining('agy models did not return a model catalog'),
    expect.stringContaining('Could not inspect ~/.claude/remote/plugins/agy'),
  ])
  expect(runs.every(({ timeoutMs }) => timeoutMs === 15)).toBe(true)
})
