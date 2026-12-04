import { afterEach, expect, it, vi } from 'vitest'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { subscribeRuntimeRpc } from './runtime-rpc-subscribe'

vi.mock('../environment-revisions/runtime-environment-pairing-refresh', () => ({
  subscribeRuntimeEnvironment: (
    ...args: Parameters<typeof window.api.runtimeEnvironments.subscribe>
  ) => window.api.runtimeEnvironments.subscribe(...args)
}))
vi.mock('../environment-revisions/runtime-environment-revision', () => ({
  getRuntimeEnvironmentRevision: () => 1
}))

afterEach(() => vi.unstubAllGlobals())

const targets: RuntimeClientTarget[] = [
  { kind: 'local' },
  { kind: 'environment', environmentId: 'slow-host' }
]

it.each(targets)(
  'cancels the pending $kind subscription before a scan can start',
  async (target) => {
    const connected = Promise.withResolvers<void>()
    const cancelled = new Set<string>()
    let scansStarted = 0
    const transport = {
      subscribe: async ({ subscriptionId }: { subscriptionId?: string }) => {
        await connected.promise
        if (!subscriptionId || !cancelled.has(subscriptionId)) {
          scansStarted += 1
        }
        return { unsubscribe: () => {} }
      },
      cancelSubscription: async ({ subscriptionId }: { subscriptionId: string }) => {
        cancelled.add(subscriptionId)
      }
    }
    vi.stubGlobal('window', { api: { runtime: transport, runtimeEnvironments: transport } })
    const controller = new AbortController()
    const measurement = subscribeRuntimeRpc(
      target,
      'accounts.measureClaudeRetainedHistory',
      { accountId: 'a' },
      { onEvent: () => {}, onError: () => {}, onClose: () => {} },
      controller.signal
    )
    controller.abort()
    connected.resolve()
    const settled = await Promise.allSettled([measurement])
    expect(scansStarted).toBe(0)
    expect(settled).toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }])
  }
)
