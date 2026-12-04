import { createHash } from 'node:crypto'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { readAgentJournalTurn } from '../../../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import {
  agentSessionSendBodyFingerprint,
  structuredAgentSessionMessageSendMutation
} from '../../../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { sentSinceStop } from '../../../../native-chat/agent-session-wire/delivery/structured-agent-session-queued-stop'
import { getStructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionRequestFailure } from '../../../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { RestartContinuationSupersededError } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-restart-continuation'
import { isUsageLimitChatOpen } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { ChatRequestError } from './chat-worker-error-words'
import { createPreflightGuard } from './chat-worker-not-found-preflight-guard'
import { stopReportId } from './worker-turn-stop-report'

// The bundle must stay ASCII, so the warning sign is escaped.
export const ANTIGRAVITY_NOT_FOUND_WARNING =
  '\u26a0 NOT_FOUND (code 404): Requested entity was not found.'

const AUTO_CONTINUE_CALLER = { callerKey: 'trusted-local:worker-auto-continue' } as const

const CONTINUE_BODY = {
  kind: 'message' as const,
  role: 'user' as const,
  blocks: [{ type: 'text' as const, text: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE }]
}

export type AntigravityNotFoundContinueOutcome =
  | 'continued'
  | 'already-continued-this-turn'
  | 'budget-spent'
  | 'superseded'
  | 'unavailable'
  | 'refused'

class AlreadyContinuedThisTurnError extends Error {}
class ContinuationBudgetSpentError extends Error {}
class FenceChangedError extends Error {}

type InFlightContinue = {
  requestId: string
  promise: Promise<AntigravityNotFoundContinueOutcome>
}

const inFlightByDispatch = new Map<string, InFlightContinue>()

/** Only the exact whole-warning NOT_FOUND (code 404) failed turn on an Antigravity worker. */
export function isAntigravityNotFoundTurn(
  request: Pick<StructuredAgentSessionRequestFailure, 'agent' | 'kind' | 'outcome' | 'death'>,
  error: Pick<ChatRequestError, 'text' | 'detail' | 'kind'>
): boolean {
  return (
    request.agent === 'antigravity' &&
    request.kind === 'turn' &&
    request.outcome === 'failure' &&
    request.death === undefined &&
    error.kind === undefined &&
    error.detail === undefined &&
    error.text.trim() === ANTIGRAVITY_NOT_FOUND_WARNING
  )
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

/** One stable report ID per Dispatch: O(1) lookup derives whether this Dispatch already used its one continue. */
export function autoContinueReportId(dispatchId: string): string {
  return stopReportId(dispatchId, 'antigravity-not-found-auto-continue')
}

/** The failed turn ID this Dispatch already auto-continued, or null if it never has. */
export function readAutoContinuedRequestId(db: OrchestrationDb, dispatchId: string): string | null {
  const row = db.getMessageById(autoContinueReportId(dispatchId))
  if (!row) {
    return null
  }
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: payload is JSON written by sendWorkerReport.
    const parsed = row.payload ? (JSON.parse(row.payload) as { requestId?: unknown }) : null
    return typeof parsed?.requestId === 'string' ? parsed.requestId : ''
  } catch {
    return ''
  }
}

const shortHash = (parts: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)

type ContinueInput = {
  db: OrchestrationDb
  dispatchId: string
  request: Pick<StructuredAgentSessionRequestFailure, 'sessionId' | 'id'>
  isDispatchCurrent: () => boolean
  isDispatchOpen?: () => boolean
  preflightSignal?: AbortSignal
  recordContinued: () => boolean
}

