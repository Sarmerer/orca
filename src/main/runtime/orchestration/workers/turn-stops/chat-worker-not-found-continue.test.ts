import { afterEach, describe, expect, it } from 'vitest'
import {
  formatOrcaSessionAddress,
  type OrcaSessionId
} from '../../../../../shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '../../../../../shared/agent-session/identity/orca-session-address-test-fixture'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '../../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { acpLaunchSpecFor } from '../../../../acp/launch/acp-launch-registry'
import { acpStructuredAgentDefinition } from '../../../../acp/session/acp-structured-agent-definitions'
import { AcpTimelineTranslator } from '../../../../acp/timeline/acp-timeline-translator'
import { ANTIGRAVITY_ACP_DIALECT } from '../../../../acp/acp-dialects/antigravity-dialect'
import { setStructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionRequestFailure } from '../../../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { structuredAgentsDeclaringNothing } from '../../../../native-chat/agent-session-wire/providers/testing/structured-agent-session-adapter-router.test-fixture'
import { CLAUDE_STRUCTURED_AGENT } from '../../../../claude/structured/claude-structured-agent-definition'
import { CODEX_STRUCTURED_AGENT } from '../../../../codex/structured/launch/codex-structured-agent-definition'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_THREAD as THREAD
} from '../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { createQueuedMessageTestRig } from '../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { OrchestrationDb } from '../../db/orchestration-db'
import '../../db/contract-constants'
import '../../db/messages/mailbox-routing-page'
import '../../db/dispatch-row-writer'
import { escalateChatWorkerError } from './chat-worker-error-escalation'
import { ANTIGRAVITY_NOT_FOUND_WARNING } from './chat-worker-not-found-continue'
import { observeWorker } from './worker-presence-report'

const COORDINATOR = testOrcaSessionId('8d2e4f60-1a3b-4c5d-9e7f-0a1b2c3d4e5f')
const WORKER = testOrcaSessionId('3c1f7a2e-9b4d-4e6a-8f20-6d5b1c9e7a41')

const UNAUTHENTICATED_WARNING = '\u26a0 UNAUTHENTICATED (code 401): Token expired.'
const INVALID_ARGUMENT_WARNING = '\u26a0 INVALID_ARGUMENT (code 400): Corrupted thought signature.'
const QUOTA_WARNING = '\u26a0 RESOURCE_EXHAUSTED (code 429): You exceeded your current quota.'
const OTHER_NOT_FOUND_WARNING = '\u26a0 NOT_FOUND (code 404): Model not found.'

const disposals: (() => Promise<void>)[] = []

afterEach(async () => {
  setStructuredAgentSessionHost(null)
  while (disposals.length > 0) {
    await disposals.pop()!()
  }
})

function translateAntigravityTurn(chunks: string[], promptId = 'prompt-1') {
  const lane = new AcpTimelineTranslator({
    sessionId: THREAD,
    dialect: ANTIGRAVITY_ACP_DIALECT,
    agentName: 'Antigravity'
  })
  try {
    lane.openPrompt(promptId, NOW)
    const events = chunks.flatMap((text) =>
      lane.notification(
        'session/update',
        {
          sessionId: THREAD,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
        },
        NOW + 1
      )
    )
    const ended = lane.promptResult(promptId, { stopReason: 'end_turn' }, NOW + 2)
    return {
      events,
      ending: ended.find((event) => event.type === 'turn.end')
    }
  } finally {
    lane.dispose()
  }
}

