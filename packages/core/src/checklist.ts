import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { constants } from 'node:os'

const require = createRequire(import.meta.url)
const CHECKLIST_MODULE = '@nodesource/checklist/checklist.mjs'
const CHECKLIST_UNAVAILABLE = 'CHECKLIST_UNAVAILABLE'
const CHECKLIST_START_FAILED = 'CHECKLIST_START_FAILED'
const UNAVAILABLE_EXIT_CODE = 3

/** The absolute path to the pinned checklist CLI. Throws when the package is not installed. */
export function resolveChecklistPath (): string {
  return require.resolve(CHECKLIST_MODULE)
}

function unavailableMessage (err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err)
  return `Could not resolve ${CHECKLIST_MODULE}: ${detail}`
}

function printError (code: string, message: string): void {
  process.stderr.write(JSON.stringify({
    error: {
      code,
      message,
    },
  }, null, 2) + '\n')
}

/**
 * The exit code to pass on for a finished child: its own code, or 128 + the signal's number when
 * a signal killed it, as a shell reports it (143 for SIGTERM).
 */
export function childExitCode (code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  const number = signal === null ? undefined : constants.signals[signal]
  return number === undefined ? 1 : 128 + number
}

/**
 * Run the pinned checklist CLI with the caller's arguments. Its stdout, stderr, `--out` files
 * and exit code pass through unchanged; the plugin adds no credentials or output of its own.
 * The plugin reports two failures itself, both with exit code 3 (the checklist's own
 * internal-error code): CHECKLIST_UNAVAILABLE when the package isn't installed, and
 * CHECKLIST_START_FAILED when it is but the process couldn't start. A run killed by a signal
 * exits 128 + the signal's number, as a shell reports it, so it can't be mistaken for the
 * module's own exit 1 (input rejected).
 */
export async function runChecklist (args: string[]): Promise<number> {
  let checklistPath: string
  try {
    checklistPath = resolveChecklistPath()
  } catch (err) {
    printError(CHECKLIST_UNAVAILABLE, unavailableMessage(err))
    return UNAVAILABLE_EXIT_CODE
  }

  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [checklistPath, ...args], { stdio: 'inherit' })

    child.once('error', (err) => {
      const detail = err instanceof Error ? err.message : String(err)
      printError(CHECKLIST_START_FAILED, `Could not start ${checklistPath}: ${detail}`)
      resolve(UNAVAILABLE_EXIT_CODE)
    })

    child.once('exit', (code, signal) => {
      resolve(childExitCode(code, signal))
    })
  })
}
