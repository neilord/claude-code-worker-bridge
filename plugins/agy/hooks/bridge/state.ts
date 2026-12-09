import type { EngineInterface, NextBudget } from 'claude-code'
import { backendOf, type Backend } from './families'
import type { Review, Schema } from './schema'
import { cleanMessage } from './text'

export type CodexAgent = {
  backend?: Backend
  family: string
  effort?: string
  permissionMode?: string
  worktree?: boolean
  cwd?: string
  spawnModel?: string
  initialPrompt?: string
  review?: Review
  workflow?: true
  workflowSpawnCwd?: string
  agentToolWorktree?: boolean
  outputSchema?: string
  originalSchema?: Schema
  spawnError?: string
  thread?: string
  answer?: string
  structuredAnswer?: Record<string, unknown>
  retryPrompt?: string
  schemaAttempt?: { turnId: string; answer: string; confirmed: boolean }
  // The bridge-managed worktree, its repository and starting commit.
  worktreePath?: string
  repo?: string
  base?: string
  manualWorktree?: boolean
  engineWorktree?: string
}

// agentId -> its Codex settings and thread. Mirrored in $.store so a module
// reload or a resumed session can still continue a Codex thread.
export const agents = new Map<string, CodexAgent>()
// Agent tool_use_id -> what the call asked for, until agent.spawn names the id.
export const pending = new Map<string, { effort?: string; worktree: boolean }>()
// Core starts the loop before agent.spawn returns. Its first step must wait
// for the spawn hook to save settings, rather than inventing a bare agent.
export const spawning = new Set<Promise<void>>()
// Store owns the inbox; these locks only serialize concurrent read/modify/write.
const inboxLocks = new Map<string, Promise<unknown>>()
export const messageWakes = new Map<string, {
  queued: () => void
  send?: (text: string, hasPending: boolean, remainingMs: number, toolId?: string) => Promise<boolean | 'unconfirmed'>
  interrupt?: () => Promise<void>
}>()
export const closing = new Set<string>()
export type Delivery = { text: string; toolId?: string }
type Inbox = {
  pending: Delivery[]
  turnId?: string
  transcript: string[]
  toolIds?: string[]
}

export async function readInbox($: EngineInterface, agentId: string): Promise<Inbox> {
  const state = await $.store.get(`inbox:${agentId}`) as Inbox | string[] | undefined
  if (state && !Array.isArray(state)) return state
  return { pending: (state ?? []).map(text => ({ text: cleanMessage(text) })), transcript: [] }
}

export async function withInbox<T>(agentId: string, action: () => Promise<T>): Promise<T> {
  const previous = inboxLocks.get(agentId) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(action)
  inboxLocks.set(agentId, current)
  try { return await current }
  finally { if (inboxLocks.get(agentId) === current) inboxLocks.delete(agentId) }
}

export async function enqueue(
  $: EngineInterface, agentId: string, message: string, toolId?: string,
  limits?: { budget: NextBudget; signal: AbortSignal },
) {
  const text = cleanMessage(message)
  const deadline = limits ? await $.clock.now() + limits.budget.remainingMs : Infinity
  return withInbox(agentId, async () => {
    if (closing.has(agentId) || limits?.signal.aborted) return false
    if (!text) return 'queued'
    const inbox = await readInbox($, agentId)
    if (toolId && inbox.toolIds?.includes(toolId))
      return inbox.pending.some(entry => entry.toolId === toolId) ? 'queued' : 'handled'
    const wake = messageWakes.get(agentId)
    const toolIds = toolId ? [...(inbox.toolIds ?? []), toolId] : inbox.toolIds
    if (closing.has(agentId) || limits?.signal.aborted) return false
    // Reserve the tool ID before forwarding. Once the CLI accepts it, a failed
    // store write must not send a duplicate through Claude Code.
    if (toolId && wake?.send) await $.store.set(`inbox:${agentId}`, { ...inbox, toolIds })
    if (wake?.send) {
      // Engine budget excludes some $ calls. The wall-clock deadline also
      // accounts for time spent behind earlier deliveries in the inbox lock.
      const remainingMs = limits ? Math.min(limits.budget.remainingMs, deadline - await $.clock.now()) : Infinity
      const sent = await wake.send(text, inbox.pending.length > 0, remainingMs, toolId)
      if (sent) return sent === 'unconfirmed' ? sent : 'sent'
    }
    try {
      await $.store.set(`inbox:${agentId}`, { ...inbox, toolIds, pending: [...inbox.pending, { text, toolId }] })
    } catch (error) {
      if (toolId && wake?.send)
        await $.store.set(`inbox:${agentId}`, inbox).catch(() => undefined)
      throw error
    }
    messageWakes.get(agentId)?.queued()
    return 'queued'
  })
}

export async function prependInbox($: EngineInterface, agentId: string, pending: Delivery[]) {
  await withInbox(agentId, async () => {
    const inbox = await readInbox($, agentId)
    await $.store.set(`inbox:${agentId}`, { ...inbox, pending: [...pending, ...inbox.pending] })
  })
}

export async function drainInbox($: EngineInterface, agentId: string): Promise<string[]> {
  return withInbox(agentId, async () => {
    if (closing.has(agentId)) return []
    const inbox = await readInbox($, agentId)
    if (closing.has(agentId)) return []
    const follow = inbox.pending.map(entry => entry.text).filter(Boolean)
    if (inbox.pending.length) await $.store.set(`inbox:${agentId}`, { ...inbox, pending: [] })
    // Coordinate the final empty check and core delivery with enqueue.
    if (!follow.length) closing.add(agentId)
    return follow
  })
}

export async function flushInbox(
  $: EngineInterface,
  agentId: string,
  signal: AbortSignal,
  ready: () => boolean,
  send?: (text: string) => Promise<void>,
): Promise<boolean> {
  return withInbox(agentId, async () => {
    // A concurrent SendMessage can add a turn before we acquire the lock.
    if (signal.aborted || closing.has(agentId) || !ready()) return false
    if (!send) {
      closing.add(agentId)
      return true
    }
    const inbox = await readInbox($, agentId)
    if (signal.aborted || closing.has(agentId)) return false
    if (!inbox.pending.length) {
      closing.add(agentId)
      return true
    }
    await $.store.set(`inbox:${agentId}`, { ...inbox, pending: [] })
    let remaining = 0
    try {
      for (const { text } of inbox.pending) {
        if (signal.aborted) break
        remaining++
        if (text) await send(text)
      }
    } finally {
      // A write can fail after reaching the file. Preserve only unattempted lines.
      if (remaining < inbox.pending.length)
        await $.store.set(`inbox:${agentId}`, { ...inbox, pending: inbox.pending.slice(remaining) })
    }
    return false
  })
}

export async function lookup($: EngineInterface, agentId: string, backend: Backend, family: string): Promise<CodexAgent> {
  const known = agents.get(agentId)
  if (known && backendOf(known) === backend && known.family === family) return known
  const stored = (await $.store.get(`agent:${agentId}`)) as CodexAgent | undefined
  if (stored && backendOf(stored) === backend && stored.family === family) {
    agents.set(agentId, stored)
    return stored
  }
  const fresh: CodexAgent = { backend, family, cwd: await $.session.cwd().catch(() => undefined) }
  agents.set(agentId, fresh)
  return fresh
}

export async function remember($: EngineInterface, agentId: string, agent: CodexAgent) {
  agents.set(agentId, agent)
  await $.store.set(`agent:${agentId}`, agent)
}
