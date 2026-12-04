import { agentJournalSubmissionKey } from '../../../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentSessionProviderHandoff } from '../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { isProviderHandoffBoundaryIntact } from '../../../runtime/agent-session/records/agent-session-record-provider-switch'
import type { StructuredAgentSessionHostSession } from '../host/structured-agent-session-host-types'

/** The switch no turn has used yet, which the next switch may undo: only while its divider is the
 *  newest item. A failed first turn or its notice after the divider makes that switch history, so
 *  the next switch keeps it and adds its own divider. */
export async function undoableProviderHandoff(
  journal: StructuredAgentSessionHostSession['journal'],
  record: Pick<AgentSessionRecord, 'providerContextBoundary' | 'providerHandoff'>
): Promise<AgentSessionProviderHandoff | undefined> {
  const handoff = isProviderHandoffBoundaryIntact(record) ? record.providerHandoff : undefined
  if (!handoff?.dividerItemId) {
    return handoff
  }
  const divider = await journal.reads.item(agentJournalSubmissionKey(handoff.dividerItemId))
  return !divider || divider.sequence >= journal.cursor().sequence ? handoff : undefined
}