const isLiveContinueTarget = (input: ContinueInput): boolean => {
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

/** Runs at most one automatic continuation for a Dispatch; coalesces concurrent retries for the same turn. */
export async function runAntigravityNotFoundContinue(
  input: ContinueInput
): Promise<AntigravityNotFoundContinueOutcome> {
  const { db, dispatchId, request } = input
  if (!isLiveContinueTarget(input)) {
    return 'superseded'
  }
  const prior = readAutoContinuedRequestId(db, dispatchId)
  if (prior !== null) {
    return prior === request.id ? 'already-continued-this-turn' : 'budget-spent'
  }
  for (;;) {
    const existing = inFlightByDispatch.get(dispatchId)
    if (!existing) {
      break
    }
    const result = await existing.promise
    if (!isLiveContinueTarget(input)) {
      return 'superseded'
    }
    if (existing.requestId === request.id) {
      return result === 'continued' ? 'already-continued-this-turn' : result
    }
    const after = readAutoContinuedRequestId(db, dispatchId)
    if (after !== null) {
      return after === request.id ? 'already-continued-this-turn' : 'budget-spent'
    }
  }
  const promise = attemptAutoContinue(input)
  inFlightByDispatch.set(dispatchId, { requestId: request.id, promise })
  try {
    return await promise
  } finally {
    if (inFlightByDispatch.get(dispatchId)?.promise === promise) {
      inFlightByDispatch.delete(dispatchId)
    }
  }
}

async function attemptAutoContinue(
  input: ContinueInput
): Promise<AntigravityNotFoundContinueOutcome> {
  const { db, dispatchId, request, isDispatchCurrent, recordContinued } = input
  const isDispatchOpen = input.isDispatchOpen ?? isDispatchCurrent
  if (!isLiveContinueTarget(input)) {
    return 'superseded'
  }
  const prior = readAutoContinuedRequestId(db, dispatchId)
  if (prior !== null) {
    return prior === request.id ? 'already-continued-this-turn' : 'budget-spent'
  }
  const host = getStructuredAgentSessionHost()
  if (!host) {
    return 'unavailable'
  }
  const { sessionId } = request
  const record = host.deps.store.getRecord(sessionId)
  if (!record || !isUsageLimitChatOpen(host.deps.store, sessionId)) {
    return 'superseded'
  }
  const expectedRuntimeFence = record.lease.runtimeFence
  const now = () => host.deps.now?.() ?? Date.now()
  const dispatchHex = shortHash(['antigravity-not-found-continue', dispatchId])
  const turnHex = shortHash([sessionId, request.id])
  const continueFingerprint = agentSessionSendBodyFingerprint(sessionId, CONTINUE_BODY)
  const mutation = structuredAgentSessionMessageSendMutation({
    sessionId,
    clientOperationId: `${Math.trunc(now()).toString().padStart(13, '0')}-${dispatchHex}${turnHex}`,
    expectedRuntimeFence,
    body: CONTINUE_BODY
  })
  let stopSignal: AbortSignal | undefined
  const isLiveChat = () =>
    !input.preflightSignal?.aborted &&
    !stopSignal?.aborted &&
    Boolean(host.deps.store.getRecord(sessionId)) &&
    isUsageLimitChatOpen(host.deps.store, sessionId) &&
    isDispatchCurrent()
  const assertLiveDispatchAndFence = () => {
    if (!isLiveChat()) {
      throw new RestartContinuationSupersededError()
    }
    if (host.deps.store.getRecord(sessionId)?.lease.runtimeFence !== expectedRuntimeFence) {
      throw new FenceChangedError()
    }
  }
  // Our own continuation turns the worker Working before send() resolves, so notice checks stay on dispatchOpen.
  const notifyContinued = (label: string) => {
    if (isDispatchOpen() && !(recordContinued() || (isDispatchOpen() && recordContinued()))) {
      console.warn(`[orchestration] antigravity worker auto-continue ${label} failed`, dispatchId)
    }
  }
  try {
    const result = await host.send(AUTO_CONTINUE_CALLER, {
      ...mutation,
      continuation: true,
      submissionTag: dispatchHex,
      knownNonUsageLimitTurnItemId: request.id,
      // Re-checked inside the journal admission write, right before commit, after any host context reads.
      admitting: assertLiveDispatchAndFence,
      beforeRun: async (journal, signal) => {
        stopSignal = signal
        if (!isLiveChat()) {
          throw new RestartContinuationSupersededError()
        }
        const reported = readAutoContinuedRequestId(db, dispatchId)
        if (reported !== null) {
          throw reported === request.id
            ? new AlreadyContinuedThisTurnError()
            : new ContinuationBudgetSpentError()
        }
        const guard = createPreflightGuard(isLiveChat, signal)
        const readOpts = { signal: guard.signal }
        const stopObserving = host.observeJournalPublications(sessionId, guard.check)
        const stopDispatch = db.onDispatchChange(dispatchId, guard.check)
        const stopDbClose = db.onClose(guard.abort)
        try {
          // Durable journal check: survives report-write failures or crashes after send admission.
          const { messageId: acceptedBefore } = await guard.race(
            journal.reads.input(
              { kind: 'submission-with-tag', fingerprint: continueFingerprint, tag: dispatchHex },
              readOpts
            )
          )
          if (!isLiveChat()) {
            throw new RestartContinuationSupersededError()
          }
          if (acceptedBefore !== null) {
            throw acceptedBefore.slice(14, 46) === `${dispatchHex}${turnHex}`
              ? new AlreadyContinuedThisTurnError()
              : new ContinuationBudgetSpentError()
          }
          // Run indexed vetoes before writer admission (writer re-checks work, prompts, tag, and latest turn atomically).
          const [failedTurn, newest, running, pending, userStop] = await guard.race(
            Promise.all([
              journal.reads.item(request.id, readOpts),
              journal.reads.newestTurn(readOpts),
              journal.reads.runningTurn(readOpts),
              journal.reads.input({ kind: 'has-pending-submission' }, readOpts),
              journal.queuedMessages.userStopInForce(readOpts)
            ])
          )
          if (guard.signal.aborted) {
            throw new RestartContinuationSupersededError()
          }
          const turn = failedTurn ? readAgentJournalTurn(failedTurn.body) : null
          if (
            !failedTurn ||
            turn?.state !== 'completed' ||
            turn.outcome !== 'failure' ||
            newest?.turnId !== turn.turnId ||
            running !== null ||
            pending.answer ||
            (userStop !== null &&
              !(await guard.race(sentSinceStop(journal, userStop, readOpts)))) ||
            (
              await guard.race(
                journal.reads.input({ kind: 'sent-after', sequence: failedTurn.sequence }, readOpts)
              )
            ).answer
          ) {
            throw new RestartContinuationSupersededError()
          }
          assertLiveDispatchAndFence()
        } finally {
          guard.dispose()
          stopDbClose()
          stopObserving()
          stopDispatch()
        }
      }
    })
    if (!result.ok) {
      return result.refusal.details?.reason === 'continuationSuperseded' ? 'superseded' : 'refused'
    }
    if ('queued' in result.value) {
      return 'superseded'
    }
    notifyContinued('notice')
    return 'continued'
  } catch (error) {
    if (error instanceof AlreadyContinuedThisTurnError) {
      notifyContinued('notice retry')
      return 'already-continued-this-turn'
    }
    if (error instanceof ContinuationBudgetSpentError) {
      return 'budget-spent'
    }
    if (error instanceof RestartContinuationSupersededError) {
      return 'superseded'
    }
    if (!(error instanceof FenceChangedError)) {
      console.warn('[orchestration] antigravity worker auto-continue failed', sessionId, error)
    }
    return 'refused'
  }
}
