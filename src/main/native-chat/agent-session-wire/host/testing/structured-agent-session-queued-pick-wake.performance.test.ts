import { afterEach, expect, it, vi } from 'vitest'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import { StructuredAgentSessionQueuedMessageDrain } from '../../delivery/structured-agent-session-queued-messages'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'

let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  await rig?.dispose()
  rig = undefined
})

// PR #56555. A settling dispatch wakes only chats that owe an open dispatch, never every busy chat
// with a card waiting.
it.each([10, 100])(
  'schedules no drain step for %i dispatch writes when no dispatch is open',
  async (writes) => {
    const released = vi.fn(() => true)
    rig = await createQueuedMessageTestRig({
      agent: 'claude',
      restartable: true,
      hostDeps: { isProviderSwitchReleased: released, hasOpenDispatch: () => false }
    })
    await rig.workingSend()
    const queued = await rig.send('After this turn', 'queue-if-active').result
    expect(queued).toMatchObject({ ok: true, value: { queued: {} } })
    await eventually(() => expect(released).toHaveBeenCalled())
    const schedule = vi.spyOn(StructuredAgentSessionQueuedMessageDrain.prototype, 'schedule')
    for (let index = 0; index < writes; index++) {
      rig.host.wakePicksWaitingOnWork()
    }
    expect(schedule).toHaveBeenCalledTimes(0)
  }
)
