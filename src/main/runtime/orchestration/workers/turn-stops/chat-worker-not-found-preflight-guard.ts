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

type PreflightObservedJournal = {
  isClosed: boolean
  cursor: () => { epoch: string; sequence: number }
  queuedMessages: { revision: () => string }
}

/** Aborts on journal close/replacement and only rechecks liveness when cursor or queue revision advances. */
export function observePreflightJournalChanges<J extends PreflightObservedJournal>(
  host: {
    deps: { store: Parameters<typeof isUsageLimitChatOpen>[0] }
    observeJournalPublications: (sessionId: string, observer: (journal: J) => void) => () => void
  },
  sessionId: string,
  journal: J,
  guard: Pick<ReturnType<typeof createPreflightGuard>, 'abort' | 'check'>
): () => void {
  let lastCursor = journal.cursor()
  let lastQueueRev = journal.queuedMessages.revision()
  return host.observeJournalPublications(sessionId, (published) => {
    if (
      published !== journal ||
      published.isClosed ||
      !isUsageLimitChatOpen(host.deps.store, sessionId)
    ) {
      guard.abort()
      return
    }
    const cur = published.cursor()
    const rev = published.queuedMessages.revision()
    if (
      cur.epoch !== lastCursor.epoch ||
      cur.sequence !== lastCursor.sequence ||
      rev !== lastQueueRev
    ) {
      lastCursor = cur
      lastQueueRev = rev
      guard.check()
    }
  })
}

/** Classifies a host.send refusal using a single-snapshot journal check (handles stale turns, stops, and durable-tag-only budgets). */
export async function resolveRefusedContinueOutcome(params: {
  sessionId: string
  requestId: string
  prior: string | null
  continueFingerprint: string
  dispatchHex: string
  turnHex: string
  preflightSignal?: AbortSignal
  isLiveChat: () => boolean
  notifyNoticeRetry: () => void
}): Promise<'superseded' | 'already-continued-this-turn' | 'budget-spent' | 'refused'> {
  const host = getStructuredAgentSessionHost()
  const batch = await (
    await host?.journalReads(params.sessionId).catch(() => null)
  )
    ?.input(
      {
        kind: 'batch',
        reads: [
          { kind: 'failed-turn-live', turnItemId: params.requestId },
          ...(params.prior === null
            ? [
                {
                  kind: 'submission-with-tag' as const,
                  fingerprint: params.continueFingerprint,
                  tag: params.dispatchHex
                }
              ]
            : [])
        ]
      },
      { signal: params.preflightSignal }
    )
    .catch(() => null)
  const liveRes = batch?.results[0]
  if (!params.isLiveChat() || liveRes?.kind !== 'failed-turn-live' || !liveRes.answer) {
    return 'superseded'
  }
  const tagRes = batch?.results[1]
  const taggedId = tagRes?.kind === 'submission-with-tag' ? tagRes.messageId : null
  if (taggedId !== null && taggedId.slice(14, 46) === `${params.dispatchHex}${params.turnHex}`) {
    params.notifyNoticeRetry()
    return 'already-continued-this-turn'
  }
  return params.prior !== null || taggedId !== null ? 'budget-spent' : 'refused'
}
