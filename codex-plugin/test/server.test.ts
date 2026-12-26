import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const server = fileURLToPath(new URL('../mcp/server.ts', import.meta.url))
const mock = fileURLToPath(new URL('./mock-cli.mjs', import.meta.url))
// Stops a hung test. Each test starts several Node processes, so a busy machine needs
// the slack. Keep it below the 60 s that the mock CLI hangs for.
const HANG_MS = 30_000

function harness(t: TestContext, options: { depth?: string; missing?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-bridge-test-')))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  for (const dir of [home, bin]) mkdirSync(dir)
  for (const name of ['claude', 'agy']) {
    copyFileSync(mock, join(bin, name))
    chmodSync(join(bin, name), 0o700)
  }
  const child = spawn(process.execPath, [server], { cwd: root, env: {
    HOME: home, PATH: `${bin}:${process.env.PATH}`, PLUGIN_DATA: root,
    ...(options.depth ? { WORKER_BRIDGE_DEPTH: options.depth } : {}),
    ...(options.missing ? { WORKER_BRIDGE_CLAUDE_BIN: join(root, 'missing') } : { WORKER_BRIDGE_CLAUDE_BIN: join(bin, 'claude') }),
    WORKER_BRIDGE_AGY_BIN: join(bin, 'agy'),
  } })
  const exit = new Promise(resolve => child.once('close', resolve))
  const responses = new Map<number, (result: any) => void>()
  const progress: any[] = []
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.method === 'notifications/progress') progress.push(message.params)
    else {
      responses.get(message.id)?.(message.result)
      responses.delete(message.id)
    }
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  t.after(async () => {
    child.stdin.end()
    assert.equal(await exit, 0, stderr)
    rmSync(root, { recursive: true, force: true })
  })

  let id = 0
  function request(method: string, params: object = {}) {
    const number = ++id
    return new Promise<any>((resolve, reject) => {
      responses.set(number, resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: number, method, params }) + '\n', error => {
        if (error) reject(error)
      })
    })
  }
  function meta(mode = 'workspace-write', network = 'restricted') {
    const fsPath = (path: string) => ({ type: 'path', path })
    return {
      'x-codex-turn-metadata': { sandbox_mode: mode },
      'codex/sandbox-state': {
        sandboxCwd: pathToFileURL(root).href,
        permissionProfile: mode === 'danger-full-access' ? { type: 'disabled' } : {
          type: 'managed', network,
          file_system: { type: 'restricted', entries: [
            { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
            ...(mode === 'workspace-write' ? [
              { path: fsPath(root), access: 'write' },
              { path: fsPath(join(root, '.git')), access: 'read' },
            ] : []),
          ] },
        },
      },
      progressToken: 'fixture',
    }
  }
  const call = (name: string, args: object = {}, metadata: unknown = meta()) =>
    request('tools/call', { name, arguments: args, _meta: metadata })
  return { child, exit, root, call, meta, request, progress }
}

function answer(result: any) {
  assert.equal(result.isError, undefined, result.content[0].text)
  return JSON.parse(result.content[0].text.split('\n\n')[0])
}

