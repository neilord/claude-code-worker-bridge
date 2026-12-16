import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Mode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type Authority = { cwd: string; mode: Mode; network: boolean; protectedPaths: string[] }

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function contains(root: string, path: string) {
  const child = relative(root, path)
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith('../'))
}

function readProfile(meta: Record<string, unknown>, cwd: string): Omit<Authority, 'cwd'> {
  const fallback = { mode: 'read-only' as const, network: false, protectedPaths: [] }
  const mode = object(meta['x-codex-turn-metadata']).sandbox_mode
  const profile = object(object(meta['codex/sandbox-state']).permissionProfile)
  // Codex 0.177.3 serializes its unsandboxed profile as "disabled".
  if (mode === 'danger-full-access' && (profile.type === 'disabled' || profile.type === 'unrestricted') &&
      profile.file_system === undefined && (profile.network === undefined || profile.network === 'enabled')) {
    return { mode, network: true, protectedPaths: [] }
  }
  const fs = object(profile.file_system)
  if (mode !== 'workspace-write' || profile.type !== 'managed' || fs.type !== 'restricted' ||
      !Array.isArray(fs.entries) || (profile.network !== 'enabled' && profile.network !== 'restricted')) return fallback

  const writable: string[] = []
  const readonly: string[] = []
  for (const raw of fs.entries) {
    const entry = object(raw)
    if (entry.access !== 'read' && entry.access !== 'write') return fallback
    const path = object(entry.path)
    if (path.type === 'special') {
      const kind = object(path.value).kind
      // The supported profile grants root reads and optional temp writes.
      if (kind === 'root' && entry.access === 'read') continue
      if ((kind === 'slash_tmp' || kind === 'tmpdir') && entry.access === 'write') continue
      return fallback
    }
    if (path.type !== 'path' || typeof path.path !== 'string' || !isAbsolute(path.path) || path.path.includes('\0')) return fallback
    const target = resolve(path.path)
    if (entry.access === 'write') writable.push(target)
    else readonly.push(target)
  }
  if (!writable.some(root => contains(root, cwd)) ||
      readonly.some(path => contains(path, cwd)) ||
      readonly.some(path => writable.some(root => contains(path, root)))) return fallback
  return { mode, network: profile.network === 'enabled', protectedPaths: readonly.filter(path => contains(cwd, path)) }
}

export function authority(metadata: unknown, previous?: Authority): Authority {
  const meta = object(metadata)
  const url = object(meta['codex/sandbox-state']).sandboxCwd
  let cwd: string
  if (url === undefined) {
    cwd = previous?.cwd ?? process.cwd()
    if (readProfile(meta, cwd).mode !== 'read-only') throw new Error('Writable workers require sandboxCwd from Codex.')
    return { cwd, mode: 'read-only', network: false, protectedPaths: previous?.protectedPaths ?? [] }
  }
  try {
    if (typeof url !== 'string') throw new Error()
    cwd = fileURLToPath(url)
    if (cwd.includes('\0')) throw new Error()
  } catch {
    throw new Error('Codex sandboxCwd must be a valid local file URL.')
  }
  const current = readProfile(meta, cwd)
  if (!previous) return { cwd, ...current }
  if (previous.cwd !== cwd) throw new Error('Resume this worker from the original Codex working directory.')
  const modes: Mode[] = ['read-only', 'workspace-write', 'danger-full-access']
  return {
    cwd,
    mode: modes[Math.min(modes.indexOf(current.mode), modes.indexOf(previous.mode))]!,
    network: current.network && previous.network,
    protectedPaths: [...new Set([...previous.protectedPaths, ...current.protectedPaths])],
  }
}

export function claudePolicy(policy: Authority, forceReadOnly: boolean) {
  const readOnly = forceReadOnly || policy.mode === 'read-only'
  const bypass = !readOnly && policy.mode === 'danger-full-access'
  const mode = readOnly ? 'plan' : bypass ? 'bypassPermissions' : 'acceptEdits'
  const settings: Record<string, unknown> = {
    enabledPlugins: {
      'codex@worker-bridge': false,
      'agy@worker-bridge': false,
      'worker-bridge@worker-bridge': false,
    },
  }
  const args = ['--permission-mode', mode, '--permission-prompts', 'none']
  if (!bypass) {
    // Keep provider auth while excluding sources that could grant tools or shell access.
    args.push('--setting-sources', '', '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}')
    if (readOnly) args.push('--tools', 'Read,Glob,Grep')
    else {
      args.push('--restricted', '--tools', 'Read,Glob,Grep,Edit,Write,Bash')
      settings.sandbox = {
        enabled: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        failIfUnavailable: true,
        filesystem: { denyWrite: policy.protectedPaths },
        ...(policy.network ? {} : {
          network: { strictAllowlist: true, allowedDomains: [], deniedDomains: ['*'] },
        }),
      }
      settings.permissions = { deny: policy.protectedPaths.flatMap(path => [`Edit(/${path})`, `Edit(/${path}/**)`]) }
    }
  }
  return { mode, args: [...args, '--settings', JSON.stringify(settings)] }
}
