import type { ProcessResult, ProcessSpec } from '@orca/process-host/process-spec'
import { expect, it, vi } from 'vitest'
import { runKeyedSerializedOperation } from '../../../shared/concurrency/keyed-serialized-operations'
import { measureWindowsClaudeHistory } from './windows-claude-retained-history'

const runner = vi.hoisted(() => ({
  launch: vi.fn<(spec: ProcessSpec) => Promise<ProcessResult>>()
}))
vi.mock('@orca/process-host', () => ({ runProcess: runner.launch }))
vi.mock('../../ipc/filesystem/watcher-process/child-lifecycle/rust-sidecar-discovery', () => ({
  probeBundledRustSidecarPath: async () => process.execPath
}))

it('holds the Windows reader slot through late native process close', async () => {
  const firstLaunch = Promise.withResolvers<ProcessSpec>()
  const firstResult = Promise.withResolvers<ProcessResult>()
  const secondLaunch = Promise.withResolvers<ProcessSpec>()
  const secondResult = Promise.withResolvers<ProcessResult>()
  runner.launch
    .mockImplementationOnce((spec) => {
      firstLaunch.resolve(spec)
      return firstResult.promise
    })
    .mockImplementationOnce((spec) => {
      secondLaunch.resolve(spec)
      return secondResult.promise
    })
  const queues = new Map<string, Promise<void>>()
  const signal = new AbortController()
  const scan = (consumer?: AbortSignal) =>
    runKeyedSerializedOperation(queues, 'a', () =>
      measureWindowsClaudeHistory(
        process.cwd(),
        {
          historyDirs: ['projects'],
          pendingSuffix: '.pending',
          asidePrefixes: [],
          promptHistory: 'history.jsonl',
          linkedPromptHistory: false
        },
        consumer
      )
    )
  const first = scan(signal.signal).catch((error: unknown) => error)
  const native = await firstLaunch.promise
  signal.abort()
  const second = scan()
  firstResult.resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(runner.launch).toHaveBeenCalledTimes(1)

  native.onChildTerminated?.()
  await expect(first).resolves.toMatchObject({ name: 'AbortError' })
  const successor = await secondLaunch.promise
  successor.onChildTerminated?.()
  secondResult.resolve({ code: 0, signal: null, stdout: '22\n', stderr: '', timedOut: false })
  await expect(second).resolves.toBe(22)
})
