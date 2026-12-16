#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

const agy = basename(process.argv[1] ?? '') === 'agy'
const args = process.argv.slice(2)
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
if (args[0] === '--version') {
  console.log(agy ? '1.5.32' : '2.1.349 (Claude Code)')
  process.exit()
}
if (args[0] === 'models') {
  console.log('gemini-4-neon-low\nclaude-opus-8-1-high\nclaude-opus-9-0-high')
  process.exit()
}
const input = readFileSync(0, 'utf8')
const prompt = agy ? JSON.parse(input).message.content[0].text : input
if (prompt === 'login') {
  console.error('Not logged in')
  process.exit(1)
}
const output = JSON.stringify({
  prompt, depth: process.env.WORKER_BRIDGE_DEPTH, cwd: process.cwd(), model: flag('--model'),
  effort: flag('--effort'), mode: flag(agy ? '--mode' : '--permission-mode'), tools: flag('--tools'),
  session: flag(agy ? '--conversation' : '--resume'), strictMcp: args.includes('--strict-mcp-config'),
  settings: JSON.parse(flag('--settings') ?? '{}'),
})
if (agy) {
  emit({ event: 'init', init: {}, conversation_id: 'agy-fixture' })
  emit({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'view_file', state: 'ACTIVE' } })
  emit({ event: 'result', result: { response: output, status: 'SUCCESS', usage: { input_tokens: 2 } } })
} else {
  emit({ type: 'system', subtype: 'init', session_id: 'claude-fixture' })
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } })
  if (prompt === 'child') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    writeFileSync('pids', JSON.stringify([process.pid, child.pid]))
  }
  if (['hang', 'child'].includes(prompt)) await new Promise(resolve => setTimeout(resolve, 60_000))
  if (prompt === 'delay') await new Promise(resolve => setTimeout(resolve, 1500))
  emit({ type: 'result', subtype: 'success', session_id: 'claude-fixture', result: output, is_error: false,
    total_cost_usd: 0.01, usage: { input_tokens: 3 } })
}
