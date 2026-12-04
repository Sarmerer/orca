import { dirname } from 'node:path'
import { runProcess } from '@orca/process-host'
import {
  throwIfSignalAborted,
  waitForPromiseWithSignal
} from '../../../shared/concurrency/abort-signal-reason'
import {
  WORKSPACE_SPACE_MAX_RETAINED_SCAN_BYTES,
  WORKSPACE_SPACE_MAX_SCANNED_ENTRIES
} from '../../../shared/workspace-disk-space/workspace-space-scan-budget'

export async function measureWindowsClaudeHistory(
  home: string,
  rules: {
    historyDirs: readonly string[]
    pendingSuffix: string
    asidePrefixes: readonly string[]
    promptHistory: string
    linkedPromptHistory: boolean
  },
  signal?: AbortSignal
): Promise<number> {
  const { probeBundledRustSidecarPath } =
    await import('../../ipc/filesystem/watcher-process/child-lifecycle/rust-sidecar-discovery')
  const program = await waitForPromiseWithSignal(probeBundledRustSidecarPath(), signal)
  throwIfSignalAborted(signal)
  if (!program) {
    throw new Error('The Windows history measurement helper is unavailable')
  }
  // Keep this account's scan slot until the child closes, even after a runner timeout.
  const closed = Promise.withResolvers<void>()
  const result = await runProcess({
    program,
    cwd: dirname(program),
    args: ['measure-claude-history'],
    input: JSON.stringify({
      home,
      ...rules,
      maxEntries: WORKSPACE_SPACE_MAX_SCANNED_ENTRIES,
      maxCursorBytes: WORKSPACE_SPACE_MAX_RETAINED_SCAN_BYTES
    }),
    maxOutputBytes: 1024,
    signal,
    onChildTerminated: closed.resolve
  }).finally(() => closed.promise)
  throwIfSignalAborted(signal)
  const raw = result.stdout.trim()
  const bytes = Number(raw)
  if (result.code !== 0 || !/^\d+$/.test(raw) || !Number.isSafeInteger(bytes)) {
    throw new Error('Could not measure Windows Claude history', { cause: result.stderr })
  }
  return bytes
}
