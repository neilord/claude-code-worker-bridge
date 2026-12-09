import type { EngineInterface } from 'claude-code'

export const TAIL_INBOX = 'tail -n +1 -f "$1" | {'

export class InboxWriteError extends Error {}

export async function createTailInbox($: EngineInterface, parent: string | undefined, name: string, label: string, prefix = name) {
  if (!parent) throw new Error('No private worker bridge directory is available.')
  const created = await $.process.run(['sh', '-c', [
    'set -eu', 'umask 077', 'dir=$(mktemp -d "$1/$2.XXXXXXXX")',
    'trap \'rm -f "$dir/inbox"; rmdir "$dir"\' EXIT', 'trap \'exit 1\' HUP INT TERM',
    ': > "$dir/inbox"', 'printf "%s\\n" "$dir"', 'trap - EXIT',
  ].join('\n'), `worker-bridge-${name}-inbox`, parent, prefix])
  const dir = created.stdout.trim()
  if (created.exitCode !== 0 || !dir.startsWith(`${parent}/${prefix}.`))
    throw new Error(`Could not create the private ${label} inbox.`)
  const path = `${dir}/inbox`
  let writes = Promise.resolve()
  let closed = false
  let writeFailure: InboxWriteError | undefined
  return {
    path,
    append(line: string, deadlineMs = Infinity, check?: () => void) {
      const stdin = line.trimEnd() + '\n'
      const bytes = new TextEncoder().encode(stdin).length
      const timeoutMs = Math.min(2000 + Math.ceil(bytes / 1024) * 2, 600000, deadlineMs)
      const written = writes.then(async () => {
        check?.()
        if (writeFailure) throw writeFailure
        if (closed) throw new Error(`The ${label} inbox is closed.`)
        try {
          // Check the byte count even if cat saw EOF and exited successfully.
          const result = await $.process.run(['sh', '-c', [
            'set -eu', 'before=$(wc -c < "$1")', 'cat >> "$1"',
            'after=$(wc -c < "$1")', 'test "$((after - before))" -eq "$2"',
          ].join('\n'), `worker-bridge-${name}-write`, path, String(bytes)], { stdin, timeoutMs })
          if (result.exitCode !== 0) throw new Error('incomplete write')
        } catch {
          // Another append could join a truncated JSON line to its payload.
          writeFailure = new InboxWriteError(`Could not append to the ${label} inbox. The connection cannot accept further input.`)
          throw writeFailure
        }
      })
      writes = written.catch(() => undefined)
      return written
    },
    async remove(waitForWrites = true) {
      closed = true
      if (!waitForWrites) {
        // Removing the directory in one operation also handles an in-flight
        // append that opens the file just before shutdown.
        await $.process.run(['rm', '-rf', '--', dir]).catch(() => undefined)
        return
      }
      await writes
      await $.process.run(['rm', '-f', '--', path]).catch(() => undefined)
      await $.process.run(['rmdir', dir]).catch(() => undefined)
    },
  }
}
