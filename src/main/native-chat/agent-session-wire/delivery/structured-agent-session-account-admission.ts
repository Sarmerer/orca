// One host-owned account admission decision for fresh sends, evaluated at send/claim/delivery
// boundaries before announcing admission to connector observers.

import { orchestrationMailNotice } from '../../../../shared/agent-session/journal/agent-session-message-source'
import type {
  AgentJournalMessageItem,
  AgentJournalSubmission
} from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { sameJournalCursor } from '../../agent-session-journal/replay/journal-cursor'
import { restoreJournalSqlFailure, type JournalWriterSettled } from '../../agent-session-journal/journal-sql-failure'
import { structuredAgentSessionConversationFence } from '../host/structured-agent-session-provider-child'
import type {
  StructuredAgentSessionAccountMoveEdge,
  StructuredAgentSessionHostDeps,
  StructuredAgentSessionHostSession,
  StructuredAgentSessionProviderChild
} from '../host/structured-agent-session-host-types'
import { structuredAgentSessionChildHasOpenWork } from '../termination/structured-agent-session-idle-sweep'
import { childAccountDiffers, owesWakeUp } from '../recovery/structured-agent-session-outgrown-child'
import type { retainedStructuredAgentSessionWork } from './structured-agent-session-outgrown-retirement'

type RetainedWork = ReturnType<typeof retainedStructuredAgentSessionWork>

export type FreshSendAccountDecision =
  | { kind: 'ready'; retired?: true }
  | { kind: 'retire-needed' }
  | { kind: 'wait' }

export type StructuredAgentSessionAccountAdmission = {
  /** Record a continuation send so delivery lets it settle the outgoing account and skips observer announcements. */
  markContinuation: (sessionId: string, clientMessageId: string) => void
  /** Clear continuation bookkeeping once a submission settles. */
  clearContinuation: (sessionId: string, clientMessageId: string) => void
  /** Whether a submission is a fresh send that must bind to the selected account. */
  isFreshSend: (
    session: StructuredAgentSessionHostSession,
    submission: AgentJournalSubmission,
    body: AgentJournalMessageItem | null
  ) => boolean
  /** Evaluate account admission for an incoming fresh send (or manual queue Send). */
  prepareForFreshSend: (sessionId: string) => Promise<'ready' | 'wait'>
  /** Evaluate account admission before automatic queue claiming; fresh cards wait while mail still progresses. */
  prepareForQueuedClaim: (sessionId: string) => Promise<'ready' | 'hold-fresh'>
  /** Whether outgoing-account Continue should pass fresh cards waiting for the selected account. */
  shouldPassAccountMoveCards: (sessionId: string) => Promise<boolean>
  /** Delivery-boundary check before handover: retires an idle outgoing child, holds if open work blocks, or binds ready. */
  commitOrHoldAtDelivery: (
    sessionId: string,
    child: StructuredAgentSessionProviderChild,
    submission: AgentJournalSubmission
  ) => Promise<'ready' | 'continue' | 'stop'>
  /** Re-check right before synchronous provider enqueue inside `admitFreshInput`. */
  checkBeforeEnqueue: (
    sessionId: string,
    child: StructuredAgentSessionProviderChild,
    submission: AgentJournalSubmission
  ) => Promise<'ready' | 'acquire' | 'hold'>
  /** Attempt retirement during `continueInput` after an account-change acquire signal; false means open work blocks it. */
  retireForAccountChange: (
    sessionId: string,
    child: StructuredAgentSessionProviderChild,
    continuingId: string
  ) => Promise<boolean>
  /** Hold an uncommitted submission back into the existing queue without creating a restart pause. */
  holdSubmission: (
    sessionId: string,
    submission: Pick<AgentJournalSubmission, 'clientMessageId' | 'fence'>,
    options?: { handedOver?: boolean }
  ) => Promise<boolean>
  /** Announce a committed non-continuation message to connector observers at most once. */
  announceAdmitted: (
    sessionId: string,
    submission: AgentJournalSubmission,
    body: AgentJournalMessageItem,
    joinsRunningTurn: boolean
  ) => void
  /** Drop per-session tracking when a conversation closes. */
  closed: (sessionId: string) => void
  /** Release any active event subscriptions. */
  dispose: () => void
}

type AccountMoveWakes = NonNullable<StructuredAgentSessionHostDeps['accountMoveWakes']>

const admissionsBySessions = new WeakMap<
  ReadonlyMap<string, StructuredAgentSessionHostSession>,
  StructuredAgentSessionAccountAdmission
