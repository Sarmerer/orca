import type { RuntimeRpcResponse } from '../../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { throwIfSignalAborted } from '../../../../../shared/concurrency/abort-signal-reason'
import { subscribeRuntimeEnvironment } from '../environment-revisions/runtime-environment-pairing-refresh'
import { getRuntimeEnvironmentRevision } from '../environment-revisions/runtime-environment-revision'

export type RuntimeRpcSubscriptionHandlers = {
  /** Each successful frame's result. */
  onEvent: (result: unknown, runtimeId?: string) => void
  onError: (error: unknown) => void
  /** Only a remote transport reports its own close; the local stream ends with a frame. */
  onClose: () => void
}

/** The streaming counterpart of `callRuntimeRpc`: the same method over either transport. */
export async function subscribeRuntimeRpc(
  target: RuntimeClientTarget,
  method: string,
  params: unknown,
  handlers: RuntimeRpcSubscriptionHandlers,
  signal?: AbortSignal
): Promise<{ unsubscribe: () => void }> {
  throwIfSignalAborted(signal)
  const subscriptionId = signal ? createNonSecureContextUuid() : undefined
  const onResponse = (response: RuntimeRpcResponse<unknown>): void => {
    if (!response.ok) {
      handlers.onError(response.error)
      return
    }
    handlers.onEvent(response.result, response._meta.runtimeId)
  }
  const pending =
    target.kind === 'local'
      ? window.api.runtime.subscribe({ method, params, subscriptionId }, onResponse)
      : subscribeRuntimeEnvironment(
          {
            subscriptionId,
            selector: target.environmentId,
            method,
            params,
            timeoutMs: 15_000,
            expectedEnvironmentPairingRevision: getRuntimeEnvironmentRevision(target.environmentId)
          },
          { onResponse, onError: handlers.onError, onClose: handlers.onClose }
        )
  if (!signal || !subscriptionId) {
    return pending
  }
  const cancelPending = (): void => {
    const args = { subscriptionId }
    const cancel =
      target.kind === 'local'
        ? window.api.runtime.cancelSubscription?.(args)
        : window.api.runtimeEnvironments.cancelSubscription(args)
    void Promise.resolve(cancel).catch(() => undefined)
  }
  signal.addEventListener('abort', cancelPending, { once: true })
  if (signal.aborted) {
    cancelPending()
  }
  try {
    const subscription = await pending
    if (signal.aborted) {
      subscription.unsubscribe()
      throwIfSignalAborted(signal)
    }
    return subscription
  } finally {
    signal.removeEventListener('abort', cancelPending)
  }
}
