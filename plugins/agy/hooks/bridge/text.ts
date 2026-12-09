// Harness text the engine adds to a subagent's conversation (reminders,
// hand-back nudges): meant for a Claude loop, never forwarded to Codex.
const HARNESS = /<system-reminder>[\s\S]*?<\/system-reminder>|^\[(?:handback-[^\]]*|structured-output-enforce)\].*$/gm
export const cleanMessage = (text: string) => text.replace(HARNESS, '').trim()
  .replace(/\n*\s*Address this before completing your current task\.?\s*$/i, '')
  .replace(/^(?:the\s+coordinator|(?:the|a)\s+peer(?:\s+session)?|the\s+[^\n]+?agent)\s+sent\s+(?:you\s+)?a\s+message\s+while\s+you\s+were\s+working\s*:\s*/i, '').trim()

export function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {}
  return undefined
}

// Progress is bounded even when a command or message contains megabytes.
export const short = (text: unknown, limit = 400) => {
  const clean = String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

export const followUpAnswer = (prompt: string, answer: string) =>
  `\n\n---\n\n**Follow-up:** ${short(prompt, 300)}\n\n${answer}`
