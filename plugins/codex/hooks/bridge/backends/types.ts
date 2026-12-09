export type Run = { answer: string; structuredOutput?: unknown; thread?: string; usage: { input: number; cached: number; output: number }; failure: string; stopped: boolean }

export type StreamContext = {
  run: Run
  failed: boolean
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
