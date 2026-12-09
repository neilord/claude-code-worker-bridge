import { registerBridge } from '../plugins/agy/hooks/bridge'
import type { Register } from 'claude-code'

export const register: Register = on => registerBridge(on, 'codex')
