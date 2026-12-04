import { afterEach, expect, it, vi } from 'vitest'
import type { AgentChildWorkView } from '../../../../../shared/agent-status/child-work/agent-status-child-work-view'
import { agentSessionMessagePayload } from '../../../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION,
  HOST_TEST_THREAD as THREAD,
  hostTestMessage,
  hostTestOperationId
} from './structured-agent-session-host-test-data.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'
import { appendUsageLimitedTurn } from './structured-agent-session-usage-limited-turn.test-fixture'
import { childRecord } from '../../recovery/testing/structured-agent-session-restart-resume.test-fixture'
import { releaseIdleChatsOnOtherAccount } from '../structured-agent-session-account-switch'
import { moveChatsToSelectedAccount } from '../structured-agent-session-saved-account-switch'
import type {
  AdmittedMessage,
  StructuredAgentSessionAccountMoveEdge
} from '../structured-agent-session-host-types'
import { readAgentAccountSwitchFrame } from '../../../../../shared/native-chat/transcript/notices/agent-account-switch-notice'
import { agentSessionFailureFact } from '../../../../../shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '../../../../../shared/agent-session/failures/agent-session-failure-words'

let rig: QueuedMessageTestRig | undefined
afterEach(async () => rig?.dispose())

const home = (path: string) => ({ variable: 'CLAUDE_CONFIG_DIR', path })
const settledTask = () =>
  childRecord({ id: 'task-a', kind: 'command', state: 'done', settledAt: NOW + 60_000 })

/** A Claude chat (a bot's Chat, as the host sees it) with one finished turn on account A. Its agent
 *  launches under whichever folder is selected when it starts; the selection lookup captures the
 *  folder first and may then be held, as the real one waits on file reads. */
async function idleClaudeChat(autoContinueClock?: () => number) {
  await rig?.dispose()
  let selected = '/homes/a'
  let held: { gate: Promise<void>; reached: () => void } | null = null
  let childWork: AgentChildWorkView[] = []
  const accountMoveListeners = new Set<(edge: StructuredAgentSessionAccountMoveEdge) => void>()
  const current = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    ...(autoContinueClock
      ? {
          now: autoContinueClock,
          usageLimitAutoContinue: {
            isEnabled: () => true,
            isWorkspaceAsleep: () => false,
            subscribe: () => () => {}
          }
        }
      : {}),
    acquiredAccountHome: () => home(selected),
    hostDeps: {
      accountMoveWakes: {
        selection: () => [selected],
        dispatchKey: (id) => id,
        subscribe: (listener) => {
          accountMoveListeners.add(listener)
          return () => accountMoveListeners.delete(listener)
        }
      },
      statusSink: { publish: () => {}, forget: () => {}, readChildWork: () => childWork }
    }
  })
  rig = current
  current.host.deps.launchAccountHome = async () => {
    const captured = home(selected)
    if (held) {
      held.reached()
      await held.gate
    }
    return captured
  }
  await current.settleAccepted(await current.workingSend(), 'one')
  // Idle: the first send's delivery has finished, so a switch does not leave the agent to it.
  await eventually(() =>
    expect(current.host.collaboratorsForTests().conversationDelivery.loop.isRunning(SESSION)).toBe(
      false
    )
  )
  const journal = () => current.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  return {
    rig: current,
    child: () => current.host.collaboratorsForTests().sessions.get(SESSION)?.child,
    conversation: () => current.store.getRecord(SESSION)?.providerHandleChain.at(-1)?.handle,
    select: (path: string) => {
      selected = path
      accountMoveListeners.forEach((listener) => listener({ kind: 'account' }))
    },
    dispatchEnded: (id: string) =>
      accountMoveListeners.forEach((listener) => listener({ kind: 'dispatch', ended: [id] })),
    accountMoveListenerCount: () => accountMoveListeners.size,
    /** What the switch's listener does for this host's chats, told of a selection still committed
     *  while `committed` says so. */
    moveChats: (committed: () => boolean = () => true) =>
      releaseIdleChatsOnOtherAccount(current.host, 'claude', committed),
    /** Holds the selection lookup once it captured its folder; `parked` settles when it has. */
    holdLookup: () => {
      const gate = Promise.withResolvers<void>()
      const parked = Promise.withResolvers<void>()
      held = { gate: gate.promise, reached: parked.resolve }
      return {
        parked: parked.promise,
        release: () => {
          held = null
          gate.resolve()
        }
      }
    },
    childWork: (next: AgentChildWorkView[]) => {
      childWork = next
    },
    /** The agent's last turn ended on its account's usage limit. */
    hitUsageLimit: () =>
      appendUsageLimitedTurn(journal(), {
        fence: 1,
        resetsAt: NOW + 60_001,
        name: 'spent',
        at: NOW + 1
      }),
    journal,
    openTurn: async () => {
      current
        .providerEvents()
        .appendItem(
          { provider: 'claude', sessionId: THREAD, uuid: 'working' },
          { kind: 'turn', turnId: 'working', state: 'running' },
          { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
        )
      await current.host.flushStreamedEvents(SESSION)
    },
    /** A send after the stop, on the fence it left, as a chat view or a bot's dispatch reads it. */
    sendAfterStop: async () => {
      const fence = current.store.getConversation(SESSION)!.currentFence
      const { id, result } = current.send('and then?', undefined, { fence })
      expect(await result).toMatchObject({ ok: true })
      await eventually(async () =>
        expect((await current.submission(id))?.handedOverAt).toBeDefined()
      )
    }
  }
}

