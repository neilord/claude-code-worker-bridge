type Family = { fallback: string; description: string; optIn?: true; claude?: true }

// Antigravity CLI (`agy`) workers. A family is a Gemini 4 tier; the model slug is
// `gemini-4-<family>-<effort>`, picked from `agy models` on every run.
export const AGY_FAMILIES: Record<string, Family> = {
  neon: {
    fallback: 'gemini-4-neon',
    description: 'Top Gemini model for an independent view, especially reviewing Codex or Claude work. Use when Codex is rate-limited. Antigravity budget, low–xhigh effort.',
  },
  carbon: {
    fallback: 'gemini-4-carbon',
    description: 'Balanced Gemini for routine work. Antigravity budget, low–high effort.',
    optIn: true,
  },
  hydrogen: {
    fallback: 'gemini-4-hydrogen',
    description: 'Fast Gemini lookups and mechanical edits. Antigravity budget, low–xhigh effort.',
    optIn: true,
  },
  // Claude models served through Antigravity: newest listed version, low/medium/high only.
  sonnet: {
    claude: true,
    fallback: 'claude-sonnet-5-5',
    description: 'Claude Sonnet for UI, frontend, and general work. Antigravity budget, low–high effort.',
    optIn: true,
  },
  opus: {
    claude: true,
    fallback: 'claude-opus-5-5',
    description: 'Claude Opus for architecture, subtle bugs, and critical review when Claude usage is tight. Antigravity budget, low–high effort.',
  },
}

export function parseAgyCatalog(output: string) {
  return output.split('\n').map(line => line.trim().split(/\s/)[0] ?? '').filter(Boolean)
}

function newerVersion(candidate: number[], current: number[]) {
  for (let i = 0; i < Math.max(candidate.length, current.length); i++) {
    const difference = (candidate[i] ?? 0) - (current[i] ?? 0)
    if (difference) return difference > 0
  }
  return false
}

export function selectAgyModel(family: string, all: string[], effort?: string) {
  const config = AGY_FAMILIES[family]!
  let prefix = config.fallback
  if (config.claude) {
    // Pick the newest catalog version, using the fallback only if none are listed.
    const pattern = new RegExp(`^(claude-${family}-(\\d+(?:-\\d+)*))-(?:low|medium|high)$`)
    const listed = new Map<string, number[]>()
    for (const slug of all) {
      const match = pattern.exec(slug)
      if (match) listed.set(match[1]!, match[2]!.split('-').map(Number))
    }
    let best = listed.get(prefix)
    for (const [name, version] of listed) {
      if (!best || newerVersion(version, best)) {
        prefix = name
        best = version
      }
    }
  }
  const slugs = all.filter(m => m.startsWith(`${prefix}-`))
  // Gemini has an xhigh variant (`max` maps to it); Claude stops at high.
  const top = config.claude ? 'high' : 'xhigh'
  const want = effort === 'max' || effort === 'xhigh' ? top : effort ?? 'high'
  const requested = `${prefix}-${want}`
  if (slugs.includes(requested)) return requested
  return slugs.find(slug => slug.endsWith('-high')) ?? slugs[0] ?? requested
}

type AgyRules = { deny?: string[]; ask?: string[] }

export function agyPermissionArgs(mode: 'default' | 'auto' | 'bypassPermissions', rules?: AgyRules, extraDeny: string[] = []): string[] {
  if (mode === 'bypassPermissions') return ['--dangerously-skip-permissions', '--settings', '{"enableTerminalSandbox":false}']
  // A command allow rule can also approve a host command. Only auto-approve
  // commands through the sandbox policy, with no session command grants.
  const network = mode === 'auto'
  const deny = ['unsandboxed(*)', ...(network ? [] : ['read_url(*)']), ...extraDeny]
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
