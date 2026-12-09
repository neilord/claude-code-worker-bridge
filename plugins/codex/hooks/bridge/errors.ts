import { label, type Backend } from './families'
import { short } from './text'

export const bridgeError = (backend: Backend, detail: unknown) =>
  `${label({ backend })} worker bridge failed: ${short(detail, 800)}`
export const hookError = (error: { kind: string; message?: string }) =>
  error.message ?? (error.kind === 'timeout' ? 'the hook exceeded its time budget' : 'the hook failed')