async function createSupervisedHarness(options?: {
  agent?: 'antigravity' | 'claude'
  supervised?: boolean
  sessionId?: OrcaSessionId
}) {
  const agent = options?.agent ?? 'antigravity'
  const sessionId = options?.sessionId ?? WORKER
  const supervised = options?.supervised ?? true
  const antigravitySpec = acpLaunchSpecFor('antigravity')!
  const agents = structuredAgentsDeclaringNothing([
    acpStructuredAgentDefinition(antigravitySpec),
    CLAUDE_STRUCTURED_AGENT,
    CODEX_STRUCTURED_AGENT
  ])
  const failures: StructuredAgentSessionRequestFailure[] = []
  let clock = NOW
  const current = await createQueuedMessageTestRig({
    sessionId,
    now: () => clock,
    hostDeps: { agents },
    onRequestFailure: (failure) => failures.push(failure),
    attach:
      agent === 'antigravity'
        ? {
            provider: 'antigravity',
            agent: 'antigravity',
            accountHome: { variable: 'GEMINI_HOME', path: '/private-fixture/antigravity' },
            providerHandle: undefined
          }
        : {
            provider: 'claude',
            agent: 'claude',
            accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/private-fixture/claude' },
            providerHandle: { kind: 'claude', sessionId: THREAD, leafUuid: null }
          }
  })
  const database = new OrchestrationDb(':memory:')
  disposals.push(async () => {
    database.close()
    await current.dispose()
  })
  const { host, store } = current
  await eventually(() =>
    expect(host.collaboratorsForTests().sessions.get(sessionId)?.child?.phase).toBe('ready')
  )
  await store.setSessionTabVisibility(sessionId, true)
  setStructuredAgentSessionHost(host)

  const run = database.createRun({
    objective: 'finish task',
    coordinatorHandle: null,
    coordinatorPaneKey: null,
    coordinatorOrcaSessionId: COORDINATOR
  })
  const task = database.createTask({ runId: run.id, spec: 'implement the fix' })
  const dispatch = supervised
    ? database.createDispatchContext({
        taskId: task.id,
        assigneeHandle: formatOrcaSessionAddress(sessionId),
        creator: { kind: 'session', orcaSessionId: COORDINATOR },
        maxDepth: Number.MAX_SAFE_INTEGER
      })
    : null

  const deps = { getDb: () => database, notify: () => {}, isWaitingForMail: () => false }
  const journal = (await host.conversation(sessionId)).journal
  const fence = () => store.getRecord(sessionId)!.lease.runtimeFence

  async function appendFailedTurnFromNotice(turnId: string, notice: string) {
    const translated = translateAntigravityTurn([`\n${notice}\n`], turnId)
    expect(translated.ending).toMatchObject({ state: 'completed', outcome: 'failure' })
    const statusUpdate = translated.events.find(
      (event): event is Extract<typeof event, { type: 'item.update' }> =>
        event.type === 'item.update' && event.body.kind === 'status'
    )
    expect(statusUpdate).toBeDefined()
    const currentFence = fence()
    const turnKey = { provider: 'orca' as const, clientMessageId: turnId }
    const turnItemId = agentJournalItemKey(turnKey)
    await journal.appendItem(
      turnKey,
      {
        kind: 'turn',
        turnId,
        providerTurnId: turnId,
        state: 'completed',
        outcome: 'failure',
        startedAt: clock,
        completedAt: clock + 1
      },
      { fence: currentFence, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    await journal.appendItem(
      { provider: 'orca', clientMessageId: `${turnId}-status` },
      statusUpdate!.body,
      {
        fence: currentFence,
        turnScope: { kind: 'turn', turnItemId }
      }
    )
    clock += 10
    await eventually(() =>
      expect(failures.some((entry) => entry.kind === 'turn' && entry.id === turnItemId)).toBe(true)
    )
    const failure = failures.find((entry) => entry.kind === 'turn' && entry.id === turnItemId)!
    return { turnItemId, failure }
  }

  function coordinatorMail() {
    return database.db
      .prepare('SELECT id FROM messages WHERE to_handle = ? ORDER BY sequence ASC')
      .all(`run:${run.id}`)
      .map((row) => database.getMessageById(String(row.id))!)
  }

  async function hostContinuations() {
    return (await journal.reads.pendingSubmissions()).filter(({ origin }) => origin === 'host')
  }

  return {
    rig: current,
    host,
    store,
    journal,
    db: database,
    run,
    task,
    dispatch,
    deps,
    fence,
    advanceClock: (ms: number) => {
      clock += ms
    },
    appendFailedTurnFromNotice,
    coordinatorMail,
    hostContinuations
  }
}

describe('supervised Antigravity NOT_FOUND (code 404) one-shot auto-continue', () => {
  it('continues once automatically on exact NOT_FOUND (code 404), is idempotent per failed turn, and escalates a second 404 without looping', async () => {
    const h = await createSupervisedHarness()
    const first = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)

    await escalateChatWorkerError(first.failure, h.deps)
    // Retrying the exact same failed turn is idempotent and does not send a second continue.
    await escalateChatWorkerError(first.failure, h.deps)

    const continues = await h.hostContinuations()
    expect(continues).toHaveLength(1)
    const continueId = continues[0]!.clientMessageId
    const continueBody = await h.journal.reads.submissionBody(continueId)
    expect(continueBody).toMatchObject({
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE }]
    })

    const firstMail = h.coordinatorMail()
    expect(firstMail).toHaveLength(1)
    expect(firstMail[0]!.type).toBe('status')
    expect(firstMail[0]!.body).toContain('Orca continued this worker once automatically')
    expect(firstMail[0]!.body).not.toContain('orchestration send --to dispatch:')
    expect(JSON.parse(firstMail[0]!.payload!)).toMatchObject({
      dispatchId: h.dispatch!.id,
      requestId: first.turnItemId,
      autoContinued: true
    })

    // Complete the continuation turn and run another turn; the one-shot budget does not reset.
    await h.rig.settleAccepted(continueId, 'resumed')
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-2' },
      {
        kind: 'turn',
        turnId: 'turn-2',
        userItemId: agentJournalSubmissionKey(continueId),
        state: 'completed',
        outcome: 'success',
        startedAt: NOW + 20,
        completedAt: NOW + 25
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    h.advanceClock(30)

    const second = await h.appendFailedTurnFromNotice('turn-3', ANTIGRAVITY_NOT_FOUND_WARNING)
    await escalateChatWorkerError(second.failure, h.deps)

    expect(await h.hostContinuations()).toHaveLength(0)
    const allMail = h.coordinatorMail()
    expect(allMail).toHaveLength(2)
    expect(allMail[1]!.type).toBe('escalation')
    expect(allMail[1]!.body).toContain(ANTIGRAVITY_NOT_FOUND_WARNING)
    expect(allMail[1]!.body).toContain(
      'Orca already continued this worker once automatically on this dispatch and will not continue it again.'
    )
    expect(JSON.parse(allMail[1]!.payload!)).toMatchObject({
      dispatchId: h.dispatch!.id,
      autoContinueExhausted: true
    })
  })

  it('never replenishes the budget after a manual resume and long no-output wait, escalating with the already-continued fact', async () => {
    const h = await createSupervisedHarness()
    const first = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    await escalateChatWorkerError(first.failure, h.deps)

    const continues = await h.hostContinuations()
    expect(continues).toHaveLength(1)
    const continueId = continues[0]!.clientMessageId
    await h.rig.settleAccepted(continueId, 'resumed')
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-2' },
      {
        kind: 'turn',
        turnId: 'turn-2',
        userItemId: agentJournalSubmissionKey(continueId),
        state: 'completed',
        outcome: 'success',
        startedAt: NOW + 20,
        completedAt: NOW + 25
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    h.advanceClock(30)

    // Manual resume from the coordinator, followed by a 10+ minute no-output wait before a second 404.
    const manualResume = h.rig.send('manual resume from coordinator', undefined, {
      internal: true,
      from: { kind: 'agent', senders: [], orchestration: null }
    })
    expect(await manualResume.result).toMatchObject({ ok: true })
    await h.rig.settleAccepted(manualResume.id, 'accepted')
    h.advanceClock(10 * 60_000 + 5_000)

    const second = await h.appendFailedTurnFromNotice('turn-3', ANTIGRAVITY_NOT_FOUND_WARNING)
    await escalateChatWorkerError(second.failure, h.deps)

    expect(await h.hostContinuations()).toHaveLength(0)
    const mail = h.coordinatorMail()
    expect(mail).toHaveLength(2)
    expect(mail[1]!.type).toBe('escalation')
    expect(mail[1]!.body).toContain(ANTIGRAVITY_NOT_FOUND_WARNING)
    expect(mail[1]!.body).toContain(
      'Orca already continued this worker once automatically on this dispatch and will not continue it again.'
    )
    expect(JSON.parse(mail[1]!.payload!)).toMatchObject({
      dispatchId: h.dispatch!.id,
      requestId: second.turnItemId,
      autoContinueExhausted: true
    })
  })

  it('retains queued input and delivers it once, in order, after the automatic continuation completes', async () => {
    const h = await createSupervisedHarness()
    const currentFence = h.fence()
    const turnKey = { provider: 'orca' as const, clientMessageId: 'turn-1' }
    const turnItemId = agentJournalItemKey(turnKey)

    // Start turn-1 as running, then queue two user messages while it is active.
    await h.journal.appendItem(
      turnKey,
      {
        kind: 'turn',
        turnId: 'turn-1',
        providerTurnId: 'turn-1',
        state: 'running',
        startedAt: NOW
      },
      { fence: currentFence, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    const queued1 = await h.rig.send('follow-up one', 'queue-if-active').result
    const queued2 = await h.rig.send('follow-up two', 'queue-if-active').result
    if (
      !queued1.ok ||
      !('queued' in queued1.value) ||
      !queued2.ok ||
      !('queued' in queued2.value)
    ) {
      throw new Error('Expected user input to queue while turn-1 is running')
    }
    const card1 = queued1.value.queued.messageId
    const card2 = queued2.value.queued.messageId

    // turn-1 then ends on the exact NOT_FOUND (code 404) warning.
    const failed = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    expect(failed.turnItemId).toBe(turnItemId)
    expect(await h.rig.queuePause()).toEqual({ reason: 'failed' })

    await escalateChatWorkerError(failed.failure, h.deps)

    const continues = await h.hostContinuations()
    expect(continues).toHaveLength(1)
    const continueId = continues[0]!.clientMessageId
    await eventually(async () =>
      expect((await h.rig.submission(continueId))?.handedOverAt).toBeDefined()
    )
    // Neither queued card ran ahead of the continuation.
    expect(await h.rig.handoff(card1)).toBeUndefined()
    expect(await h.rig.handoff(card2)).toBeUndefined()

    // Completing the continuation lifts the failed pause and drains card1, then card2, once each.
    await h.rig.settleAccepted(continueId, 'continued')
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-continue' },
      {
        kind: 'turn',
        turnId: 'turn-continue',
        userItemId: agentJournalSubmissionKey(continueId),
        state: 'completed',
        outcome: 'success',
        startedAt: NOW + 20,
        completedAt: NOW + 25
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    await eventually(async () => expect((await h.rig.handoff(card1))?.handedOverAt).toBeDefined())
    expect(await h.rig.handoff(card2)).toBeUndefined()

    const handoff1 = (await h.rig.handoff(card1))!
    await h.rig.settleAccepted(handoff1.clientMessageId, 'done-1')
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-q1' },
      {
        kind: 'turn',
        turnId: 'turn-q1',
        userItemId: agentJournalSubmissionKey(handoff1.clientMessageId),
        state: 'completed',
        outcome: 'success',
        startedAt: NOW + 30,
        completedAt: NOW + 35
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    await eventually(async () => expect((await h.rig.handoff(card2))?.handedOverAt).toBeDefined())
  })

  it('sends nothing when the worker moved on to a newer turn or presence generation', async () => {
    const h = await createSupervisedHarness()
    const stale = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)

    // Worker moved on to a newer turn in the journal.
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-2' },
      {
        kind: 'turn',
        turnId: 'turn-2',
        state: 'completed',
        outcome: 'success',
        startedAt: NOW + 20,
        completedAt: NOW + 25
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    await escalateChatWorkerError(stale.failure, h.deps)
    expect(await h.hostContinuations()).toHaveLength(0)
    expect(h.coordinatorMail()).toHaveLength(0)

    // Also test movedOnSince via worker presence advancing while the read is in flight.
    const h2 = await createSupervisedHarness()
    const failed = await h2.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    const originalRead = failed.failure.read
    await escalateChatWorkerError(
      {
        ...failed.failure,
        read: async () => {
          observeWorker(
            h2.db,
            { kind: 'local', dispatch: h2.dispatch! },
            { presence: 'working', newTurn: true },
            h2.deps
          )
          return originalRead()
        }
      },
      h2.deps
    )
    expect(await h2.hostContinuations()).toHaveLength(0)
    expect(h2.coordinatorMail()).toHaveLength(0)
  })

  it('sends nothing when the dispatch is settled, stop-requested, person-stopped, or the session is closed', async () => {
    // 1. Settled/cancelled dispatch
    const settled = await createSupervisedHarness()
    const f1 = await settled.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    settled.db.failDispatch(settled.dispatch!.id, 'cancelled by coordinator')
    await escalateChatWorkerError(f1.failure, settled.deps)
    expect(await settled.hostContinuations()).toHaveLength(0)
    expect(settled.coordinatorMail()).toHaveLength(0)

    // 2. Stop requested on dispatch
    const stopping = await createSupervisedHarness()
    const f2 = await stopping.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    stopping.db.isWorkerStopRequested = (id) => id === stopping.dispatch!.id
    await escalateChatWorkerError(f2.failure, stopping.deps)
    expect(await stopping.hostContinuations()).toHaveLength(0)
    expect(stopping.coordinatorMail()).toHaveLength(0)

    // 3. Person stopped/cancelled the chat while the turn was running
    const personStopped = await createSupervisedHarness()
    await personStopped.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-1' },
      {
        kind: 'turn',
        turnId: 'turn-1',
        providerTurnId: 'turn-1',
        state: 'running',
        startedAt: NOW
      },
      { fence: personStopped.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    expect(await personStopped.rig.stop()).toMatchObject({ ok: true })
    const f3 = await personStopped.appendFailedTurnFromNotice(
      'turn-1',
      ANTIGRAVITY_NOT_FOUND_WARNING
    )
    await escalateChatWorkerError(f3.failure, personStopped.deps)
    expect(await personStopped.hostContinuations()).toHaveLength(0)
    expect(personStopped.coordinatorMail()).toHaveLength(0)

    // 4. Session closed (tab hidden and not in background)
    const closed = await createSupervisedHarness()
    const f4 = await closed.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    await closed.store.setSessionTabVisibility(WORKER, false)
    await escalateChatWorkerError(f4.failure, closed.deps)
    expect(await closed.hostContinuations()).toHaveLength(0)
    expect(closed.coordinatorMail()).toHaveLength(0)
  })

  it('never continues human chats, non-404 status codes, other 404 messages, or other agents', async () => {
    // Human chat (no dispatch)
    const human = await createSupervisedHarness({ supervised: false })
    const humanFailure = await human.appendFailedTurnFromNotice(
      'turn-1',
      ANTIGRAVITY_NOT_FOUND_WARNING
    )
    await escalateChatWorkerError(humanFailure.failure, human.deps)
    expect(await human.hostContinuations()).toHaveLength(0)

    // 401, 400, 429, and other 404 warnings on a supervised Antigravity worker
    for (const warning of [
      UNAUTHENTICATED_WARNING,
      INVALID_ARGUMENT_WARNING,
      QUOTA_WARNING,
      OTHER_NOT_FOUND_WARNING
    ]) {
      const h = await createSupervisedHarness()
      const failed = await h.appendFailedTurnFromNotice('turn-1', warning)
      await escalateChatWorkerError(failed.failure, h.deps)
      expect(await h.hostContinuations()).toHaveLength(0)
      const mail = h.coordinatorMail()
      expect(mail).toHaveLength(1)
      expect(mail[0]!.type).toBe('escalation')
    }

    // Non-Antigravity agent with the exact same text
    const claude = await createSupervisedHarness({ agent: 'claude' })
    const claudeFailure = await claude.appendFailedTurnFromNotice(
      'turn-1',
      ANTIGRAVITY_NOT_FOUND_WARNING
    )
    await escalateChatWorkerError(claudeFailure.failure, claude.deps)
    expect(await claude.hostContinuations()).toHaveLength(0)
  })

  it('leaves a normal reply that mentions the warning untouched and ignores multi-line details for auto-continue', async () => {
    for (const reply of [
      `The server returned ${ANTIGRAVITY_NOT_FOUND_WARNING}`,
      `\`\`\`\n${ANTIGRAVITY_NOT_FOUND_WARNING}\n\`\`\``,
      `${ANTIGRAVITY_NOT_FOUND_WARNING}\n\nI retried the request.`
    ]) {
      const { ending } = translateAntigravityTurn([reply])
      expect(ending).toMatchObject({ state: 'completed', outcome: 'success' })
    }

    // A single-newline continuation is treated as multi-line provider detail by the dialect, not an exact 404 match.
    const h = await createSupervisedHarness()
    const multiLine = await h.appendFailedTurnFromNotice(
      'turn-multiline',
      `${ANTIGRAVITY_NOT_FOUND_WARNING}\nExtra provider detail.`
    )
    await escalateChatWorkerError(multiLine.failure, h.deps)
    expect(await h.hostContinuations()).toHaveLength(0)
    const mail = h.coordinatorMail()
    expect(mail).toHaveLength(1)
    expect(mail[0]!.type).toBe('escalation')
  })

  it('enforces the one-shot budget from the session journal even when report persistence fails', async () => {
    const h = await createSupervisedHarness()
    const first = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)

    // Inject transient orchestration DB failure on the coordinator notice write.
    const realInsert = h.db.insertMessage.bind(h.db)
    let failInsert = true
    h.db.insertMessage = (...args) => {
      if (failInsert) {
        throw new Error('SQLITE_BUSY')
      }
      return realInsert(...args)
    }

    await escalateChatWorkerError(first.failure, h.deps)
    const continues = await h.hostContinuations()
    expect(continues).toHaveLength(1)
    expect(h.coordinatorMail()).toHaveLength(0)

    // Settle the continuation turn, then trigger a second distinct 404 while report DB is still empty.
    const continueId = continues[0]!.clientMessageId
    await h.rig.settleAccepted(continueId, 'resumed')
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-2' },
      {
        kind: 'turn',
        turnId: 'turn-2',
        userItemId: agentJournalSubmissionKey(continueId),
        state: 'completed',
        outcome: 'success',
        startedAt: NOW + 20,
        completedAt: NOW + 25
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    h.advanceClock(30)

    const second = await h.appendFailedTurnFromNotice('turn-3', ANTIGRAVITY_NOT_FOUND_WARNING)
    // Even with DB writes still failing (and no message row recorded), a second 404 never continues.
    await escalateChatWorkerError(second.failure, h.deps)
    expect(await h.hostContinuations()).toHaveLength(0)

    // Once DB recovers, a second 404 escalates with the already-continued-once fact and sends no second continue.
    failInsert = false
    await escalateChatWorkerError(second.failure, h.deps)
    expect(await h.hostContinuations()).toHaveLength(0)
    const mail = h.coordinatorMail()
    expect(mail).toHaveLength(1)
    expect(mail[0]!.type).toBe('escalation')
    expect(mail[0]!.body).toContain(
      'Orca already continued this worker once automatically on this dispatch and will not continue it again.'
    )
    expect(JSON.parse(mail[0]!.payload!)).toMatchObject({
      dispatchId: h.dispatch!.id,
      requestId: second.turnItemId,
      autoContinueExhausted: true
    })
  })

  it('withdraws auto-continue if unpaused coordinator mail is already queued ahead of it', async () => {
    const h = await createSupervisedHarness()
    const currentFence = h.fence()
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-1' },
      {
        kind: 'turn',
        turnId: 'turn-1',
        providerTurnId: 'turn-1',
        state: 'running',
        startedAt: NOW
      },
      { fence: currentFence, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    const mail = await h.rig.send('coordinator guidance', 'queue-if-active', {
      internal: true,
      from: {
        kind: 'agent',
        senders: [],
        orchestration: {
          message: 'mail-notice',
          mailbox: `dispatch:${h.dispatch!.id}`,
          dispatchId: h.dispatch!.id,
          messages: [
            { messageId: 'm1', runId: h.run.id, from: formatOrcaSessionAddress(COORDINATOR) }
          ]
        }
      }
    }).result
    if (!mail.ok || !('queued' in mail.value)) {
      throw new Error('Expected coordinator mail to queue while turn-1 is running')
    }
    const mailCardId = mail.value.queued.messageId
    const failed = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    await escalateChatWorkerError(failed.failure, h.deps)

    // No auto-continue was submitted or left queued behind the coordinator mail, and no continued notice was sent.
    const pendingBodies = await Promise.all(
      (await h.hostContinuations()).map((entry) =>
        h.journal.reads.submissionBody(entry.clientMessageId)
      )
    )
    expect(
      pendingBodies.some((body) =>
        body?.blocks.some(
          (block) =>
            block.type === 'text' && block.text === NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
        )
      )
    ).toBe(false)
    expect(h.coordinatorMail()).toHaveLength(0)
    const remainingDrafts = await h.rig.drafts()
    expect(remainingDrafts.every((card) => card.messageId === mailCardId)).toBe(true)
  })

  it('still continues a coordinator-resumed turn after a prior-turn user stop', async () => {
    const h = await createSupervisedHarness()
    // Prior turn was stopped by a person.
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-0' },
      {
        kind: 'turn',
        turnId: 'turn-0',
        providerTurnId: 'turn-0',
        state: 'running',
        startedAt: NOW
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    expect(await h.rig.stop()).toMatchObject({ ok: true })
    await h.journal.appendItem(
      { provider: 'orca', clientMessageId: 'turn-0' },
      {
        kind: 'turn',
        turnId: 'turn-0',
        providerTurnId: 'turn-0',
        state: 'completed',
        outcome: 'cancellation',
        startedAt: NOW,
        completedAt: NOW + 2
      },
      { fence: h.fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    h.advanceClock(10)

    // Coordinator mail resumes the worker on turn-1 (non-person send), which then hits 404.
    const resumed = h.rig.send('resume work', undefined, {
      internal: true,
      from: { kind: 'agent', senders: [], orchestration: null }
    })
    expect(await resumed.result).toMatchObject({ ok: true })
    await h.rig.settleAccepted(resumed.id, 'accepted')
    h.advanceClock(10)

    const failed = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)
    await escalateChatWorkerError(failed.failure, h.deps)

    expect(await h.hostContinuations()).toHaveLength(1)
    const mail = h.coordinatorMail()
    expect(mail).toHaveLength(1)
    expect(mail[0]!.type).toBe('status')
  })

  it('escalates normally instead of dropping the failure if runtimeFence changes before beforeRun', async () => {
    const h = await createSupervisedHarness()
    const failed = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)

    // Simulate runtimeFence bumping after attemptAutoContinue captures expectedRuntimeFence, before beforeRun.
    const realGetRecord = h.store.getRecord.bind(h.store)
    const realSend = h.host.send.bind(h.host)
    let bumped = false
    h.store.getRecord = (id) => {
      const rec = realGetRecord(id)
      if (id === WORKER && rec && bumped) {
        return { ...rec, lease: { ...rec.lease, runtimeFence: rec.lease.runtimeFence + 1 } }
      }
      return rec
    }
    h.host.send = (caller, params) => {
      bumped = true
      return realSend(caller, params)
    }

    try {
      await escalateChatWorkerError(failed.failure, h.deps)
    } finally {
      h.store.getRecord = realGetRecord
      h.host.send = realSend
    }
    expect(await h.hostContinuations()).toHaveLength(0)
    const mail = h.coordinatorMail()
    expect(mail).toHaveLength(1)
    expect(mail[0]!.type).toBe('escalation')
  })

  it('aborts continuation without sending when a context-only worker-stop settles the dispatch mid-beforeRun', async () => {
    const h = await createSupervisedHarness()
    const failed = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)

    // Pause submission-with-tag after beforeRun passes its initial dispatch check, run context-only worker-stop
    // (which settles the Dispatch while leaving the chat open), then release the read.
    const realInput = h.journal.reads.input.bind(h.journal.reads)
    let releaseRead!: () => void
    let readEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      readEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let pausedOnce = false
    h.journal.reads.input = async (operation) => {
      if (!pausedOnce && !Array.isArray(operation) && operation.kind === 'submission-with-tag') {
        pausedOnce = true
        readEntered()
        await gate
      }
      return realInput(operation)
    }

    const run = escalateChatWorkerError(failed.failure, h.deps)
    await entered
    const stop = h.db.beginWorkerStop(h.dispatch!.id, 'test-runtime')
    expect(stop.disposition).toBe('context_only')
    releaseRead()
    try {
      await run
    } finally {
      h.journal.reads.input = realInput
    }

    expect(await h.hostContinuations()).toHaveLength(0)
    expect(h.coordinatorMail()).toHaveLength(0)
  })

  it('refuses continuation inside admitting if a context-only worker-stop settles the dispatch after beforeRun returns', async () => {
    const h = await createSupervisedHarness()
    const failed = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)

    // Settle the dispatch right after beforeRun completes and before the journal admission commit runs.
    const realSend = h.host.send.bind(h.host)
    h.host.send = (caller, params) => {
      const originalBeforeRun = params.beforeRun
      return realSend(caller, {
        ...params,
        beforeRun: async (journal) => {
          await originalBeforeRun?.(journal)
          const stop = h.db.beginWorkerStop(h.dispatch!.id, 'test-runtime')
          expect(stop.disposition).toBe('context_only')
        }
      })
    }

    try {
      await escalateChatWorkerError(failed.failure, h.deps)
    } finally {
      h.host.send = realSend
    }

    expect(await h.hostContinuations()).toHaveLength(0)
    expect(h.coordinatorMail()).toHaveLength(0)
  })

  it('sends no coordinator mail on a same-turn tag hit if a context-only worker-stop settles the dispatch mid-lookup', async () => {
    const h = await createSupervisedHarness()
    const first = await h.appendFailedTurnFromNotice('turn-1', ANTIGRAVITY_NOT_FOUND_WARNING)

    // First attempt admits continuation into journal while coordinator mail write fails.
    const realInsert = h.db.insertMessage.bind(h.db)
    let failInsert = true
    h.db.insertMessage = (...args) => {
      if (failInsert) {
        throw new Error('SQLITE_BUSY')
      }
      return realInsert(...args)
    }
    await escalateChatWorkerError(first.failure, h.deps)
    expect(await h.hostContinuations()).toHaveLength(1)
    expect(h.coordinatorMail()).toHaveLength(0)
    failInsert = false
    // Advance the clock so the retry mints a fresh operation ID and reaches beforeRun's submission-with-tag lookup.
    h.advanceClock(10)

    // Retry the same 404, pause submission-with-tag, settle via context-only worker-stop, then release.
    const realInput = h.journal.reads.input.bind(h.journal.reads)
    let releaseRead!: () => void
    let readEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      readEntered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let pausedOnce = false
    h.journal.reads.input = async (operation) => {
      if (!pausedOnce && !Array.isArray(operation) && operation.kind === 'submission-with-tag') {
        pausedOnce = true
        readEntered()
        await gate
      }
      return realInput(operation)
    }

    const retry = escalateChatWorkerError(first.failure, h.deps)
    await entered
    const stop = h.db.beginWorkerStop(h.dispatch!.id, 'test-runtime')
    expect(stop.disposition).toBe('context_only')
    releaseRead()
    try {
      await retry
    } finally {
      h.journal.reads.input = realInput
      h.db.insertMessage = realInsert
    }

    expect(await h.hostContinuations()).toHaveLength(1)
    expect(h.coordinatorMail()).toHaveLength(0)
  })
})
