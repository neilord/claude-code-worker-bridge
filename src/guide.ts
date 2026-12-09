import type { EngineInterface } from 'claude-code'

const GUIDE_HEADING = '## Choosing a worker'
const GUIDE_RULES = [
  'Verify with a different model family than the builder. Use SendMessage for follow-ups.',
  'First line `Worker review: standard|adversarial` requests read-only review (agy: edit ban) and findings JSON.',
  'First line `Worker output schema: {json}` enforces structured JSON on any worker call.',
].join('\n')
export const GUIDE_HANDOFF = '\n<!-- worker-bridge:guidance -->'
const MAX_GUIDE_BYTES = 32 * 1024
export type GuideContribution = { routing: string; path?: string }

export async function renderGuide($: EngineInterface, contributions: GuideContribution[]): Promise<string> {
  const home = await $.env.get('HOME').catch(() => undefined)
  const paths = contributions.flatMap(({ path }) => {
    const value = path?.trim()
    if (value?.startsWith('/')) return [value]
    if (value?.startsWith('~/') && home) return [`${home}/${value.slice(2)}`]
    return []
  })
  if (home) paths.push(`${home}/.config/worker-bridge/guide.md`)
  for (const path of new Set(paths)) {
    const stat = await $.fs.stat(path).catch(() => undefined)
    if (stat?.kind !== 'file' || stat.size === 0) continue
    if (stat.size > MAX_GUIDE_BYTES) break
    const custom = await $.fs.read(path).catch(() => undefined)
    if (!custom) continue
    // Check the returned text too in case the file changed after stat.
    if (custom.length > MAX_GUIDE_BYTES || encodeURI(custom).replace(/%[\dA-F]{2}/g, 'x').length > MAX_GUIDE_BYTES) break
    const text = custom.trim()
    if (!text) continue
    if (text.split('\n', 1)[0]?.trimEnd() === GUIDE_HEADING) return text
    return `${GUIDE_HEADING}\n\n${text}`
  }
  return `${GUIDE_HEADING}\n\n${contributions.map(c => c.routing).join('\n')}\n\n${GUIDE_RULES}`
}
