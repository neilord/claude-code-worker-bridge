import { registerBridge } from './bridge/index'
import type { Register } from 'claude-code'

export const register: Register = (on, options) => registerBridge(on, 'codex', options)