test('MCP handshake, worker menu, Claude arguments, progress and private logs', { timeout: HANG_MS }, async t => {
  const h = harness(t)
  const init = await h.request('initialize', { protocolVersion: '2025-06-18' })
  assert.equal(init.protocolVersion, '2025-06-18')
  assert.deepEqual(init.capabilities.experimental, { 'codex/sandbox-state': {} })
  assert.match(init.instructions.slice(0, 512), /budget/)
  const { tools } = await h.request('tools/list')
  assert.equal(tools.length, 5)
  assert.equal(tools[0].inputSchema.properties.worker.enum.length, 9)

  const result = await h.call('spawn_worker', { worker: 'claude:sonnet', effort: 'xhigh', prompt: 'synthetic log secret' })
  const output = answer(result)
  assert.equal(output.prompt, 'synthetic log secret')
  assert.equal(output.cwd, h.root)
  assert.equal(output.depth, '1')
  assert.equal(output.model, 'sonnet')
  assert.equal(output.effort, 'xhigh')
  assert.equal(output.mode, 'acceptEdits')
  assert.equal(output.settings.sandbox.autoAllowBashIfSandboxed, true)
  assert.equal(output.settings.sandbox.allowUnsandboxedCommands, false)
  assert.equal(output.settings.sandbox.network.strictAllowlist, true)
  assert.deepEqual(output.settings.sandbox.filesystem.denyWrite, [join(h.root, '.git')])
  assert.equal(output.settings.enabledPlugins['codex@worker-bridge'], false)
  assert.ok(h.progress.some(p => p.progressToken === 'fixture' && p.message === 'Claude tool Read'))
  assert.match(result.content[0].text, /session: claude-fixture; usage: {"input_tokens":3}; USD: 0.01/)
  const logDir = join(h.root, 'logs')
  const [name] = readdirSync(logDir)
  assert.equal(statSync(logDir).mode & 0o777, 0o700)
  assert.equal(statSync(join(logDir, name!)).mode & 0o777, 0o600)
  const log = readFileSync(join(logDir, name!), 'utf8')
  assert.match(log, /^Worker bridge \d+\.\d+\.\d+; .* 2\.1\.349; worker claude:sonnet; effort: xhigh; mode: acceptEdits/)
  assert.doesNotMatch(log, /synthetic log secret/)
})

test('missing and contradictory permissions fail closed, and Fable always runs read-only', { timeout: HANG_MS }, async t => {
  const h = harness(t)
  const denied = await h.call('spawn_worker', { worker: 'agy:neon', prompt: 'test' }, {})
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /read-only/)
  const meta = h.meta('danger-full-access')
  meta['codex/sandbox-state'].permissionProfile = h.meta()['codex/sandbox-state'].permissionProfile
  const plan = answer(await h.call('spawn_worker', { worker: 'claude:opus', prompt: 'test' }, meta))
  assert.equal(plan.mode, 'plan')
  assert.equal(plan.tools, 'Read,Glob,Grep')
  assert.equal(plan.strictMcp, true)
  const fable = answer(await h.call('spawn_worker', { worker: 'claude:fable', prompt: 'test' }, h.meta('danger-full-access')))
  assert.equal(fable.mode, 'plan')
  const bypass = answer(await h.call('spawn_worker', { worker: 'claude:opus', prompt: 'test' }, h.meta('danger-full-access')))
  assert.equal(bypass.mode, 'bypassPermissions')
})

test('Antigravity resolves catalog slugs, enforces policy, and resumes by conversation ID', { timeout: HANG_MS }, async t => {
  const h = harness(t)
  const run = await h.call('spawn_worker', { worker: 'agy:opus', effort: 'max', prompt: 'test' })
  const p = answer(run)
  assert.equal(p.model, 'claude-opus-9-0-high')
  assert.equal(p.mode, 'accept-edits')
  assert.equal(p.depth, '1')
  assert.ok(p.settings.permissions.deny.includes('read_url(*)'))
  assert.ok(p.settings.permissions.deny.includes(`write_file(${join(h.root, '.git')})`))
  assert.match(run.content[0].text, /session: agy-fixture/)
  const [{ id }] = (await h.call('list_workers')).structuredContent.workers
  const resumed = answer(await h.call('send_worker', { id, message: 'follow-up' }, h.meta('danger-full-access')))
  assert.equal(resumed.session, 'agy-fixture')
  assert.ok(resumed.settings.permissions.deny.includes('read_url(*)'))
  const denied = await h.call('send_worker', { id, message: 'test' }, h.meta('read-only'))
  assert.equal(denied.isError, true)
  const connected = answer(await h.call('spawn_worker', { worker: 'agy:neon', effort: 'low', prompt: 'test' }, h.meta('workspace-write', 'enabled')))
  assert.deepEqual(connected.settings.permissions.allow, ['read_url(*)'])
})

