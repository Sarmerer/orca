import { getStructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionRequestFailure } from '../../../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { RestartContinuationSupersededError } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-restart-continuation'
import { isUsageLimitChatOpen } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'

export type ContinueLivenessInput = {
  request: Pick<StructuredAgentSessionRequestFailure, 'sessionId' | 'id'>
  isDispatchCurrent: () => boolean
  preflightSignal?: AbortSignal
}

/** Registers a cancelable acquireAborts handle before awaiting error reads on candidate 404 turns. */
export function beginAntigravityNotFoundPreflight(
  request: Pick<
    StructuredAgentSessionRequestFailure,
    'sessionId' | 'agent' | 'kind' | 'outcome' | 'death'
  >
) {
  return request.agent === 'antigravity' &&
    request.kind === 'turn' &&
    request.outcome === 'failure' &&
    request.death === undefined
    ? getStructuredAgentSessionHost()?.beginCancelablePreflight(request.sessionId)
    : undefined
}

export function isLiveContinueTarget(input: ContinueLivenessInput): boolean {
  if (input.preflightSignal?.aborted || !input.isDispatchCurrent()) {
    return false
  }
  const host = getStructuredAgentSessionHost()
  return (
    !host ||
    (Boolean(host.deps.store.getRecord(input.request.sessionId)) &&
      isUsageLimitChatOpen(host.deps.store, input.request.sessionId))
  )
}

export async function resolvePriorBudget(
  input: ContinueLivenessInput,
  prior: string
): Promise<'already-continued-this-turn' | 'budget-spent' | 'superseded'> {
  if (prior === input.request.id) {
    return 'already-continued-this-turn'
  }
  const host = getStructuredAgentSessionHost()
  if (host) {
    try {
      const reads = await host.journalReads(input.request.sessionId)
      const stopped = await reads.input(
        { kind: 'user-stop-unresumed' },
        { signal: input.preflightSignal }
      )
      if (stopped.answer || !isLiveContinueTarget(input)) {
        return 'superseded'
      }
    } catch {
      if (!isLiveContinueTarget(input)) {
        return 'superseded'
      }
    }
  }
  return 'budget-spent'
}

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
