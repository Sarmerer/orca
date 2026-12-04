import { afterEach, expect, it, vi } from 'vitest'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import { APPROVAL } from './structured-agent-session-leftover-settlement.test-fixture'
import { agentSessionRefusalNotice } from '../../../../../shared/agent-session/failures/agent-session-refusal-notice'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import { HOST_TEST_SESSION as SESSION } from './structured-agent-session-host-test-data.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'

const gate = vi.hoisted(() => ({ released: true }))
vi.mock(
  '../../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch-release',
  () => ({ isAgentSessionProviderSwitchReleased: () => gate.released })
)

let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  gate.released = true
  await rig?.dispose()
  rig = undefined
})

const codexHome = { variable: 'CODEX_HOME', path: '/private-fixture/codex' } as const

async function switchingRig(
  resolveSwitchAccountHome: (...args: unknown[]) => Promise<typeof codexHome> = async () =>
    codexHome
): Promise<QueuedMessageTestRig> {
  rig = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    hostDeps: { isProviderSwitchReleased: () => gate.released, resolveSwitchAccountHome }
  })
  return rig
}

async function rigOn(permissionMode: string): Promise<QueuedMessageTestRig> {
  const current = await switchingRig()
  await current.store.replaceSessionOptions({
    sessionId: SESSION,
    fence: current.store.getConversation(SESSION)!.currentFence,
    permissionMode,
    now: 1_700_000_000_000
  })
  return current
}

it.each(['full-access', 'own'])(
  'never lets a queued pick for %s widen what the chat may do',
  async (picked) => {
    const current = await rigOn('ask')
    const running = await current.workingSend()
    const sent = current.send('Codex, wider', 'queue-if-active', {
      targetSelection: { agent: 'codex', permissionMode: picked }
    })
    expect(await sent.result).toMatchObject({ ok: true })
    await current.settleAccepted(running, 'running')
    await eventually(() => expect(current.store.getRecord(SESSION)?.provider).toBe('codex'))
    expect(current.store.getRecord(SESSION)?.permissionMode).toBe('ask')
  }
)

it("runs each picked card with its own pick's model, never the outgoing agent's", async () => {
  const current = await switchingRig()
  const running = await current.workingSend()
  const outgoing = { model: 'claude-opus-4-8', effort: 'max' }
  for (const [text, model] of [
    ['First on Codex', 'gpt-6.2-sol'],
    ['Second on Codex', 'gpt-6.1-sol']
  ] as const) {
    // An over-long effort drops only itself, never the valid model beside it.
    const queued = current.send(text, 'queue-if-active', {
      carried: outgoing,
      targetSelection: { agent: 'codex', options: { model, effort: 'x'.repeat(65) } }
    })
    expect(await queued.result).toMatchObject({ ok: true })
  }
  await current.settleAccepted(running, 'running')
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(2))
  expect(current.dispatch.mock.calls[1]![0].executionOptions?.model).toBe('gpt-6.2-sol')

  await current.settleAccepted(current.dispatch.mock.calls[1]![0].clientMessageId, 'first-codex')
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(3))
  expect(current.store.getRecord(SESSION)?.provider).toBe('codex')
  expect(current.dispatch.mock.calls[2]![0].executionOptions?.model).toBe('gpt-6.1-sol')
  expect(current.dispatch.mock.calls[2]![0].executionOptions?.effort).not.toBe('max')
})

it('resolves the target account under the permission mode the switch commits', async () => {
  const resolve = vi.fn(async () => codexHome)
  const current = await switchingRig(resolve)
  const first = await current.workingSend()
  await current.settleAccepted(first, 'first')

  const sent = current.send('Ask first on Codex', undefined, {
    targetSelection: { agent: 'codex', permissionMode: 'ask' }
  })
  expect(await sent.result).toMatchObject({ ok: true })
  await eventually(() => expect(current.store.getRecord(SESSION)?.provider).toBe('codex'))
  expect(resolve).toHaveBeenCalledWith(
    'codex',
    expect.anything(),
    current.store.getRecord(SESSION)?.permissionMode
  )
})