>()

let defaultAccountMoveWakes: AccountMoveWakes | null = null

export function accountAdmissionFor(
  sessions: ReadonlyMap<string, StructuredAgentSessionHostSession>
): StructuredAgentSessionAccountAdmission | undefined {
  return admissionsBySessions.get(sessions)
}

export function setDefaultAccountMoveWakes(wakes: AccountMoveWakes | null): void {
  defaultAccountMoveWakes = wakes
}

export function createStructuredAgentSessionAccountAdmission(input: {
  deps: StructuredAgentSessionHostDeps
  sessions: ReadonlyMap<string, StructuredAgentSessionHostSession>
  retainedWork: (sessionId: string, continuingId?: string) => RetainedWork
  readStopping: (sessionId: string) => Promise<boolean>
  stopOutgrownAgent: (sessionId: string, onlyIf?: () => boolean) => Promise<void>
  wakeQueuedDrain: (sessionId: string) => void
  wakeDelivery: (sessionId: string) => void
}): StructuredAgentSessionAccountAdmission {
  const { deps, sessions } = input
  const wakes = (): AccountMoveWakes | undefined =>
    deps.accountMoveWakes ?? defaultAccountMoveWakes ?? undefined
  const continuations = new WeakMap<StructuredAgentSessionHostSession, Set<string>>()
  const announced = new WeakMap<StructuredAgentSessionHostSession, Set<string>>()
  const staysOnAccount = new WeakMap<StructuredAgentSessionProviderChild, { witness: string }>()
  const waiting = new Set<string>()
  const waitingDispatchKeys = new Map<string, string | null>()
  const sessionsByDispatchKey = new Map<string, Set<string>>()
  let accountRevision = 0
  let unsubscribe: (() => void) | null = null
  let disposed = false

  const selectionWitness = (): string | null => {
    const selection = wakes()?.selection?.()
    return selection ? JSON.stringify([accountRevision, selection]) : null
  }

  const ensureSubscribed = (): void => {
    const activeWakes = wakes()
    if (disposed || unsubscribe || !activeWakes) {
      return
    }
    unsubscribe = activeWakes.subscribe((edge: StructuredAgentSessionAccountMoveEdge) => {
      if (disposed) {
        return
      }
      if (edge.kind === 'account') {
        accountRevision += 1
        for (const sessionId of [...waiting]) {
          input.wakeQueuedDrain(sessionId)
          input.wakeDelivery(sessionId)
        }
        return
      }
      const woken = new Set<string>()
      for (const key of edge.ended) {
        const targets = sessionsByDispatchKey.get(key)
        if (targets) {
          for (const sessionId of targets) {
            woken.add(sessionId)
          }
        }
      }
      for (const [sessionId, key] of waitingDispatchKeys) {
        if (key === null) {
          woken.add(sessionId)
        }
      }
      for (const sessionId of woken) {
        input.wakeQueuedDrain(sessionId)
        input.wakeDelivery(sessionId)
      }
    })
  }

  const releaseSubscriptionIfIdle = (): void => {
    if (waiting.size === 0 && unsubscribe) {
      const stop = unsubscribe
      unsubscribe = null
      stop()
    }
  }

  const removeWaiting = (sessionId: string): void => {
    if (!waiting.delete(sessionId)) {
      return
    }
    const key = waitingDispatchKeys.get(sessionId)
    waitingDispatchKeys.delete(sessionId)
    if (key) {
      const bucket = sessionsByDispatchKey.get(key)
      bucket?.delete(sessionId)
      if (bucket && bucket.size === 0) {
        sessionsByDispatchKey.delete(key)
      }
    }
    releaseSubscriptionIfIdle()
  }

  const markWaiting = (sessionId: string): void => {
    if (disposed) {
      return
    }
    const nextKey = wakes()?.dispatchKey?.(sessionId) ?? null
    if (waiting.has(sessionId)) {
      const previousKey = waitingDispatchKeys.get(sessionId) ?? null
      if (previousKey === nextKey) {
        return
      }
      removeWaiting(sessionId)
    }
    waiting.add(sessionId)
    waitingDispatchKeys.set(sessionId, nextKey)
    if (nextKey !== null) {
      const bucket = sessionsByDispatchKey.get(nextKey) ?? new Set<string>()
      bucket.add(sessionId)
      sessionsByDispatchKey.set(nextKey, bucket)
    }
    ensureSubscribed()
  }

  const isContinuation = (
    session: StructuredAgentSessionHostSession,
    clientMessageId: string
  ): boolean => continuations.get(session)?.has(clientMessageId) === true

  const isFreshSend = (
    session: StructuredAgentSessionHostSession,
    submission: AgentJournalSubmission,
    body: AgentJournalMessageItem | null
  ): boolean =>
    !isContinuation(session, submission.clientMessageId) &&
    submission.usageLimitContinuation === undefined &&
    body?.kind === 'message' &&
    !body.command &&
    !orchestrationMailNotice(body.from)

  const checkChildAccount = async (
    sessionId: string,
    child: StructuredAgentSessionProviderChild
  ): Promise<boolean> => {
    if (!child.accountHome && child.accountKey === undefined) {
      return false
    }
    const witness = child.accountKey === undefined ? selectionWitness() : null
    if (witness !== null && staysOnAccount.get(child)?.witness === witness) {
      return false
    }
    let readableHome = false
    const differs = await childAccountDiffers(
      child,
      async () => {
        const record = deps.store.getRecord(sessionId)
        return record ? ((await deps.launchAccountHome?.(record, 'identity')) ?? null) : null
      },
      () => deps.adapter.launchAccountKey?.(sessionId) ?? null,
      {
        includeStarting: true,
        onReadableHome: () => {
          readableHome = true
        }
      }
    )
    if (!differs && readableHome && witness !== null) {
      staysOnAccount.set(child, { witness })
    }
    return differs
  }

  const decide = async (
    sessionId: string,
    options: {
      expectedChild?: StructuredAgentSessionProviderChild
      continuingId?: string
      retireIfIdle: boolean
    }
  ): Promise<FreshSendAccountDecision> => {
    const session = sessions.get(sessionId)
    const child = options.expectedChild ?? session?.child
    if (!session || !child || session.child !== child || child.close) {
      removeWaiting(sessionId)
      return { kind: 'ready' }
    }
    if (!(await checkChildAccount(sessionId, child))) {
      removeWaiting(sessionId)
      return { kind: 'ready' }
    }
    if (session.child !== child || child.close) {
      removeWaiting(sessionId)
      return { kind: 'ready' }
    }
    if (child.phase === 'starting' || (await input.readStopping(sessionId))) {
      markWaiting(sessionId)
      return { kind: 'wait' }
    }
    const work = input.retainedWork(sessionId, options.continuingId)
    const cursor = session.journal.cursor()
    const physical = session.journal.physicalCursor()
    const revision = session.operationalRevision
    const current = await work.currentWork()
    const hasOpenWork = () =>
      structuredAgentSessionChildHasOpenWork(work, current) ||
      owesWakeUp(current?.newestTurnCompletedAt, work.childWork())
    if (hasOpenWork()) {
      markWaiting(sessionId)
      return { kind: 'wait' }
    }
    if (!options.retireIfIdle) {
      return { kind: 'retire-needed' }
    }
    await input
      .stopOutgrownAgent(
        sessionId,
        () =>
          session.child === child &&
          !child.close &&
          sameJournalCursor(cursor, session.journal.cursor()) &&
          sameJournalCursor(physical, session.journal.physicalCursor()) &&
          revision === session.operationalRevision &&
          !hasOpenWork()
      )
      .catch((error: unknown) => {
        deps.logger.warn('retiring an outgoing-account agent before send admission failed', {
          scope: 'account-admission',
          sessionId,
          error
        })
      })
    if (sessions.get(sessionId)?.child === child && !child.close) {
      markWaiting(sessionId)
      return { kind: 'wait' }
    }
    removeWaiting(sessionId)
    return { kind: 'ready', retired: true }
  }

  const holdSubmission = async (
    sessionId: string,
    submission: Pick<AgentJournalSubmission, 'clientMessageId' | 'fence'>,
    options?: { handedOver?: boolean }
  ): Promise<boolean> => {
    const session = sessions.get(sessionId)
    if (!session) {
      return false
    }
    const fence = structuredAgentSessionConversationFence(deps.store, sessionId)
    const only = { clientMessageId: submission.clientMessageId, fence: submission.fence }
    try {
      const commit = await session.journal.write({
        kind: 'hold-unsent',
        fence,
        ...(options?.handedOver ? { unrun: { only } } : {}),
        hold: { cause: 'chatClosed', select: { only } }
      })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: hold-unsent returns its settled writer result.
      const result = commit.value as JournalWriterSettled<number | null>
      if ('failure' in result) {
        throw restoreJournalSqlFailure(result.failure)
      }
      return true
    } catch (error) {
      deps.logger.warn('holding a fresh send for an account switch failed', {
        scope: 'account-admission',
        sessionId,
        clientMessageId: submission.clientMessageId,
        error
      })
      return false
    }
  }

  const admission: StructuredAgentSessionAccountAdmission = {
    markContinuation: (sessionId, clientMessageId) => {
      const session = sessions.get(sessionId)
      if (!session) {
        return
      }
      const set = continuations.get(session) ?? new Set<string>()
      set.add(clientMessageId)
      continuations.set(session, set)
    },

    clearContinuation: (sessionId, clientMessageId) => {
      const session = sessions.get(sessionId)
      if (!session) {
        return
      }
      continuations.get(session)?.delete(clientMessageId)
      announced.get(session)?.delete(clientMessageId)
    },

    isFreshSend,

    prepareForFreshSend: async (sessionId) => {
      const decision = await decide(sessionId, { retireIfIdle: true })
      return decision.kind === 'wait' ? 'wait' : 'ready'
    },

    prepareForQueuedClaim: async (sessionId) => {
      const decision = await decide(sessionId, { retireIfIdle: true })
      return decision.kind === 'wait' ? 'hold-fresh' : 'ready'
    },

    shouldPassAccountMoveCards: async (sessionId) => {
      const decision = await decide(sessionId, { retireIfIdle: false })
      return decision.kind === 'wait'
    },

    commitOrHoldAtDelivery: async (sessionId, child, submission) => {
      const session = sessions.get(sessionId)
      if (!session) {
        return 'stop'
      }
      const rawBody = await session.journal.reads.itemBody(
        agentJournalSubmissionKey(submission.clientMessageId)
      )
      const body = rawBody?.kind === 'message' ? rawBody : null
      if (!isFreshSend(session, submission, body)) {
        return 'ready'
      }
      const decision = await decide(sessionId, {
        expectedChild: child,
        continuingId: submission.clientMessageId,
        retireIfIdle: true
      })
      if (decision.kind === 'ready') {
        return decision.retired || session.child !== child ? 'continue' : 'ready'
      }
      await holdSubmission(sessionId, submission)
      return 'stop'
    },

    checkBeforeEnqueue: async (sessionId, child, submission) => {
      const session = sessions.get(sessionId)
      if (!session) {
        return 'hold'
      }
      const rawBody = await session.journal.reads.itemBody(
        agentJournalSubmissionKey(submission.clientMessageId)
      )
      const body = rawBody?.kind === 'message' ? rawBody : null
      if (!isFreshSend(session, submission, body)) {
        return 'ready'
      }
      const decision = await decide(sessionId, {
        expectedChild: child,
        continuingId: submission.clientMessageId,
        retireIfIdle: false
      })
      if (decision.kind === 'ready') {
        return 'ready'
      }
      return decision.kind === 'retire-needed' ? 'acquire' : 'hold'
    },

    retireForAccountChange: async (sessionId, child, continuingId) => {
      const decision = await decide(sessionId, {
        expectedChild: child,
        continuingId,
        retireIfIdle: true
      })
      return decision.kind === 'ready'
    },

    holdSubmission,

    announceAdmitted: (sessionId, submission, body, joinsRunningTurn) => {
      const session = sessions.get(sessionId)
      const record = deps.store.getRecord(sessionId)
      if (!session || !record || !deps.onMessageAdmitted) {
        return
      }
      if (
        isContinuation(session, submission.clientMessageId) ||
        submission.usageLimitContinuation !== undefined
      ) {
        return
      }
      const seen = announced.get(session) ?? new Set<string>()
      if (seen.has(submission.clientMessageId)) {
        return
      }
      seen.add(submission.clientMessageId)
      announced.set(session, seen)
      try {
        deps.onMessageAdmitted({
          sessionId,
          workspaceId: record.location.workspaceId,
          clientMessageId: submission.clientMessageId,
          body,
          joinsRunningTurn
        })
      } catch (error) {
        deps.logger.warn('announcing an admitted chat message failed', {
          scope: 'account-admission',
          sessionId,
          clientMessageId: submission.clientMessageId,
          error
        })
      }
    },

    closed: (sessionId) => {
      removeWaiting(sessionId)
    },

    dispose: () => {
      disposed = true
      admissionsBySessions.delete(sessions)
      waiting.clear()
      waitingDispatchKeys.clear()
      sessionsByDispatchKey.clear()
      const stop = unsubscribe
      unsubscribe = null
      stop?.()
    }
  }
  admissionsBySessions.set(sessions, admission)
  return admission
}
