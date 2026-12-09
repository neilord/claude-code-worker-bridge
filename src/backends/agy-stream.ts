import { short } from '../text'
import type { WorkerTransport } from './types'

export const agyStream: WorkerTransport = {
  schemaFlag: '--json-schema',
  probeVersion: true,
  command({ bin, model, args, thread, prompt }) {
    const argv = [bin, '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      ...(model ? ['--model', model] : []), ...args, ...(thread ? ['--conversation', thread] : [])]
    const input = JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n'
    return { argv, input }
  },
  // Antigravity stream-json: init (conversation id), step_update (tool steps,
  // streamed text) and a final result carrying the whole answer and usage.
  async event(ev, _line, stream) {
    const { run, onThread, record } = stream
    if (ev.event === 'init' && typeof ev.init === 'object') {
      const id = ev.conversation_id
      if (typeof id === 'string') { run.thread = id; await onThread(id); await record(`init ${id}`, true) }
    } else if (ev.event === 'step_update') {
      const u = ev.step_update ?? {}
      if (typeof u.conversation_id === 'string' && !run.thread) { run.thread = u.conversation_id; await onThread(u.conversation_id) }
      if (u.step_type === 'tool') {
        const target = short(Object.values(u.tool_info?.parameters ?? {}).join(' '), 200)
        const progress = u.state === 'ACTIVE' ? `${u.tool_name} ${target} (running)\n`
          : u.state === 'ERROR' ? `${u.tool_name} ${target} (error: ${short(u.tool_info?.error?.message, 160)})\n`
          : u.state === 'DONE' ? `${u.tool_name} ${target}\n` : ''
        if (progress) await record(`tool ${progress}`)
        return progress
      }
    } else if (ev.event === 'result' && ev.result) {
      const r = ev.result
      run.structuredOutput = r.structured_output
      run.answer = r.response || (run.structuredOutput === undefined ? '' : JSON.stringify(run.structuredOutput))
      run.usage.input += r.usage?.input_tokens ?? 0
      run.usage.cached += r.usage?.cache_read_tokens ?? 0
      run.usage.output += (r.usage?.output_tokens ?? 0) + (r.usage?.thinking_tokens ?? 0)
      if (r.status && r.status !== 'SUCCESS') { stream.failed = true; run.failure += `\nstatus ${r.status}: ${short(r.error)}` }
      if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
        // Not a failure by itself if agy still produced an answer; it explains an empty answer.
        run.failure += `\nDenied actions: ${r.denied_actions.map((d: any) => d.display_name ?? d.action).join(', ')}`
      }
      await record(`result ${r.status ?? 'unknown'} ${JSON.stringify(run.usage)}`)
    }
    return ''
  },
}