// Composed on Opus, then picked Sonnet for the same agent while switching was on.
async function queueSonnetPick(): Promise<{
  current: QueuedMessageTestRig
  running: string
  messageId: string
}> {
  const current = await switchingRig()
  const running = await current.workingSend()
  const queued = await current.send('Picked Sonnet', 'queue-if-active', {
    carried: { model: 'claude-opus-4-8' },
    targetSelection: { agent: 'claude', options: { model: 'claude-sonnet-5-5' } }
  }).result
  if (!queued.ok || !('queued' in queued.value)) {
    throw new Error('expected the pick to queue')
  }
  return { current, running, messageId: queued.value.queued.messageId }
}

it.each([
  [true, 'claude-sonnet-5-5'],
  [false, 'claude-opus-4-8']
])('runs a queued pick with switching on=%s on %s', async (released, model) => {
  const { current, running } = await queueSonnetPick()
  gate.released = released
  await current.settleAccepted(running, 'running')
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(2))
  expect(current.dispatch.mock.calls[1]![0].executionOptions?.model).toBe(model)
})

it.each([
  [true, 'claude-sonnet-5-5'],
  [false, 'claude-opus-4-8']
])('sends a queued pick now with switching on=%s on %s', async (released, model) => {
  const { current, messageId } = await queueSonnetPick()
  expect(await current.stop()).toMatchObject({ ok: true })
  gate.released = released
  const before = current.dispatch.mock.calls.length
  expect(await current.sendNow(messageId)).toMatchObject({ ok: true })
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(before + 1))
  expect(current.dispatch.mock.calls[before]![0].executionOptions?.model).toBe(model)
})

it("sends a card picked for another agent now with its composed options, since Send now doesn't switch", async () => {
  const current = await switchingRig()
  const running = await current.workingSend()
  const queued = await current.send('For Codex', 'queue-if-active', {
    carried: { model: 'claude-opus-4-8' },
    targetSelection: { agent: 'codex', options: { model: 'gpt-6.1-sol' } }
  }).result
  if (!queued.ok || !('queued' in queued.value)) {
    throw new Error('expected the pick to queue')
  }
  expect(await current.stop()).toMatchObject({ ok: true })
  const before = current.dispatch.mock.calls.length
  expect(await current.sendNow(queued.value.queued.messageId)).toMatchObject({ ok: true })
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(before + 1))
  expect(current.dispatch.mock.calls[before]![0].executionOptions?.model).not.toBe('gpt-6.1-sol')
  expect(running).toBeDefined()
})

it('refuses a pick that would drop the approvals the chat asks for, in words the composer shows', async () => {
  const current = await rigOn('ask')
  const sent = current.send('On Pi', undefined, { targetSelection: { agent: 'pi' } })
  const result = await sent.result
  expect(result).toMatchObject({
    ok: false,
    refusal: { details: { reason: 'pickDropsApprovals' } }
  })
  expect(!result.ok && agentSessionRefusalNotice(result.refusal, 'send')).toBe(
    "That agent can't ask before it acts, and this chat asks for approval, so the chat stays on its agent. Your message was not sent."
  )
  expect(current.store.getRecord(SESSION)?.provider).toBe('claude')
  expect(current.dispatch.mock.calls).toHaveLength(0)
})

it("sends an idle message for the chat's own agent straight through, as before picks", async () => {
  const current = await switchingRig()
  const first = await current.workingSend()
  await current.settleAccepted(first, 'first')
  const sent = current.send('Still Claude', undefined, { targetSelection: { agent: 'claude' } })
  const result = await sent.result
  expect(result).toMatchObject({ ok: true })
  expect(result.ok && 'queued' in result.value).toBe(false)
  await eventually(() => expect(current.dispatch.mock.calls).toHaveLength(2))
})

