import { registerBridge } from './bridge'
import type { Register } from 'claude-code'

export const register: Register = (on, options) => registerBridge(on, 'codex', options)
