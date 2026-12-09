import type { EngineInterface } from 'claude-code'
import { hasWorkerHeader } from './schema'
import { readInbox, withInbox } from './state'
import { cleanMessage } from './text'

const STRUCTURED_NUDGE = '[structured-output-enforce]'
// Receive may carry the engine's running-agent wrapper, or just the body.
const QUEUED = /sent (?:you )?a message while you were working:\s*\n?([\s\S]*?)(?=<\/system-reminder>|$)/gi

// What the subagent was told since it last answered (the Agent prompt on the
// first step, a SendMessage on a later one), and whether this session wants
// the report through SubagentHandback rather than as plain text. The rows
// leave out meta messages (reminders, hand-back nudges), which keeps them out
// of Codex's input but hides the hand-back request too; the API form may hide
// it as well (reminders promoted to system turns), so the tool's presence also
// counts. `signals` names what was seen, for the bridge log.
export async function newInput(
  $: EngineInterface,
  agentId: string,
  turnId: string,
  initialPrompt?: string,
  workflow?: boolean,
) {
  const signals: string[] = []
  const rows = await $.session.messages({ agentId }).catch(error => {
    if (!workflow) throw error
    return undefined
  })
  // Workflow agents can live outside the session transcript lookup. Their
  // spawn prompt is still sufficient for the initial step.
  const visible = Array.isArray(rows) ? rows : []
  if (visible.some(r => r.role === 'user' && r.text.includes('SubagentHandback('))) signals.push('rows')
  const api = await $.session.messages({ agentId, as: 'api' }).catch(() => undefined)
  const transcriptHidden = !Array.isArray(rows) && !Array.isArray(api)
  if (
    Array.isArray(api) &&
    api.some(
      m =>
        m.role === 'user' &&
        m.content.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.includes('SubagentHandback(')),
    )
  )
    signals.push('api')
  const tools = await $.tool.list().catch(() => [])
  if (tools.some(t => t.name === 'SubagentHandback')) signals.push('tool')
  const tail: string[] = []
  for (let i = visible.length - 1; i >= 0 && visible[i]!.role === 'user'; i--) tail.unshift(visible[i]!.text)
  const trailing = (initialPrompt && (workflow || hasWorkerHeader(initialPrompt)) && initialPrompt)
    || tail.map(cleanMessage).filter(Boolean).join('\n\n') || initialPrompt || ''
  // A message delivered mid-run is a meta row the rows form leaves out; the
  // API form may carry it after the last answer as an extra delivery channel.
  const start = Array.isArray(api) ? api.findLastIndex(m => m.role === 'assistant') + 1 : 0
  const since = Array.isArray(api) ? api.slice(start) : []
  const texts = since.flatMap(m => m.role === 'user' ? m.content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text as string) : [])
  const structuredNudge = texts.some(text => text.startsWith(STRUCTURED_NUDGE))
    || visible.some(row => row.role === 'user' && row.text.startsWith(STRUCTURED_NUDGE))
  const queued = since.flatMap((row, i) => row.role === 'user' ? row.content.flatMap((block, j) =>
    block.type === 'text' && typeof block.text === 'string'
      ? [...block.text.matchAll(QUEUED)].map((match, k) => ({
          id: `${start + i}:${j}:${k}`, text: cleanMessage(match[1] ?? ''),
        }))
      : []) : [])
  return withInbox(agentId, async () => {
    const inbox = await readInbox($, agentId)
    const transcript = new Set(inbox.turnId === turnId ? inbox.transcript : [])
    const messages = inbox.pending.map(entry => entry.text)
    for (const entry of queued) {
      if (!entry.text || transcript.has(entry.id)) continue
      transcript.add(entry.id)
      messages.push(entry.text)
    }
    if (inbox.pending.length || queued.length || inbox.turnId !== turnId)
      await $.store.set(`inbox:${agentId}`, {
        pending: [], turnId, transcript: [...transcript],
        toolIds: inbox.turnId === turnId ? inbox.toolIds : inbox.pending.flatMap(entry => entry.toolId ? [entry.toolId] : []),
      })
    return {
      // The brief's first line controls the invocation even if a message was queued first.
      text: (hasWorkerHeader(trailing) ? [trailing, ...messages] : [...messages, trailing]).filter(Boolean).join('\n\n'),
      structuredNudge, signals, transcriptHidden,
    }
  })
}
