// Keep this module free of imports: scripts/check-cli-contract.sh loads it
// directly in Node, which cannot resolve the bridge's extensionless imports.
export const CLI_SUPPORT = {
  // 0.154.0 added exec --worktree and has the required app-server schema and exec flags.
  codex: { minimum: '0.154.0', tested: '0.177.3' },
  // The exact floor for the full stream and sandbox contract is unverified. See ADR 0008.
  agy: { minimum: '1.5.20', tested: '1.5.28' },
}

export function parseCliVersion(output: string) {
  // Ignore diagnostics that merely mention a version number.
  return output.match(/^[ \t]*(?:(?:codex(?:-cli)?|agy|antigravity(?:[- ]cli)?)[ \t]+)?v?(\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)(?=[ \t\r]*$|[ \t]+\()/im)?.[1]
}
