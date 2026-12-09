import type { Backend } from '../families'
import { agyStream } from './agy-stream'
import { codexExec } from './codex-exec'
import type { WorkerTransport } from './types'

export const transports: Record<Backend, WorkerTransport> = {
  codex: codexExec,
  agy: agyStream,
}
