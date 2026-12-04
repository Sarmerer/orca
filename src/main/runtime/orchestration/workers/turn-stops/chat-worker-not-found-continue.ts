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
  if (!row.payload) {
    return ''
  }
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: payload is JSON written by sendWorkerReport.
    const parsed = JSON.parse(row.payload) as { requestId?: unknown }
    return typeof parsed.requestId === 'string' ? parsed.requestId : ''
  } catch {
    return ''
  }
}

function dispatchTag(dispatchId: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['antigravity-not-found-continue', dispatchId]))
    .digest('hex')
    .slice(0, 16)
}

function turnTag(sessionId: string, turnItemId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([sessionId, turnItemId]))
    .digest('hex')
    .slice(0, 16)
}

function autoContinueOperationId(at: number, dispatchHex: string, turnHex: string): string {
  return `${Math.trunc(at).toString().padStart(13, '0')}-${dispatchHex}${turnHex}`
}

/** Runs at most one automatic continuation for a Dispatch; coalesces concurrent retries for the same turn. */
export async function runAntigravityNotFoundContinue(input: {
  db: OrchestrationDb
  dispatchId: string
  request: Pick<StructuredAgentSessionRequestFailure, 'sessionId' | 'id'>
  isDispatchCurrent: () => boolean
  isDispatchOpen?: () => boolean
  recordContinued: () => boolean
}): Promise<AntigravityNotFoundContinueOutcome> {
  const { db, dispatchId, request, isDispatchCurrent, recordContinued } = input
  const isDispatchOpen = input.isDispatchOpen ?? isDispatchCurrent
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
    if (existing.requestId === request.id) {
      return result === 'continued' ? 'already-continued-this-turn' : result
    }
    const after = readAutoContinuedRequestId(db, dispatchId)
    if (after !== null) {
      return after === request.id ? 'already-continued-this-turn' : 'budget-spent'
    }
  }
  const promise = attemptAutoContinue({
    db,
    dispatchId,
    request,
    isDispatchCurrent,
    isDispatchOpen,
    recordContinued
  })
  inFlightByDispatch.set(dispatchId, { requestId: request.id, promise })
  try {
    return await promise
  } finally {
    if (inFlightByDispatch.get(dispatchId)?.promise === promise) {
      inFlightByDispatch.delete(dispatchId)
    }
  }
}

