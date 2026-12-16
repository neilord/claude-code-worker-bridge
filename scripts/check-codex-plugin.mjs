import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const canonical = '.agents/plugins/marketplace.json'
const marketplace = read(canonical)
assert.equal(marketplace.name, 'worker-bridge')
assert.equal(marketplace.plugins.length, 1)
const [entry] = marketplace.plugins
assert.equal(entry.name, 'worker-bridge')
const root = typeof entry.source === 'string' ? entry.source : entry.source.path
assert.equal(root, './codex-plugin')
const plugin = read(join(root, '.codex-plugin/plugin.json'))
assert.equal(plugin.name, entry.name)
assert.equal(plugin.version, process.argv[2])
assert.ok(plugin.description && plugin.interface.displayName)
assert.ok(statSync(join(root, plugin.skills, 'worker-bridge/SKILL.md')).isFile())
const { mcpServers } = read(join(root, plugin.mcpServers))
assert.deepEqual(Object.keys(mcpServers), ['workers'])
assert.equal(mcpServers.workers.command, 'node')
assert.ok(mcpServers.workers.env_vars.includes('WORKER_BRIDGE_DEPTH'))
assert.equal(mcpServers.workers.tool_timeout_sec, 7200)
const [server] = mcpServers.workers.args
assert.equal(mcpServers.workers.cwd, '.')
assert.equal(server, './mcp/server.ts')
assert.ok(statSync(join(root, mcpServers.workers.cwd, server)).isFile())
