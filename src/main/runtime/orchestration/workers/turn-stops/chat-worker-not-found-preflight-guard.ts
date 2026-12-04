import { RestartContinuationSupersededError } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-restart-continuation'

/** Coordinates local AbortSignal cancellation across preflight reads and an external stop signal. */
export function createPreflightGuard(isLive: () => boolean, externalSignal?: AbortSignal) {
  const controller = new AbortController()
  const { promise: aborted, reject } = Promise.withResolvers<never>()
  aborted.catch(() => {})
  const abort = () => {
    if (!controller.signal.aborted) {
      const reason = new RestartContinuationSupersededError()
      controller.abort(reason)
      reject(reason)
    }
  }
  if (externalSignal?.aborted) {
    abort()
  } else {
    externalSignal?.addEventListener('abort', abort, { once: true })
  }
  const check = () => (controller.signal.aborted || isLive() ? undefined : abort())
  const race = <T>(pending: Promise<T>): Promise<T> => {
    pending.catch(() => {})
    check()
    return controller.signal.aborted
      ? Promise.reject(new RestartContinuationSupersededError())
      : Promise.race([pending, aborted])
  }
  const dispose = () => {
    abort()
    externalSignal?.removeEventListener('abort', abort)
  }
  return { signal: controller.signal, abort, check, race, dispose }
}