async function attemptAutoContinue(input: {
  db: OrchestrationDb
  dispatchId: string
  request: Pick<StructuredAgentSessionRequestFailure, 'sessionId' | 'id'>
  isDispatchCurrent: () => boolean
  isDispatchOpen: () => boolean
  recordContinued: () => boolean
}): Promise<AntigravityNotFoundContinueOutcome> {
  const { db, dispatchId, request, isDispatchCurrent, isDispatchOpen, recordContinued } = input
  const prior = readAutoContinuedRequestId(db, dispatchId)
  if (prior !== null) {
    return prior === request.id ? 'already-continued-this-turn' : 'budget-spent'
  }
  if (!isDispatchCurrent()) {
    return 'superseded'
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
  const dispatchHex = dispatchTag(dispatchId)
  const turnHex = turnTag(sessionId, request.id)
  const continueFingerprint = agentSessionSendBodyFingerprint(sessionId, CONTINUE_BODY)
  const mutation = structuredAgentSessionMessageSendMutation({
    sessionId,
    clientOperationId: autoContinueOperationId(now(), dispatchHex, turnHex),
    expectedRuntimeFence,
    body: CONTINUE_BODY
  })
  const isLiveChat = () =>
    Boolean(host.deps.store.getRecord(sessionId)) &&
    isUsageLimitChatOpen(host.deps.store, sessionId) &&
    isDispatchCurrent()
  const assertLiveDispatchAndFence = () => {
    const latest = host.deps.store.getRecord(sessionId)
    if (!latest || !isUsageLimitChatOpen(host.deps.store, sessionId) || !isDispatchCurrent()) {
      throw new RestartContinuationSupersededError()
    }
    if (latest.lease.runtimeFence !== expectedRuntimeFence) {
      throw new FenceChangedError()
    }
  }
  // Our own continuation turns the worker Working before send() resolves, so notice checks stay on dispatchOpen.
  const notifyContinued = (): boolean =>
    isDispatchOpen() && (recordContinued() || (isDispatchOpen() && recordContinued()))
  try {
    const result = await host.send(AUTO_CONTINUE_CALLER, {
      ...mutation,
      continuation: true,
      submissionTag: dispatchHex,
      // Re-checked inside the journal admission write, right before commit, after any host context reads.
      admitting: assertLiveDispatchAndFence,
      beforeRun: async (journal) => {
        if (!isLiveChat()) {
          throw new RestartContinuationSupersededError()
        }
        const reported = readAutoContinuedRequestId(db, dispatchId)
        if (reported !== null) {
          throw reported === request.id
            ? new AlreadyContinuedThisTurnError()
            : new ContinuationBudgetSpentError()
        }
        // Durable journal check: survives report-write failures or crashes after send admission.
        const { messageId: acceptedBefore } = await journal.reads.input({
          kind: 'submission-with-tag',
          fingerprint: continueFingerprint,
          tag: dispatchHex
        })
        if (!isDispatchCurrent()) {
          throw new RestartContinuationSupersededError()
        }
        if (acceptedBefore !== null) {
          throw acceptedBefore.slice(14, 46) === `${dispatchHex}${turnHex}`
            ? new AlreadyContinuedThisTurnError()
            : new ContinuationBudgetSpentError()
        }
        const workAbort = new AbortController()
        const abortIfObsolete = () => {
          if (!workAbort.signal.aborted && !isLiveChat()) {
            workAbort.abort(new RestartContinuationSupersededError())
          }
        }
        const stopObserving = host.observeJournalPublications(sessionId, abortIfObsolete)
        const readWork = () =>
          host
            .currentWork(sessionId, {
              signal: workAbort.signal,
              shouldRetry: () => (abortIfObsolete(), !workAbort.signal.aborted),
              maxAttempts: 2
            })
            .catch((err) => {
              if (workAbort.signal.aborted) {
                throw new RestartContinuationSupersededError()
              }
              throw err
            })
        const [work, failedTurn, newest, running, pending, userStop] = await Promise.all([
          readWork(),
          journal.reads.item(request.id),
          journal.reads.newestTurn(),
          journal.reads.runningTurn(),
          journal.reads.pendingSubmissions(),
          journal.queuedMessages.userStopInForce()
        ]).finally(stopObserving)
        const turn = failedTurn ? readAgentJournalTurn(failedTurn.body) : null
        const superseded =
          workAbort.signal.aborted ||
          !work ||
          work.working() ||
          work.owesAnySend() ||
          work.hasActionablePrompt() ||
          !failedTurn ||
          turn?.state !== 'completed' ||
          turn.outcome !== 'failure' ||
          newest?.turnId !== turn.turnId ||
          running !== null ||
          pending.length > 0
        if (superseded || (userStop !== null && !(await sentSinceStop(journal, userStop)))) {
          throw new RestartContinuationSupersededError()
        }
        const { answer: sentAfter } = await journal.reads.input({
          kind: 'sent-after',
          sequence: failedTurn.sequence
        })
        if (sentAfter) {
          throw new RestartContinuationSupersededError()
        }
        assertLiveDispatchAndFence()
      }
    })
    if (!result.ok) {
      return result.refusal.details?.reason === 'continuationSuperseded' ? 'superseded' : 'refused'
    }
    if ('queued' in result.value) {
      return 'superseded'
    }
    if (isDispatchOpen() && !notifyContinued()) {
      console.warn('[orchestration] antigravity worker auto-continue notice failed', dispatchId)
    }
    return 'continued'
  } catch (error) {
    if (error instanceof AlreadyContinuedThisTurnError) {
      if (isDispatchOpen() && !notifyContinued()) {
        console.warn(
          '[orchestration] antigravity worker auto-continue notice retry failed',
          dispatchId
        )
      }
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