it('stops an idle chat agent on the outgoing account at the switch, then resumes its conversation on the new one', async () => {
  const chat = await idleClaudeChat()
  const conversation = chat.conversation()
  expect(chat.child()?.accountHome).toEqual(home('/homes/a'))

  chat.select('/homes/b')
  await chat.moveChats()
  // Before any send: the process that held the old account is gone.
  expect(chat.child()).toBeNull()

  const starts = chat.rig.starts.mock.calls.length
  await chat.sendAfterStop()
  expect(chat.rig.starts.mock.calls.length).toBe(starts + 1)
  expect(chat.child()?.accountHome).toEqual(home('/homes/b'))
  expect(chat.conversation()).toEqual(conversation)
})

it('lets a running turn finish on its account', async () => {
  const chat = await idleClaudeChat()
  await chat.rig.workingSend()
  await chat.openTurn()
  const running = chat.child()
  chat.select('/homes/b')
  await chat.moveChats()
  expect(chat.child()).toBe(running)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

it('does not deliver a fresh send to the outgoing account when selection and Dispatch race before delivery commitment', async () => {
  const chat = await idleClaudeChat()
  await chat.hitUsageLimit()
  let dispatchOpen = false
  const admitted: AdmittedMessage[] = []
  const { host } = chat.rig
  host.deps.hasOpenDispatch = () => dispatchOpen
  host.deps.onMessageAdmitted = (message) => {
    admitted.push(message)
  }
  // Switch account and open a Dispatch right after initial send admission commits, before delivery binds a child.
  const journal = chat.journal()
  const write = journal.write.bind(journal)
  journal.write = (async (...args) => {
    const result = await write(...args)
    if (args[0].kind === 'send-admission') {
      chat.select('/homes/b')
      dispatchOpen = true
    }
    return result
  }) as typeof journal.write
  const recipientFences = (text: string) =>
    chat.rig.dispatch.mock.calls
      .filter(([input]) => JSON.stringify(input.body.blocks).includes(text))
      .map(([input]) => input.fence)

  const sent = chat.rig.send('Update staging')
  expect(await sent.result).toMatchObject({ ok: true })
  await eventually(async () =>
    expect((await chat.rig.drafts()).length + recipientFences('Update staging').length).toBe(1)
  )
  expect(recipientFences('Update staging')).toEqual([])
  expect(admitted).toEqual([])
  expect(await chat.rig.queuePause()).toBeNull()
  expect(chat.accountMoveListenerCount()).toBe(1)

  const row = await journal.queuedMessages.get(sent.id)
  expect(row?.state).toBe('waiting')
  const fields = {
    messageId: sent.id,
    expectedBodyFingerprint: row!.fingerprint,
    text: 'Update production'
  }
  expect(
    await host.queuedMessageUpdate(QUEUED_RIG_CALLER, {
      envelope: chat.rig.envelope(
        fields,
        'agentSession.queuedMessageUpdate',
        hostTestOperationId()
      ),
      ...fields
    })
  ).toMatchObject({ ok: true, value: { status: 'updated' } })

  dispatchOpen = false
  chat.dispatchEnded(SESSION)
  const deliveries = () =>
    chat.rig.dispatch.mock.calls
      .map(([input]) => input)
      .filter((input) => JSON.stringify(input.body.blocks).includes('Update '))
  await eventually(() => expect(deliveries()).toHaveLength(1))
  expect(deliveries()[0]).toMatchObject({
    fence: chat.child()?.fence,
    body: { blocks: [{ type: 'text', text: 'Update production' }] }
  })
  expect(chat.child()?.accountHome).toEqual(home('/homes/b'))
  expect(admitted).toHaveLength(1)
  expect(admitted[0]).toMatchObject({
    sessionId: SESSION,
    clientMessageId: deliveries()[0]!.clientMessageId,
    body: { blocks: [{ type: 'text', text: 'Update production' }] }
  })
  expect(chat.accountMoveListenerCount()).toBe(0)
})

it('queues a fresh send without announcing admission when a Dispatch opens during account lookup', async () => {
  const chat = await idleClaudeChat()
  await chat.hitUsageLimit()
  chat.select('/homes/b')
  let dispatchOpen = false
  const admitted: AdmittedMessage[] = []
  const { host } = chat.rig
  host.deps.hasOpenDispatch = () => dispatchOpen
  host.deps.onMessageAdmitted = (message) => {
    admitted.push(message)
  }
  const readHome = host.deps.launchAccountHome!
  host.deps.launchAccountHome = async (...args) => {
    const resolved = await readHome(...args)
    dispatchOpen = true
    return resolved
  }

  const sent = chat.rig.send('Ship after dispatch')
  expect(await sent.result).toMatchObject({ ok: true, value: { queued: { messageId: sent.id } } })
  expect(admitted).toEqual([])
  expect(
    chat.rig.dispatch.mock.calls.filter(([input]) =>
      JSON.stringify(input.body.blocks).includes('Ship after dispatch')
    )
  ).toEqual([])

  host.deps.launchAccountHome = readHome
  dispatchOpen = false
  chat.dispatchEnded(SESSION)
  await eventually(() =>
    expect(
      chat.rig.dispatch.mock.calls.filter(([input]) =>
        JSON.stringify(input.body.blocks).includes('Ship after dispatch')
      )
    ).toHaveLength(1)
  )
  expect(chat.child()?.accountHome).toEqual(home('/homes/b'))
  expect(admitted).toHaveLength(1)
})

it('sends a fresh message once on the selected account after a failed worker dispatch closes', async () => {
  const chat = await idleClaudeChat()
  await chat.hitUsageLimit()
  let dispatchOpen = true
  const admitted: AdmittedMessage[] = []
  chat.rig.host.deps.hasOpenDispatch = () => dispatchOpen
  chat.rig.host.deps.onMessageAdmitted = (message) => {
    admitted.push(message)
  }
  chat.select('/homes/b')
  await chat.moveChats()

  const text = 'Start the next task on the selected account'
  const moves = () =>
    chat.rig.dispatch.mock.calls
      .filter(([input]) => JSON.stringify(input.body.blocks).includes(text))
      .map(([input]) => input.fence)
  const sent = chat.rig.send(text)
  expect(await sent.result).toMatchObject({ ok: true, value: { queued: { messageId: sent.id } } })
  expect(moves()).toEqual([])
  expect(admitted).toEqual([])
  expect(await chat.rig.drafts()).toEqual([{ messageId: sent.id, state: 'waiting' }])
  expect(await chat.rig.queuePause()).toBeNull()

  dispatchOpen = false
  chat.dispatchEnded(SESSION)
  await eventually(() => expect(moves()).toEqual([chat.child()?.fence]))
  expect(chat.child()?.accountHome).toEqual(home('/homes/b'))
  expect(admitted).toHaveLength(1)
  expect(chat.accountMoveListenerCount()).toBe(0)
})

it('waits for a delayed background wake-up before sending on the selected account', async () => {
  const chat = await idleClaudeChat(() => NOW + 131_000)
  chat.childWork([{ ...settledTask(), settledAt: NOW + 1_000 }])
  chat.select('/homes/b')
  const sent = chat.rig.send('Next task after the background result')
  expect(await sent.result).toMatchObject({
    ok: true,
    value: { queued: { messageId: sent.id } }
  })
  expect(chat.child()?.accountHome).toEqual(home('/homes/a'))

  await chat.journal().appendItem(
    { provider: 'orca', clientMessageId: 'delayed-wake-up' },
    {
      kind: 'turn',
      turnId: 'delayed-wake-up',
      state: 'completed',
      outcome: 'success',
      completedAt: NOW + 131_000
    },
    { fence: chat.child()!.fence, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
  )
  await eventually(async () =>
    expect((await chat.rig.handoff(sent.id))?.handedOverAt).toBeDefined()
  )
  expect(chat.child()?.accountHome).toEqual(home('/homes/b'))
})

it('lets manual Continue settle the old account’s owed wake-up ahead of the held fresh send', async () => {
  const chat = await idleClaudeChat()
  await chat.hitUsageLimit()
  chat.childWork([settledTask()])
  chat.select('/homes/b')
  const admitted: AdmittedMessage[] = []
  chat.rig.host.deps.onMessageAdmitted = (message) => {
    admitted.push(message)
  }
  const sent = chat.rig.send('Next task after settlement')
  expect(await sent.result).toMatchObject({ ok: true, value: { queued: { messageId: sent.id } } })
  const cut = await chat.journal().reads.usageLimitCut()
  expect(cut).not.toBeNull()
  const body = hostTestMessage('Continue the previous turn')
  const fields = {
    body: agentSessionMessagePayload(body),
    usageLimitContinuationOfTurnItemId: cut!.turnItemId
  }
  const id = hostTestOperationId()
  expect(
    await chat.rig.host.send(QUEUED_RIG_CALLER, {
      envelope: chat.rig.envelope(fields, 'agentSession.send', id),
      ...fields,
      body,
      userSend: true
    })
  ).toMatchObject({ ok: true, value: { clientMessageId: id } })
  await eventually(async () => expect((await chat.rig.submission(id))?.handedOverAt).toBeDefined())
  expect(chat.child()?.accountHome).toEqual(home('/homes/a'))
  expect(await chat.rig.drafts()).toEqual([{ messageId: sent.id, state: 'waiting' }])
  expect(admitted).toEqual([])
})

it('does not starve outgoing Dispatch settlement mail while a fresh send waits for the selected account', async () => {
  const chat = await idleClaudeChat()
  let dispatchOpen = true
  chat.rig.host.deps.hasOpenDispatch = () => dispatchOpen
  chat.select('/homes/b')

  const fresh = chat.rig.send('Fresh work for account B')
  expect(await fresh.result).toMatchObject({
    ok: true,
    value: { queued: { messageId: fresh.id } }
  })
  // Even while the user holds an edit lease on the waiting fresh card, outgoing mail still settles.
  await chat.journal().queuedMessages.editLeases.hold(fresh.id, 1, 'editor-1')

  const mail = chat.rig.send('Worker finished dispatch', 'queue-if-active', {
    internal: true,
    from: {
      kind: 'agent',
      senders: [{ name: 'worker-1' }],
      orchestration: { message: 'mail-notice', runId: 'run-1', taskId: 'task-1' }
    }
  })
  expect(await mail.result).toMatchObject({ ok: true })
  await eventually(() =>
    expect(
      chat.rig.dispatch.mock.calls.filter(([input]) =>
        JSON.stringify(input.body.blocks).includes('Worker finished dispatch')
      )
    ).toHaveLength(1)
  )
  const mailCall = chat.rig.dispatch.mock.calls.find(([input]) =>
    JSON.stringify(input.body.blocks).includes('Worker finished dispatch')
  )!
  expect(mailCall[0].fence).toBe(1)
  expect(chat.child()?.accountHome).toEqual(home('/homes/a'))
  expect(
    chat.rig.dispatch.mock.calls.filter(([input]) =>
      JSON.stringify(input.body.blocks).includes('Fresh work for account B')
    )
  ).toEqual([])
  dispatchOpen = false
})

it('adds no polling timers while waiting on an account move and announces one admission per send across 100 and 1,000 queued sends', async () => {
  const chat = await idleClaudeChat()
  let dispatchOpen = true
  const admitted: AdmittedMessage[] = []
  chat.rig.host.deps.hasOpenDispatch = () => dispatchOpen
  chat.rig.host.deps.onMessageAdmitted = (message) => {
    admitted.push(message)
  }
  chat.select('/homes/b')

  const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
  try {
    const first = chat.rig.send('Wait without polling')
    expect(await first.result).toMatchObject({
      ok: true,
      value: { queued: { messageId: first.id } }
    })
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  } finally {
    setIntervalSpy.mockRestore()
    setTimeoutSpy.mockRestore()
  }
  expect(admitted).toEqual([])

  // Scale check: 100 and 1,000 queued cards on the waiting chat produce zero premature admissions.
  const journal = chat.journal()
  for (let i = 1; i < 100; i += 1) {
    await journal.queuedMessages.insert({
      messageId: `queued-100-${i}`,
      body: hostTestMessage(`batch 100 #${i}`),
      deliveryMode: 'queue',
      unattended: false
    })
  }
  expect((await journal.queuedMessages.list()).filter((c) => c.state === 'waiting')).toHaveLength(
    100
  )
  expect(admitted).toEqual([])

  for (let i = 100; i < 1_000; i += 1) {
    await journal.queuedMessages.insert({
      messageId: `queued-1000-${i}`,
      body: hostTestMessage(`batch 1000 #${i}`),
      deliveryMode: 'queue',
      unattended: false
    })
  }
  expect((await journal.queuedMessages.list()).filter((c) => c.state === 'waiting')).toHaveLength(
    1_000
  )
  expect(admitted).toEqual([])

  // Once the Dispatch closes, the head card commits once on /homes/b with exactly one admission.
  dispatchOpen = false
  chat.dispatchEnded(SESSION)
  await eventually(() => expect(admitted).toHaveLength(1))
  expect(chat.child()?.accountHome).toEqual(home('/homes/b'))
  expect(admitted[0]?.body).toMatchObject({ blocks: [{ type: 'text', text: 'Wait without polling' }] })
  expect(chat.accountMoveListenerCount()).toBe(0)
})

it('keeps an agent that owes its lead a wake-up when its last turn ended normally', async () => {
  const chat = await idleClaudeChat()
  const waiting = chat.child()
  chat.childWork([settledTask()])
  chat.select('/homes/b')
  await chat.moveChats()
  expect(chat.child()).toBe(waiting)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

it('keeps an agent that owes a wake-up even when a usage limit ended its last turn', async () => {
  const chat = await idleClaudeChat()
  const waiting = chat.child()
  chat.childWork([settledTask()])
  // A resumed agent is not reliably handed a finished task's result, so the wake-up keeps it.
  await chat.hitUsageLimit()
  chat.select('/homes/b')
  await chat.moveChats()
  expect(chat.child()).toBe(waiting)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

/** A limited chat whose agent, while `open()` says so, holds work no send would replace it over. */
async function limitedChatMovingToB() {
  let clock = NOW
  const chat = await idleClaudeChat(() => clock)
  await chat.rig.store.setSessionTabVisibility(SESSION, true)
  await chat.hitUsageLimit()
  const open = vi.fn(() => false)
  chat.rig.host.deps.adapter.holdsDispatch = open
  chat.select('/homes/b')
  return {
    chat,
    open,
    advance: (ms: number) => {
      clock += ms
    },
    hostSends: async () =>
      (await chat.journal().reads.pendingSubmissions()).filter((s) => s.origin === 'host')
  }
}

it('holds automatic continuation on the limited account while its agent has open work', async () => {
  const { chat, open, advance, hostSends } = await limitedChatMovingToB()
  const { host } = chat.rig
  const conversation = chat.conversation()
  open.mockReturnValue(true)
  advance(20_000)

  await host.usageLimitContinue.tick()
  const schedule = await host.readUsageLimitContinue(SESSION)
  expect(schedule).toMatchObject({ resetsAt: NOW + 60_001, state: 'scheduled' })
  expect(schedule?.continueAt).toBeUndefined()

  advance(15_000)
  await host.usageLimitContinue.tick()
  expect(await hostSends()).toEqual([])
  expect(chat.child()?.accountHome).toEqual(home('/homes/a'))

  open.mockReturnValue(false)
  await host.usageLimitContinue.tick()
  advance(15_000)
  await host.usageLimitContinue.tick()
  await eventually(() => expect(chat.child()?.accountHome).toEqual(home('/homes/b')))
  expect(chat.conversation()).toEqual(conversation)
})

it('defers an early continuation when the agent opens work after the pass that freed it', async () => {
  const { chat, open, advance, hostSends } = await limitedChatMovingToB()
  const { host } = chat.rig
  advance(20_000)
  await host.usageLimitContinue.tick()
  expect((await host.readUsageLimitContinue(SESSION))?.continueAt).toBe(NOW + 20_000)

  advance(15_000)
  open.mockClear()
  // The pass still finds the agent free; the check just before the send does not.
  open.mockReturnValueOnce(false).mockReturnValue(true)
  await host.usageLimitContinue.tick()
  expect(await hostSends()).toEqual([])
  expect(open).toHaveBeenCalledTimes(2)
  expect(chat.child()?.accountHome).toEqual(home('/homes/a'))
})

it('does not hold the move on a wake-up the limited agent may never run', async () => {
  const { chat, advance } = await limitedChatMovingToB()
  const { host } = chat.rig
  chat.childWork([{ ...settledTask(), settledAt: NOW + 2 }])
  advance(20_000)

  await host.usageLimitContinue.tick()
  expect((await host.readUsageLimitContinue(SESSION))?.continueAt).toBe(NOW + 20_000)
})

it('keeps the agent when the selection changes again while its lookup waits', async () => {
  const chat = await idleClaudeChat()
  const idle = chat.child()
  let revision = 1
  chat.select('/homes/b')
  const lookup = chat.holdLookup()
  const told = revision
  const moving = chat.moveChats(() => revision === told)
  await lookup.parked
  // The lookup already captured B; B-to-A commits before it answers.
  chat.select('/homes/a')
  revision += 1
  lookup.release()
  await moving
  expect(chat.child()).toBe(idle)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

it('keeps the agent when the lookup read a selection that was still pending and then rolled back', async () => {
  const chat = await idleClaudeChat()
  const idle = chat.child()
  let pending = false
  // An earlier switch's run reads while a later select to B is saved but not yet in effect.
  pending = true
  chat.select('/homes/b')
  const lookup = chat.holdLookup()
  const moving = chat.moveChats(() => !pending)
  await lookup.parked
  // That select fails and restores A; its own recheck run follows.
  chat.select('/homes/a')
  lookup.release()
  await moving
  pending = false
  expect(chat.child()).toBe(idle)
  await chat.moveChats()
  expect(chat.child()).toBe(idle)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

it('keeps the agent when its provider opens a turn while the lookup waits', async () => {
  const chat = await idleClaudeChat()
  const idle = chat.child()
  chat.select('/homes/b')
  const lookup = chat.holdLookup()
  const moving = chat.moveChats()
  await lookup.parked
  // A task notification wakes the lead before the lookup answers.
  await chat.openTurn()
  lookup.release()
  await moving
  expect(chat.child()).toBe(idle)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

it('keeps an agent a send already replaced on the new account', async () => {
  const chat = await idleClaudeChat()
  chat.select('/homes/b')
  await chat.rig.settleAccepted(await chat.rig.workingSend(), 'two')
  const replaced = chat.child()
  expect(replaced?.accountHome).toEqual(home('/homes/b'))
  const closes = chat.rig.closeSession.mock.calls.length
  await chat.moveChats()
  expect(chat.child()).toBe(replaced)
  expect(chat.rig.closeSession.mock.calls.length).toBe(closes)
})

it("keeps the agent when its provider's new turn has not reached the journal yet", async () => {
  const chat = await idleClaudeChat()
  const idle = chat.child()
  const journal = chat.journal()
  // The provider opens a turn on its own; its write into the journal is held before it commits.
  const write = Promise.withResolvers<void>()
  const appendSteps = journal.appendSteps.bind(journal)
  journal.appendSteps = async (...steps) => {
    await write.promise
    return appendSteps(...steps)
  }
  chat.rig
    .providerEvents()
    .appendItem(
      { provider: 'claude', sessionId: THREAD, uuid: 'autonomous' },
      { kind: 'turn', turnId: 'autonomous', state: 'running' },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
  try {
    chat.select('/homes/b')
    let settled = false
    const moved = chat.moveChats().then(() => {
      settled = true
    })
    // A stop here could wait on the held write: look once the check ended or marked the agent.
    await vi.waitFor(() => expect(settled || chat.child()?.close !== undefined).toBe(true))
    void moved
    expect(chat.child()).toBe(idle)
    expect(chat.child()?.close).toBeUndefined()
    expect(chat.rig.closeSession).not.toHaveBeenCalled()
  } finally {
    write.resolve()
  }
  await chat.rig.host.flushStreamedEvents(SESSION)
})

it('keeps the agent when the journal moves under its work read, without holding up a send', async () => {
  const chat = await idleClaudeChat()
  const idle = chat.child()
  const journal = chat.journal()
  // Every early child-work read sees the journal move under it, as provider output streaming in does.
  let moving = 20
  const work = journal.reads.work
  journal.reads.work = async (request) => {
    const answer = await work(request)
    if (request.operation.kind === 'child-work' && moving > 0) {
      moving -= 1
      await journal.appendItem(
        { provider: 'orca', clientMessageId: `streamed-${moving}` },
        {
          kind: 'status',
          ...agentSessionFailureWords(agentSessionFailureFact('providerRetrying'), {
            surface: 'row'
          })
        },
        { fence: 1, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
      )
    }
    return answer
  }
  chat.select('/homes/b')
  await chat.moveChats()
  // Uncertain evidence keeps the agent; the check does not wait for the journal to settle.
  expect(chat.child()).toBe(idle)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
  const { result } = chat.rig.send('meanwhile')
  expect(await result).toMatchObject({ ok: true })
})

it('asks only whether a send is queued, without reading the recoverable sends', async () => {
  const chat = await idleClaudeChat()
  const journal = chat.journal()
  const input = vi.spyOn(journal.reads, 'input')
  // A selection that changes nothing for this chat: the check runs and stops nothing, so every
  // read seen here is its own.
  const idle = chat.child()
  await chat.moveChats()
  const asked = input.mock.calls.map(([operation]) => operation.kind)
  expect(asked).toContain('first-queued')
  expect(asked).not.toContain('recoverable-submissions')
  expect(chat.child()).toBe(idle)
})

it('keeps the agent when a background task settles after its check, before it is marked closing', async () => {
  const chat = await idleClaudeChat()
  const idle = chat.child()
  // The task's result reaches the chat's child-work status (no journal row) as the stop begins.
  const requireWritableRecord = chat.rig.store.requireWritableRecord.bind(chat.rig.store)
  vi.spyOn(chat.rig.store, 'requireWritableRecord').mockImplementation((sessionId) => {
    chat.childWork([settledTask()])
    return requireWritableRecord(sessionId)
  })
  chat.select('/homes/b')
  await chat.moveChats()
  expect(chat.child()).toBe(idle)
  expect(chat.child()?.close).toBeUndefined()
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

/** An idle chat whose agent keeps one home, telling saved accounts apart only by the key each
 *  start records (agy's accounts swap one login inside that home). */
async function idleChatOnSavedAccount() {
  await rig?.dispose()
  let selected = 'account-a'
  const current = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    accountKey: () => selected
  })
  rig = current
  await current.settleAccepted(await current.workingSend(), 'one')
  await eventually(() =>
    expect(current.host.collaboratorsForTests().conversationDelivery.loop.isRunning(SESSION)).toBe(
      false
    )
  )
  return {
    rig: current,
    child: () => current.host.collaboratorsForTests().sessions.get(SESSION)?.child,
    select: (key: string) => {
      selected = key
    },
    moveChats: () => releaseIdleChatsOnOtherAccount(current.host, 'claude', () => true)
  }
}

it('stops an idle agent that launched on another saved account in the same home, and keeps one on the selected account', async () => {
  const chat = await idleChatOnSavedAccount()
  const idle = chat.child()
  expect(idle?.accountKey).toBe('account-a')
  expect(idle?.accountHome).toBeUndefined()

  await chat.moveChats()
  expect(chat.child()).toBe(idle)

  chat.select('account-b')
  await chat.moveChats()
  expect(chat.child()).toBeNull()
})

it("replaces an agent on another saved account at the next send's handover", async () => {
  const chat = await idleChatOnSavedAccount()
  const starts = chat.rig.starts.mock.calls.length
  chat.select('account-b')
  await chat.rig.settleAccepted(await chat.rig.workingSend(), 'two')
  expect(chat.rig.starts.mock.calls.length).toBe(starts + 1)
  expect(chat.child()?.accountKey).toBe('account-b')
})

it('keeps a chat a failed move held back on its account at each send, and moves it at the first send after agy holds the selected one', async () => {
  await rig?.dispose()
  let selected = 'account-a'
  // In memory only: a launch, listing, restore or the switch itself found agy's login on it.
  let held = false
  const current = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    accountKey: () => selected,
    launchAccountKey: () => (held ? null : selected)
  })
  rig = current
  await current.settleAccepted(await current.workingSend(), 'one')
  const child = () => current.host.collaboratorsForTests().sessions.get(SESSION)?.child
  const starts = current.starts.mock.calls.length
  selected = 'account-b'
  held = true

  await current.settleAccepted(await current.workingSend(), 'two')
  await current.settleAccepted(await current.workingSend(), 'three')
  expect(current.starts.mock.calls.length).toBe(starts)
  expect(child()?.accountKey).toBe('account-a')

  held = false
  await current.settleAccepted(await current.workingSend(), 'four')
  expect(current.starts.mock.calls.length).toBe(starts + 1)
  expect(child()?.accountKey).toBe('account-b')
})

it('lets a running turn finish on its saved account, and keeps one note in the chat that follows the selection', async () => {
  const chat = await idleChatOnSavedAccount()
  await chat.rig.workingSend()
  chat.rig
    .providerEvents()
    .appendItem(
      { provider: 'claude', sessionId: THREAD, uuid: 'working' },
      { kind: 'turn', turnId: 'working', state: 'running' },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
  await chat.rig.host.flushStreamedEvents(SESSION)
  const running = chat.child()
  const journal = chat.rig.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  const appended = vi.spyOn(journal, 'appendItem')
  const removed = vi.spyOn(journal, 'appendTombstone')
  const select = async (key: string) => {
    chat.select(key)
    await moveChatsToSelectedAccount(
      chat.rig.host,
      'claude',
      { target: () => key, email: (account) => `${account}@example.com` },
      () => true
    )
  }
  await select('account-b')
  await select('account-c')
  expect(chat.child()).toBe(running)
  const notes = appended.mock.calls.flatMap(([identity, body]) =>
    body.kind === 'status' ? [[identity, readAgentAccountSwitchFrame(body.providerFrame)]] : []
  )
  expect(notes.map(([, note]) => note)).toEqual([
    { from: 'account-a@example.com', to: 'account-b@example.com' },
    { from: 'account-a@example.com', to: 'account-c@example.com' }
  ])
  // Revised in place, then gone once the selection is back on the account the turn runs on.
  expect(notes[1]![0]).toEqual(notes[0]![0])
  expect(removed).not.toHaveBeenCalled()
  await select('account-a')
  expect(removed.mock.calls.map(([identity]) => identity)).toEqual([notes[0]![0]])
})

it('replaces an idle agent whose latest turn hit a usage limit on the next send, even with no saved account selected', async () => {
  await rig?.dispose()
  const current = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    accountKey: () => ''
  })
  rig = current
  await current.settleAccepted(await current.workingSend(), 'one')
  const session = current.host.collaboratorsForTests().sessions.get(SESSION)!
  const limitedFence = session.child!.fence
  await appendUsageLimitedTurn(session.journal, { fence: limitedFence, resetsAt: NOW + 60_000 })
  const starts = current.starts.mock.calls.length

  await current.settleAccepted(await current.workingSend(), 'retry')
  expect(current.starts.mock.calls.length).toBe(starts + 1)
  expect(session.child!.fence).toBeGreaterThan(limitedFence)

  await session.journal.appendItem(
    { provider: 'orca', clientMessageId: 'recovered' },
    { kind: 'turn', turnId: 'recovered', state: 'completed', outcome: 'success', completedAt: NOW },
    { fence: session.child!.fence, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
  )
  await current.settleAccepted(await current.workingSend(), 'follow-up')
  expect(current.starts.mock.calls.length).toBe(starts + 1)
})
