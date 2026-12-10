import type { PluginOptions, Register, ToolCallResult } from 'claude-code'
import { AGY_QUEUED } from './backends/agy-stream'
import { STEER_UNCONFIRMED } from './backends/codex-app-server'
import { bridgeError, hookError } from './errors'
import { agentRegistrations, backendOf, resetCliCache, resolveModel, type Backend } from './families'
import { registerGate, type GateSession } from './gate'
import { GUIDE_HANDOFF, renderGuide, type GuideContribution } from './guide'
import { AGY_READ_ONLY_ERROR, readOnly } from './permissions'
import { stopActiveRuns } from './process'
import { schemaObject, workerPrompt } from './schema'
import { agents, closing, enqueue, messageWakes, pending, remember, spawning, type CodexAgent } from './state'
import { registerStep } from './step'
import { jsonObject } from './text'
import { checkHealth, reportHealth } from './health'

export { progressOf } from './backends/codex-exec'
export type { Run } from './backends/types'
export { agentRegistrations } from './families'
export { runCodex, stopActiveRuns } from './process'

// Codex as native subagents. Each `codex:<family>` agent type is an ordinary
// Claude Code subagent (background by default, tasks pane, SendMessage,
// TaskStop, worktree isolation), but its model turns never reach the
// Anthropic API: the turn.step hook answers each one by running the Codex
// CLI, so the work happens in the Codex harness on OpenAI models.
export function registerBridge(on: Parameters<Register>[0], selected: Backend, options: PluginOptions) {
  const registrations = agentRegistrations(selected, options)
  const enabled = new Map(registrations.map(r => [`${selected}:${r.name}`, r.name]))
  const cliPath = options.cliPath
  const gateSessions = new Map<string, GateSession>()
  registerGate(on, selected, options.reviewGate, registrations.map(r => r.name), cliPath, gateSessions)
  // Keep ownership established by the engine even if loading the state fails.
  const discovered = new Map<string, string>()
  const knownFamily = (id: string) => {
    const agent = agents.get(id)
    return agent && backendOf(agent) === selected ? agent.family : discovered.get(id)
  }
  const guidance: GuideContribution = {
    routing: registrations.map(r => `- \`${selected}:${r.name}\` — ${r.description}`).join('\n'),
    path: typeof options.guidePath === 'string' ? options.guidePath : undefined,
  }
  const sent = selected === 'agy' ? AGY_QUEUED : 'Steered the running Codex turn.'
  const unconfirmed = selected === 'agy' ? 'Antigravity inbox delivery is uncertain.' : STEER_UNCONFIRMED

  on('session.receive', async ($, e, next) => {
    if (e.agentId && messageWakes.has(e.agentId) && knownFamily(e.agentId)) {
      const delivery = await enqueue($, e.agentId, e.text, undefined, next)
      if (delivery) return { consumed: delivery === 'sent' ? sent
        : delivery === 'unconfirmed' ? unconfirmed : 'Queued in the running worker inbox.' }
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  // The engine records a message sent to a running agent as a meta row the
  // transcript reads leave out, and session.receive does not fire for an
  // in-process agent; the SendMessage call itself is the reliable sighting.
  // An idle agent needs none of this: its resume carries the message.
  on('tool.call', { tool: 'SendMessage' }, async ($, e, next): Promise<ToolCallResult> => {
    const to = typeof e.to === 'string' ? e.to.replace(/\s*\[[^\]]*\]\s*$/, '').trim() : ''
    if (!to || typeof e.message !== 'string') return next(e)
    let id = to
    if (!messageWakes.has(to) || !knownFamily(to)) {
      const agents = await $.agent.list()
      const target = agents.find(agent => agent.id === to) ?? agents.find(agent => agent.name === to)
      // Core can accept messages before the child installs its wake handler.
      if (!target || target.status !== 'running' || !enabled.has(target.type)) return next(e)
      id = target.id
    }
    // Letting core queue this delivery as well would restart the agent after
    // the bridge has already forwarded it to the worker.
    const delivery = await enqueue($, id, e.message, e.tool_use_id, next)
    if (!delivery) return next(e)
    const message = delivery === 'sent' ? sent
      : delivery === 'unconfirmed' ? unconfirmed
      : delivery === 'handled' ? 'Message already delivered.' : 'Message queued in the running worker inbox.'
    return { result: { success: true, message } }
  }).catch(($, e, next) => next(e))
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    // Core aborts the worker's step and native stream together. Let live
    // transports persist their interrupted state or release the input file.
    if (typeof e.task_id === 'string' && knownFamily(e.task_id)) {
      closing.add(e.task_id)
      await messageWakes.get(e.task_id)?.interrupt?.()
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  on('session.end', async ($, e, next) => {
    gateSessions.delete(e.sessionId)
    await stopActiveRuns()
    return next(e)
  })

  on('tool.describe', { tool: 'Agent' }, async ($, e, next) => {
    // The bundled modules run independently. The outer hook collects the inner
    // hook's contribution and renders once. The handoff stays inside dispatch.
    const nested = e.description.endsWith(GUIDE_HANDOFF)
    const described = await next({ ...e, description: nested ? e.description.slice(0, -GUIDE_HANDOFF.length) : e.description + GUIDE_HANDOFF })
    if (nested) return { ...described, description: `${described.description}${GUIDE_HANDOFF}${JSON.stringify(guidance)}${GUIDE_HANDOFF}` }

    const parts = described.description.split(GUIDE_HANDOFF)
    let peer: GuideContribution | undefined
    if (parts.length === 3) {
      // Another description hook can alter or remove the handoff.
      const parsed = jsonObject(parts[1]!)
      if (typeof parsed?.routing === 'string' && (parsed.path === undefined || typeof parsed.path === 'string')) {
        peer = { routing: parsed.routing, path: parsed.path }
        parts.splice(1, 1)
      }
    }
    const contributions = !peer ? [guidance] : selected === 'codex' ? [guidance, peer] : [peer, guidance]
    return { ...described, description: `${parts.join('')}\n\n${await renderGuide($, contributions)}` }
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    // Parent and workers share the cache until the next session starts.
    resetCliCache()
    const started = await next(e)
    // Fire and forget: a slow CLI probe must never delay session start.
    void checkHealth($, selected, { cliPath }).then(report => reportHealth($, report)).catch(() => undefined)
    for (const r of registrations) await $.agent.register(r)
    return started
  })

  // Observe inputs the spawn event can omit. Auto mode has already reviewed
  // the Agent call, so pass all its arguments through unchanged.
  on('tool.call', { tool: 'Agent' }, async ($, e, next): Promise<ToolCallResult> => {
    if (typeof e.subagent_type !== 'string' || !enabled.has(e.subagent_type) || !e.tool_use_id) return next(e)
    const worktree = e.isolation === 'worktree'
    pending.set(e.tool_use_id, { effort: typeof e.effort === 'string' ? e.effort : undefined, worktree })
    try {
      return await next(e)
    } finally {
      pending.delete(e.tool_use_id)
    }
  }).catch(($, e, next) => !next.called && typeof e.subagent_type === 'string' && enabled.has(e.subagent_type)
    ? { deny: bridgeError(selected, hookError(next.error)) } : next(e))

  on('agent.spawn', async ($, e, next) => {
    const family = enabled.get(e.subagentType)
    if (!family) return next(e)
    const backend = selected
    // SendMessage to a completed agent starts a new engine turn with the
    // same agent id. Its spawn notification must leave the worker state intact.
    if ('resume' in e && schemaObject(e.resume) && typeof e.resume.agentId === 'string') {
      discovered.set(e.resume.agentId, family)
      return next(e)
    }
    if (backend === 'agy' && readOnly(e.permissionMode)) return { deny: AGY_READ_ONLY_ERROR }
    // Workflow metadata can arrive before the generated hook declarations
    // include it. Some hosts expose isolation only through the step directory.
    const workflow = 'workflow' in e && Boolean(e.workflow)
    const { review, outputSchema, originalSchema } = workerPrompt(backend, e.prompt)
    const withheld = workflow && /^\(withheld:/.test(e.prompt)
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    spawning.add(ready)
    try {
      // Resolve before starting the loop, then persist its settings before
      // releasing its first step. The reported model remains Codex's model.
      const asked = pending.get(e.tool_use_id)
      const model = await resolveModel($, family, backend, asked?.effort, undefined, cliPath)
      const workflowSpawnCwd = workflow ? await $.session.cwd() : undefined
      const cwd = e.cwd ?? workflowSpawnCwd ?? await $.session.cwd()
      const spawned = await next(e)
      if (!spawned.agentId) return spawned
      const agent: CodexAgent = {
        backend,
        family,
        effort: asked?.effort,
        permissionMode: e.permissionMode,
        worktree: workflow && 'isolation' in e && e.isolation === 'worktree',
        agentToolWorktree: !workflow && (asked?.worktree || ('isolation' in e && e.isolation === 'worktree')),
        cwd,
        spawnModel: model,
        initialPrompt: withheld ? undefined : e.prompt,
        review,
        ...(workflow ? { workflow: true, workflowSpawnCwd, outputSchema, originalSchema } : {}),
      }
      try {
        await remember($, spawned.agentId, agent)
      } catch (error) {
        agent.spawnError = bridgeError(selected, error)
        throw error
      }
      return model ? { ...spawned, model } : spawned
    } finally {
      spawning.delete(ready)
      release()
    }
  }).catch(($, e, next) => !next.called && enabled.has(e.subagentType)
    ? { deny: bridgeError(selected, hookError(next.error)) } : next(e))

  registerStep(on, selected, enabled, discovered, knownFamily, options.codexBackend, cliPath)
}
