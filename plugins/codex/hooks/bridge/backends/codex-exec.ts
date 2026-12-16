import { WIRE_EFFORTS } from '../families'
import { short } from '../text'
import type { WorkerTransport } from './types'

export function progressOf(item: any, started = false): string {
  switch (item?.type) {
    case 'command_execution': {
      const command = short(item.command).replace(/\s+/g, ' ')
      const tail = short(String(item.aggregated_output ?? '').trim().split('\n').slice(-3).join('\n').slice(-600), 600)
      return started ? `$ ${command} (running)\n` : `$ ${command} (exit ${item.exit_code ?? '?'})\n${tail ? `${tail}\n` : ''}`
    }
    case 'reasoning':
    case 'agent_message':
      return !started && item.text ? `${short(item.text, 800)}\n` : ''
    case 'file_change':
      return `${started ? 'editing' : 'edited'} ${short((item.changes ?? []).map((c: any) => c.path).join(', '))}\n`
    case 'mcp_tool_call':
      return `mcp ${short(item.server)}/${short(item.tool)}${started ? ' (running)' : ''}\n`
    case 'web_search':
      return `search ${short(item.query)}\n`
    default:
      return ''
  }
}

export const codexExec: WorkerTransport = {
  schemaFlag: '--output-schema',
  command({ bin, model, effort, args, thread, managedWorktree, prompt }) {
    const shared = [
      '--json',
      '--skip-git-repo-check',
      ...(model ? ['-m', model] : []),
      ...(effort && WIRE_EFFORTS.has(effort) ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    ]
    const argv = thread
      ? [bin, 'exec', 'resume', ...shared, ...args, thread, '-']
      : [bin, 'exec', ...shared, ...args, ...(managedWorktree ? ['--worktree'] : []), '-']
    return { argv, input: prompt }
  },
  async event(ev, line, stream) {
    const { run, onThread, record } = stream
    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
      run.thread = ev.thread_id
      // Save before reading or yielding the next event: an abort can come at
      // any yield, including the very first command's start.
      await onThread(ev.thread_id)
      await record(`thread.started ${ev.thread_id}`, true)
    } else if (ev.type === 'item.started' || ev.type === 'item.completed') {
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') run.answer = ev.item.text ?? ''
      const progress = progressOf(ev.item, ev.type === 'item.started')
      await record(`${ev.type} ${ev.item?.type ?? 'unknown'} ${progress}`)
      return progress
    } else if (ev.type === 'turn.completed' && ev.usage) {
      run.usage.input += ev.usage.input_tokens ?? 0
      run.usage.cached += ev.usage.cached_input_tokens ?? 0
      run.usage.output += ev.usage.output_tokens ?? 0
      await record(`turn.completed ${JSON.stringify(ev.usage)}`)
    } else if (ev.type === 'turn.failed' || ev.type === 'error') {
      stream.failed = true
      run.failure = (run.failure + `\n${ev.error?.message ?? ev.message ?? line}`).slice(-4000)
      await record(`${ev.type} ${short(run.failure, 2000)}`)
    }
    return ''
  },
}
