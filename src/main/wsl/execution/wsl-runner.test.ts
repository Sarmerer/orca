import { ChildProcess } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { runProcess } from '@orca/process-host'
import { getWslGuestEnvironment } from './wsl-guest-environment'
import { runWslProcess } from './wsl-runner'

vi.mock('@orca/process-host', () => ({ runProcess: vi.fn() }))
vi.mock('./wsl-guest-environment', () => ({ getWslGuestEnvironment: vi.fn() }))

afterEach(() => {
  vi.clearAllMocks()
})

it('cancels a pending preferred loginPath probe without spawning wsl.exe when aborted', async () => {
  const preAborted = new AbortController()
  preAborted.abort()
  const immediate = await runWslProcess({
    distro: 'Ubuntu',
    loginPath: 'preferred',
    script: 'true',
    signal: preAborted.signal
  })
  expect(immediate).toMatchObject({ environmentResolved: false, code: null, timedOut: false })
  expect(getWslGuestEnvironment).not.toHaveBeenCalled()
  expect(runProcess).not.toHaveBeenCalled()

  let resolveProbe: ((value: null) => void) | undefined
  vi.mocked(getWslGuestEnvironment).mockImplementationOnce(
    () =>
      new Promise<null>((resolve) => {
        resolveProbe = resolve
      })
  )
  const controller = new AbortController()
  const pending = runWslProcess({
    distro: 'Ubuntu',
    loginPath: 'preferred',
    script: 'true',
    signal: controller.signal
  })
  await vi.waitFor(() => expect(getWslGuestEnvironment).toHaveBeenCalledTimes(1))
  controller.abort()

  const cancelled = await pending
  expect(cancelled).toMatchObject({ environmentResolved: false, code: null, timedOut: false })
  expect(runProcess).not.toHaveBeenCalled()
  resolveProbe?.(null)
})

it('terminates the guest group when cancelling a running WSL scan', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  let guestRunning = false
  vi.mocked(runProcess).mockImplementationOnce(async (spec) => {
    guestRunning = true
    started.resolve()
    await new Promise<void>((resolve) => spec.signal?.addEventListener('abort', () => resolve()))
    const termination = spec.terminationBarrier
    if (typeof termination === 'object' && spec.args?.includes('guest-group')) {
      await termination.signal(new ChildProcess())
    }
    return { code: null, signal: null, stdout: '', stderr: '', timedOut: false }
  })
  const pending = runWslProcess({
    distro: 'Ubuntu',
    loginPath: 'none',
    script: 'find /a',
    signal: controller.signal,
    guestTermination: {
      wrapGuestArgs: (args) => ['guest-group', ...args],
      stripControlOutput: (text) => text,
      signal: async () => {
        guestRunning = false
        return true
      },
      force: async () => false
    }
  })
  await started.promise
  controller.abort()
  await pending
  expect(guestRunning).toBe(false)
})