test('background jobs queue follow-ups, wait deadlines leave workers running, and stop allows resume', { timeout: HANG_MS }, async t => {
  const h = harness(t)
  const start = await h.call('spawn_worker', { worker: 'claude:opus', prompt: 'delay', wait: false })
  const { id } = start.structuredContent
  const follow = h.call('send_worker', { id, message: 'follow-up' }, h.meta('read-only'))
  const waiting = await h.call('wait_workers', { ids: [id], timeout_sec: 1 })
  assert.equal(waiting.structuredContent.workers[0].status, 'running')
  const reply = answer(await follow)
  assert.equal(reply.mode, 'plan')
  assert.equal(reply.session, 'claude-fixture')
  const ready = await h.call('wait_workers', { ids: [id] })
  assert.equal(ready.structuredContent.workers[0].status, 'finished')
  await h.call('send_worker', { id, message: 'hang', wait: false })
  const stopped = await h.call('stop_worker', { id })
  assert.match(stopped.content[0].text, /Resume it with send_worker/)
  assert.equal((await h.call('list_workers')).structuredContent.workers[0].status, 'stopped')
  const resumed = answer(await h.call('send_worker', { id, message: 'again' }))
  assert.equal(resumed.session, 'claude-fixture')
})

test('recursion, unknown arguments, CLI failure and timeout are tool errors', { timeout: HANG_MS }, async t => {
  const deep = harness(t, { depth: '1' })
  for (const [name, args] of [['spawn_worker', { worker: 'claude:opus', prompt: 'test' }], ['send_worker', { id: 'fixture', message: 'test' }]] as const) {
    const result = await deep.call(name, args)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /Recursive worker launch refused/)
  }
  const missing = harness(t, { missing: true })
  const invalidCli = await missing.call('spawn_worker', { worker: 'claude:opus', prompt: 'test' })
  assert.match(invalidCli.content[0].text, /WORKER_BRIDGE_CLAUDE_BIN/)
  const h = harness(t)
  const override = await h.call('spawn_worker', { worker: 'claude:opus', prompt: 'test', mode: 'bypassPermissions' })
  assert.match(override.content[0].text, /Unknown argument: mode/)
  const auth = await h.call('spawn_worker', { worker: 'claude:opus', prompt: 'login' })
  assert.equal(auth.isError, true)
  assert.match(auth.content[0].text, /claude auth login/)
  const timeout = await h.call('spawn_worker', { worker: 'claude:opus', prompt: 'hang', timeout_sec: 1 })
  assert.equal(timeout.isError, true)
  assert.match(timeout.content[0].text, /timed out after 1s/)
})

test('EOF reaps the worker process group', { timeout: HANG_MS }, async t => {
  const h = harness(t)
  const { structuredContent: { id } } = await h.call('spawn_worker', { worker: 'claude:haiku', prompt: 'child', wait: false })
  let pids: number[] = []
  const pidFile = join(h.root, 'pids')
  for (let attempt = 0; attempt < 400 && pids.length === 0; attempt++) {
    try { pids = JSON.parse(readFileSync(pidFile, 'utf8')) } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
  }
  assert.equal(pids.length, 2)
  assert.equal((await h.call('list_workers')).structuredContent.workers[0].id, id)
  h.child.stdin.end()
  assert.equal(await h.exit, 0)
  for (const pid of pids) {
    for (let attempt = 0; attempt < 100; attempt++) {
      // A reparented grandchild can remain a zombie until PID 1 reaps it.
      try { process.kill(pid, 0) } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
        break
      }
      if (process.platform === 'linux') {
        try {
          if (/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) break
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT')
          break
        }
      }
      assert.ok(attempt < 99, `worker descendant ${pid} survived EOF`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
})
