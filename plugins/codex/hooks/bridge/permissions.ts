import type { EngineInterface } from 'claude-code'
import type { Backend } from './families'

export const readOnly = (mode?: string) => !['default', 'acceptEdits', 'auto', 'bypassPermissions'].includes(mode ?? '')
export const AGY_READ_ONLY_ERROR = 'Antigravity workers are unavailable in read-only permission modes. Use a Codex worker for this task.'

export function reviewPermissionMode(backend: Backend, mode?: string) {
  // Even an explicitly bypassed parent gets a sandboxed reviewer.
  return backend === 'codex' ? 'plan' : mode === 'bypassPermissions' ? 'default' : mode
}

export async function permissionArgs($: EngineInterface, backend: Backend, mode?: string): Promise<string[]> {
  if (backend === 'agy') {
    if (mode === 'bypassPermissions') return ['--dangerously-skip-permissions', '--settings', '{"enableTerminalSandbox":false}']
    // agy's plan prompt still permits artifact writes and defers to tool rules.
    if (readOnly(mode)) throw new Error(AGY_READ_ONLY_ERROR)
    // A command allow rule can also approve a host command. Only auto-approve
    // commands through the sandbox policy, with no session command grants.
    const network = mode === 'auto'
    const settingsPath = `${await $.env.get('HOME')}/.gemini/antigravity-cli/settings.json`
    const rules = await $.fs.exists(settingsPath) ? JSON.parse(await $.fs.read(settingsPath))?.permissions : undefined
    const deny = ['unsandboxed(*)', ...(network ? [] : ['read_url(*)'])]
    return ['--sandbox', '--mode', 'accept-edits', '--settings', JSON.stringify({
      toolPermission: 'proceed-in-sandbox',
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: network ? ['read_url(*)'] : [],
        deny: [...new Set([...deny, ...(Array.isArray(rules?.deny) ? rules.deny : [])])],
        ...(Array.isArray(rules?.ask) ? { ask: rules.ask } : {}),
      },
    })]
  }
  if (mode === 'bypassPermissions') return ['--dangerously-bypass-approvals-and-sandbox']
  return [
    '-c', 'approval_policy="never"',
    '-c', `sandbox_mode="${readOnly(mode) ? 'read-only' : 'workspace-write'}"`,
    ...(readOnly(mode) ? [
      '--ignore-user-config', '--ignore-rules', '-c', 'mcp_servers={}',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
      '--disable', 'browser_use', '--disable', 'browser_use_external', '--disable', 'in_app_browser',
      '--disable', 'image_generation', '--disable', 'skill_mcp_dependency_install',
      '-c', 'web_search="disabled"',
    ] : []),
    // Always explicit: the user's config.toml must not widen network access.
    ...(readOnly(mode) ? [] : ['-c', `sandbox_workspace_write.network_access=${mode === 'auto'}`]),
  ]
}