it('refuses a pick to an agent that never asks from a chat with no saved mode, which asks', async () => {
  const current = await switchingRig()
  expect(current.store.getRecord(SESSION)?.permissionMode).toBeUndefined()
  const sent = current.send('On Pi', undefined, { targetSelection: { agent: 'pi' } })
  expect(await sent.result).toMatchObject({ ok: false })
  expect(current.store.getRecord(SESSION)?.provider).toBe('claude')
})

it("queues a message naming the chat's own agent with its pick while a turn runs", async () => {
  const current = await switchingRig()
  await current.workingSend()
  const queued = await current.send('After this turn', 'queue-if-active', {
    targetSelection: { agent: 'claude' }
  }).result
  if (!queued.ok || !('queued' in queued.value)) {
    throw new Error('expected the message to queue')
  }
  const journal = current.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  expect(await journal.queuedMessages.get(queued.value.queued.messageId)).toMatchObject({
    targetSelection: { agent: 'claude' }
  })
})

it('keeps an own-agent pick when a question arrives as the send is admitted', async () => {
  const current = await switchingRig()
  const first = await current.workingSend()
  await current.settleAccepted(first, 'first')
  const journal = current.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  const write = journal.write.bind(journal)
  vi.spyOn(journal, 'write').mockImplementationOnce(async (...args) => {
    current.providerEvents().appendItem(
      APPROVAL,
      {
        kind: 'approval',
        title: 'Run command?',
        detail: null,
        options: [{ id: 'yes', label: 'Allow' }],
        resolution: { state: 'pending', selectedOptionId: null, resolvedBy: null, resolvedAt: null }
      },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    await current.host.flushStreamedEvents(SESSION)
    return write(...args)
  })
  const queued = await current.send('After the question', 'queue-if-active', {
    targetSelection: { agent: 'claude' }
  }).result
  if (!queued.ok || !('queued' in queued.value)) {
    throw new Error('expected the message to queue')
  }
  expect(await journal.queuedMessages.get(queued.value.queued.messageId)).toMatchObject({
    targetSelection: { agent: 'claude' }
  })
})

it("keeps an own-agent pick, as before picks, while only a newer build's approval waits", async () => {
  const current = await switchingRig()
  const first = await current.workingSend()
  await current.settleAccepted(first, 'first')
  current.providerEvents().appendItem(
    APPROVAL,
    {
      kind: 'approval',
      title: 'Run command?',
      detail: null,
      // A subject kind this build can't draw, so the approval can't be answered here.
      subject: { kind: JSON.parse('"future-subject"') },
      options: [{ id: 'yes', label: 'Allow' }],
      resolution: { state: 'pending', selectedOptionId: null, resolvedBy: null, resolvedAt: null }
    },
    { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
  )
  await current.host.flushStreamedEvents(SESSION)
  const queued = await current.send('Still Claude', 'queue-if-active', {
    targetSelection: { agent: 'claude' }
  }).result
  if (!queued.ok || !('queued' in queued.value)) {
    throw new Error('expected the message to queue')
  }
  const journal = current.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  expect(await journal.queuedMessages.get(queued.value.queued.messageId)).toMatchObject({
    targetSelection: { agent: 'claude' }
  })
})

it("keeps an idle own-agent pick's card for a client whose reply waits for the send to settle", async () => {
  const current = await switchingRig()
  const first = await current.workingSend()
  await current.settleAccepted(first, 'first')
  const queued = await current.send('Still Claude', 'queue-if-active', {
    targetSelection: { agent: 'claude' },
    replyWaitsForSettlement: true
  }).result
  if (!queued.ok || !('queued' in queued.value)) {
    throw new Error('expected the message to queue')
  }
  const journal = current.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  expect(await journal.queuedMessages.get(queued.value.queued.messageId)).toMatchObject({
    targetSelection: { agent: 'claude' }
  })
})
