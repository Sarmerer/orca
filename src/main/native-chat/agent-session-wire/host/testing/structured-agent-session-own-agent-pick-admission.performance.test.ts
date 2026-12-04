import { afterEach, expect, it, vi } from 'vitest'
import { HOST_TEST_SESSION as SESSION } from './structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'

vi.mock(
  '../../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch-release',
  () => ({ isAgentSessionProviderSwitchReleased: () => true })
)

let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  await rig?.dispose()
  rig = undefined
})

// PR #56555. Whether a pick of the chat's own agent stays on its send is decided in the admission
// write, so a busy chat's send reads no full work state before that write (the turn lookup is older).
it('reads no work state before admitting an own-agent pick to a busy chat', async () => {
  rig = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    hostDeps: { isProviderSwitchReleased: () => true }
  })
  await rig.workingSend()
  const journal = rig.host.collaboratorsForTests().sessions.get(SESSION)!.journal
  const readWork = vi.spyOn(journal, 'readWork')
  const write = journal.write.bind(journal)
  let readsBeforeAdmission: number | undefined
  vi.spyOn(journal, 'write').mockImplementation((...args) => {
    if (args[0].kind === 'send-admission') {
      readsBeforeAdmission ??= readWork.mock.calls.filter(
        ([, read]) => read.kind === 'state'
      ).length
    }
    return write(...args)
  })
  readWork.mockClear()
  const queued = await rig.send('After this turn', 'queue-if-active', {
    targetSelection: { agent: 'claude' }
  }).result
  expect(queued).toMatchObject({ ok: true, value: { queued: {} } })
  expect(readsBeforeAdmission).toBe(0)
})
