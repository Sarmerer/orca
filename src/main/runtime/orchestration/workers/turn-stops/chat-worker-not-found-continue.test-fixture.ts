import { expect } from 'vitest'
import {
  formatOrcaSessionAddress,
  type OrcaSessionId
} from '../../../../../shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '../../../../../shared/agent-session/identity/orca-session-address-test-fixture'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalItemKey } from '../../../../../shared/agent-session/journal/agent-session-journal-item-key'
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

export const COORDINATOR = testOrcaSessionId('8d2e4f60-1a3b-4c5d-9e7f-0a1b2c3d4e5f')
export const WORKER = testOrcaSessionId('3c1f7a2e-9b4d-4e6a-8f20-6d5b1c9e7a41')

const disposals: (() => Promise<void>)[] = []

export async function disposeSupervisedHarnesses(): Promise<void> {
  setStructuredAgentSessionHost(null)
  while (disposals.length > 0) {
    await disposals.pop()!()
  }
}

export function translateAntigravityTurn(chunks: string[], promptId = 'prompt-1') {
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

export async function createSupervisedHarness(options?: {
  agent?: 'antigravity' | 'claude'
  supervised?: boolean
  sessionId?: OrcaSessionId
  queuedAgentMessageOwed?: NonNullable<
    NonNullable<Parameters<typeof createQueuedMessageTestRig>[0]>['hostDeps']
  >['queuedAgentMessageOwed']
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
    hostDeps: {
      agents,
      ...(options?.queuedAgentMessageOwed
        ? { queuedAgentMessageOwed: options.queuedAgentMessageOwed }
        : {})
    },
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
    try {
      database.close()
    } catch {
      // Test may close the DB explicitly to exercise shutdown teardown.
    }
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
      { fence: currentFence, turnScope: { kind: 'turn', turnItemId } }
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

  async function enqueueQueuedCoordinatorMail(text: string, turnId = 'turn-1') {
    await journal.appendItem(
      { provider: 'orca', clientMessageId: turnId },
      { kind: 'turn', turnId, providerTurnId: turnId, state: 'running', startedAt: NOW },
      { fence: fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    const mail = await current.send(text, 'queue-if-active', {
      internal: true,
      from: {
        kind: 'agent',
        senders: [],
        orchestration: {
          message: 'mail-notice',
          mailbox: `dispatch:${dispatch!.id}`,
          dispatchId: dispatch!.id,
          messages: [
            { messageId: 'm1', runId: run.id, from: formatOrcaSessionAddress(COORDINATOR) }
          ]
        }
      }
    }).result
    if (!mail.ok || !('queued' in mail.value)) {
      throw new Error(`Expected coordinator mail to queue while ${turnId} is running`)
    }
    return mail.value.queued.messageId
  }

  function appendTurn(
    turnId: string,
    body:
      | { state: 'running'; startedAt?: number }
      | {
          state: 'completed'
          outcome: 'success' | 'failure' | 'cancellation'
          startedAt?: number
          completedAt?: number
        }
  ) {
    return journal.appendItem(
      { provider: 'orca', clientMessageId: turnId },
      {
        kind: 'turn',
        turnId,
        providerTurnId: turnId,
        ...body,
        startedAt: body.startedAt ?? clock,
        ...(body.state === 'completed' ? { completedAt: body.completedAt ?? clock + 1 } : {})
      },
      { fence: fence(), turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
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
    appendTurn,
    appendFailedTurnFromNotice,
    enqueueQueuedCoordinatorMail,
    coordinatorMail,
    hostContinuations
  }
}

export function pauseNextTagLookup(h: Awaited<ReturnType<typeof createSupervisedHarness>>) {
  const realInput = h.journal.reads.input.bind(h.journal.reads)
  const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>()
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  let paused = false
  h.journal.reads.input = async (operation) => {
    const isTagLookup =
      !Array.isArray(operation) &&
      (operation.kind === 'submission-with-tag' ||
        ('reads' in operation &&
          operation.reads.some((read) => read.kind === 'submission-with-tag')))
    if (!paused && isTagLookup) {
      paused = true
      markEntered()
      await gate
    }
    return realInput(operation)
  }
  return {
    entered,
    release,
    restore: () => Object.assign(h.journal.reads, { input: realInput })
  }
}

export function appendCompletedTurnAfterPreflight(
  h: Awaited<ReturnType<typeof createSupervisedHarness>>,
  turnId: string,
  onSend?: () => void
) {
  const realSend = h.host.send.bind(h.host)
  h.host.send = (caller, params) => {
    onSend?.()
    return realSend(caller, {
      ...params,
      beforeRun: async (journal, signal) => {
        await params.beforeRun?.(journal, signal)
        await h.appendTurn(turnId, { state: 'completed', outcome: 'success' })
      }
    })
  }
}
