import type Database from '../../sqlite/sync-database'
import { refuse } from '../../../shared/agent-session/failures/agent-session-wire-refusals'
import { readAgentJournalTurn } from '../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { journalDomainNewestTurn } from './journal-domain-input-populations'
import { readJournalDomainUserStopInForce } from './journal-domain-queue-reads'
import type { JournalSqlScope } from './journal-sql-scope'

/** Shared PK + journal_submission_head lookup for non-rejected current tagged submissions. */
export function findJournalSubmissionWithTag(
  db: Database.Database,
  scope: Pick<JournalSqlScope, 'prefix'>,
  fingerprint: string,
  tag: string
) {
  return db
    .prepare(`SELECT t.message_id
    FROM journal_submission_tags t
    JOIN journal_submission_attempts a INDEXED BY journal_submission_head
      ON a.session_id=t.session_id AND a.epoch=t.epoch AND a.message_id=t.message_id
    WHERE t.session_id=? AND t.epoch=? AND t.fingerprint=? AND t.tag=?
      AND a.current=1 AND a.dispatch_state<>'rejected'
    LIMIT 1`)
    .get(...scope.prefix, fingerprint, tag)
}

function hasJournalSubmissionSentAfter(
  db: Database.Database,
  scope: Pick<JournalSqlScope, 'prefix'>,
  sequence: number
): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM journal_submission_attempts
      INDEXED BY journal_submission_non_refused
      WHERE session_id=? AND epoch=? AND current=1 AND accepted_sequence IS NOT NULL
      AND dispatch_state<>'rejected' AND accepted_sequence>? LIMIT 1`)
      .get(...scope.prefix, sequence) !== undefined
  )
}

export function hasJournalUnresumedUserStop(
  db: Database.Database,
  scope: JournalSqlScope
): boolean {
  const userStop = readJournalDomainUserStopInForce(db, scope)
  return userStop !== null && !hasJournalSubmissionSentAfter(db, scope, userStop.sequence)
}

/** Single-snapshot check: verifies the failed turn is still newest, unsuperseded by later sends, and not user-stopped. */
export function isJournalFailedTurnStillLive(
  db: Database.Database,
  scope: JournalSqlScope,
  turnItemId: string
): boolean {
  const row = db
    .prepare(
      `SELECT sequence, payload_json FROM journal_items WHERE session_id=? AND epoch=? AND item_id=?`
    )
    .get(...scope.prefix, turnItemId)
  if (!row) {
    return false
  }
  const turn = readAgentJournalTurn(scope.decode<AgentJournalRenderItem>(row.payload_json).body)
  if (
    turn?.state !== 'completed' ||
    turn.outcome !== 'failure' ||
    journalDomainNewestTurn(scope)?.turnId !== turn.turnId ||
    hasJournalSubmissionSentAfter(db, scope, Number(row.sequence))
  ) {
    return false
  }
  return !hasJournalUnresumedUserStop(db, scope)
}

/** Atomic writer-side check: verifies tag unused and target failed turn is still newest, unsuperseded, and not user-stopped. */
export function isJournalTaggedContinuationAdmissible(
  db: Database.Database,
  scope: JournalSqlScope,
  input: {
    payloadFingerprint: string
    submissionTag?: string
    knownNonUsageLimitTurnItemId?: string
  }
): boolean {
  if (
    input.submissionTag !== undefined &&
    findJournalSubmissionWithTag(db, scope, input.payloadFingerprint, input.submissionTag)
  ) {
    return false
  }
  if (input.knownNonUsageLimitTurnItemId === undefined) {
    return true
  }
  return isJournalFailedTurnStillLive(db, scope, input.knownNonUsageLimitTurnItemId)
}

export const taggedContinuationConflictRefusal = () => ({
  kind: 'refused' as const,
  refusal: refuse(
    'agent_session_conflict',
    { reason: 'claimConflicted' },
    'A queued message blocks continuation without waking the worker.'
  )
})
