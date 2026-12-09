export type Usage = { input: number; cached: number; output: number }
export type Run = { answer: string; structuredOutput?: unknown; thread?: string; usage: Usage; failure: string; stopped: boolean; fallback?: string }

export type StreamContext = {
  run: Run
  failed: boolean
  deniedActions?: string[]
  deniedGit?: boolean
  onThread: (thread: string) => Promise<void>
  record: (text: string, force?: boolean) => Promise<void>
}

type CommandOptions = {
  bin: string
  model?: string
  effort?: string
  args: string[]
  thread?: string
  managedWorktree: boolean
  prompt: string
}

export type WorkerTransport = {
  schemaFlag: string
  command: (options: CommandOptions) => { argv: string[]; input: string }
  event: (ev: any, line: string, stream: StreamContext) => Promise<string>
  probeVersion?: true
}

export type ConnectionOptions = Pick<CommandOptions, 'bin' | 'model' | 'effort' | 'thread'> & {
  agentId: string
  cwd?: string
  mode?: string
  schema?: string
  log?: string
  signal: AbortSignal
  onThread: StreamContext['onThread']
}

export type WorkerConnection = {
  turn: (prompt: string, note: string) => AsyncGenerator<string, Run>
  close: () => Promise<void>
}
