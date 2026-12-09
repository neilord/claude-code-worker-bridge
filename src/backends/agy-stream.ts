import { short } from '../text'
import type { WorkerTransport } from './types'

export const AGY_QUEUED = 'Queued for the next Antigravity turn in the same session.'
export const AGY_EXIT = 'worker-bridge agy exit '
export const AGY_EOF = 'worker-bridge agy eof'
const PIPELINE = [
  // The sentinel closes agy's stdin. The bridge reaps the idle tail after agy exits.
  `/usr/bin/tail -n +1 -f "$1" | /usr/bin/awk '$0 == "${AGY_EOF}" { exit } { print; fflush() }' | {`,
  'shift',
  '(exec "$@")',
  // Report agy's exit even if the shell is still waiting for tail.
  `printf "\\n${AGY_EXIT}%s\\n" "$?"`,
  '}',
].join('\n')

export const agyInboxCommand = (path: string, argv: string[]) =>
  ['/bin/sh', '-c', PIPELINE, 'worker-bridge-agy', path, ...argv]

export const agyUserLine = (text: string) =>
  JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n'

export const agyStream: WorkerTransport = {
  schemaFlag: '--json-schema',
  probeVersion: true,
  command({ bin, model, args, thread, prompt }) {
    const argv = [bin, '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      ...(model ? ['--model', model] : []), ...args, ...(thread ? ['--conversation', thread] : [])]
    return { argv, input: agyUserLine(prompt) }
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
      // Each result reports cumulative usage for the agy process.
      run.usage.input = r.usage?.input_tokens ?? 0
      run.usage.cached = r.usage?.cache_read_tokens ?? 0
      run.usage.output = (r.usage?.output_tokens ?? 0) + (r.usage?.thinking_tokens ?? 0)
      if (r.status && r.status !== 'SUCCESS') { stream.failed = true; run.failure += `\nstatus ${r.status}: ${short(r.error)}` }
      if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
        // Not a failure by itself if agy still produced an answer; it explains an empty answer.
        const actions = r.denied_actions.map((d: any) => short(d.display_name ?? d.action))
        stream.deniedActions = [...(stream.deniedActions ?? []), ...actions].slice(-20)
        stream.deniedGit ||= r.denied_actions.some((d: any) => /\bgit\s/.test(`${d.display_name ?? ''} ${d.action ?? ''}`))
      }
      await record(`result ${r.status ?? 'unknown'} ${JSON.stringify(run.usage)}`)
    }
    return ''
  },
}
