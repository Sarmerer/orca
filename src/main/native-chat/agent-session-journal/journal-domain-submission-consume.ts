import type { SqliteRow } from '../../sqlite/sqlite-statement'
import type Database from '../../sqlite/sync-database'
import { journalMailSenderKey, type JournalMailCustody } from './journal-writer-host-facts'
import type { AgentMessageSource } from '../../../shared/agent-session/journal/agent-session-message-source'
import type { QueuedMessageOwed } from './queued-messages/queued-message-consume-error'
import { orchestrationMailNotice } from '../../../shared/agent-session/journal/agent-session-message-source'
import type { AgentJournalCursor } from '../../../shared/agent-session/journal/agent-session-journal-identity'
import type { JournalWriterOperation } from './journal-writer-command'
import type {
  JournalDomainSubmissionFacts,
  JournalDomainSubmissionTarget
} from './journal-domain-submission-records'
import {
  journalDomainQueueRow,
  readJournalDomainQueueRow,
  type JournalDomainQueueRow
} from './journal-domain-queue-rows'
import { agentSessionSendBodyFingerprint } from '../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { readJournalDomainQueueFailure } from './journal-domain-queue-failures'
import { readJournalDomainQueuePauseContext } from './journal-domain-queue-pauses'
import { JournalSqlScope } from './journal-sql-scope'
import { JournalSqlStatusContext } from './journal-sql-status-context'
import { readJournalSqlTurnUsageLimit } from './journal-sql-status-cuts'
import {
  createQueuePauseContext,
  queuePauseHoldingInContext,
  type QueuePauseContext
} from './queued-messages/queued-message-pause'
import { assertQueuedCardConsumable } from './queued-messages/journal-queue-mail-eligibility'
import { QueuedMessageNotOwedError } from './queued-messages/queued-message-consume-error'
import type { QueuedMessageRow } from './queued-messages/queued-message-table'

type Submission = Extract<JournalWriterOperation, { kind: 'submission' }>

type JournalDomainQueueSelection = {
  reopenFloor: AgentJournalCursor | null
  /** Wall-clock milliseconds that decide which persisted edit holds are live. */
  now: number
  steer: boolean
  /** Manual sends pass edit holds; automatic delivery waits behind them. */
  automatic: boolean
  mail?: JournalMailCustody
  /** Only other agents' mail may join a turn that has not taken in earlier mail yet. */
  mailOnly?: boolean
  /** False keeps mail out of a running turn, as for a person's card queued without steering. */
  mailJoinsTurn?: boolean
  /** Caller already verified this failed turn is not a usage limit, skipping legacy turn-row scans. */
  knownNonUsageLimitTurnItemId?: string
  /** Skip returned cards via journal_queue_waiting when the caller checks live edit holds separately. */
  waitingOnly?: boolean
  /** Complete ordered waiting card IDs from writer-local upgraded v2 cache, resolving waiting cards via PK without scanning returned gaps. */
  waitingCardIds?: readonly string[]
}

export type JournalDomainQueuePick =
  | {
      kind: 'selected'
      card: QueuedMessageRow | null
      owed?: QueuedMessageOwed
      editHeld?: boolean
    }
  | { kind: 'needs-custody'; source: AgentMessageSource }

/** Current ordered cards and exact edit holds are selected on one snapshot, a bounded page at a time. */
export function nextJournalDomainQueueCard(
  db: Database.Database,
  target: JournalDomainSubmissionTarget,
  selection: JournalDomainQueueSelection,
  pauseHead?: SqliteRow
): JournalDomainQueuePick {
  const { steer, automatic } = selection
  const pageLimit = 64
  const selectCardSql = `SELECT card.message_id,card.revision,card.state,card.position,
      CASE WHEN card.state='waiting' THEN card.payload_json END AS payload_json,
      CASE WHEN card.state='waiting' THEN card.item_owner_json END AS item_owner_json,
      EXISTS(SELECT 1 FROM journal_edit_leases AS lease
        WHERE lease.session_id=card.session_id AND lease.epoch=card.epoch
          AND lease.message_id=card.message_id AND lease.card_revision=card.revision
          AND lease.expires_at>?) AS edit_held
      ${
        pauseHead
          ? `,EXISTS(SELECT 1 FROM journal_queue_clear_members member
        WHERE member.session_id=card.session_id AND member.epoch=card.epoch
          AND member.message_id=card.message_id) AS clear_member`
          : ''
      }
      FROM journal_queue_cards AS card`
  let after: { position: number; messageId: string } | undefined
  let waitingIndex = 0
  let pastUnavailableMail = false
  let sawEditHeld = false
  let cachedFailure: { failedAt: number; turnItemId: string | null } | undefined
  let cachedUsageLimit: { turnItemId: string; value: boolean } | undefined
  for (;;) {
    const batchIds =
      selection.waitingCardIds !== undefined
        ? selection.waitingCardIds.slice(waitingIndex, waitingIndex + pageLimit)
        : undefined
    if (batchIds !== undefined) {
      if (batchIds.length === 0) {
        return { kind: 'selected', card: null }
      }
      waitingIndex += batchIds.length
    }
    const rows =
      batchIds !== undefined
        ? db
            .prepare(
              `${selectCardSql}
      WHERE card.session_id=? AND card.epoch=?
        AND card.message_id IN (${batchIds.map(() => '?').join(',')})
        AND card.state='waiting'`
            )
            .all(selection.now, target.sessionId, target.epoch, ...batchIds)
            .sort((a, b) => {
              const diff = Number(a.position) - Number(b.position)
              return diff !== 0
                ? diff
                : String(a.message_id) < String(b.message_id)
                  ? -1
                  : String(a.message_id) > String(b.message_id)
                    ? 1
                    : 0
            })
        : db
            .prepare(
              `${selectCardSql}
      WHERE card.session_id=? AND card.epoch=?
        AND card.state IN ('waiting','returned')${selection.waitingOnly ? " AND card.state='waiting'" : ''}
        ${after ? 'AND (card.position,card.message_id)>(?,?)' : ''}
      ORDER BY card.position,card.message_id LIMIT ${pageLimit}`
            )
            .all(
              selection.now,
              target.sessionId,
              target.epoch,
              ...(after ? [after.position, after.messageId] : [])
            )
    if (rows.length === 0) {
      if (batchIds !== undefined) {
        continue
      }
      return { kind: 'selected', card: null }
    }
    const resolveCachedUsageLimit = (turnItemId: string): boolean => {
      if (turnItemId === selection.knownNonUsageLimitTurnItemId) {
        return false
      }
      if (cachedUsageLimit?.turnItemId !== turnItemId) {
        cachedUsageLimit = {
          turnItemId,
          value:
            readJournalSqlTurnUsageLimit(
              new JournalSqlStatusContext(new JournalSqlScope(db, target.sessionId, target.epoch)),
              turnItemId
            ) !== null
        }
      }
      return cachedUsageLimit.value
    }
    let context: QueuePauseContext | undefined
    let contextHasUsageLimit = false
    let pageFailedTurnId: string | null = null
    for (const row of rows) {
      if (row.edit_held) {
        if (automatic) {
          return { kind: 'selected', card: null }
        }
        sawEditHeld = true
      }
      if (row.state !== 'waiting') {
        after = { position: Number(row.position), messageId: String(row.message_id) }
        continue
      }
      const { card } = readJournalDomainQueueRow(target.sessionId, row, { skipFingerprint: true })
      after = { position: card.position, messageId: card.messageId }
      if (card.holdReason !== null) {
        continue
      }
      const mail = orchestrationMailNotice(card.body.from)
      if (!context) {
        contextHasUsageLimit = Boolean(mail)
        cachedFailure ??= readJournalDomainQueueFailure(db, target)
        context = readJournalDomainQueuePauseContext(
          db,
          target,
          selection.reopenFloor,
          rows.map((r) => String(r.message_id)),
          {
            ...(pauseHead
              ? {
                  head: pauseHead,
                  clearMembers: new Set(
                    rows.filter((r) => r.clear_member).map((r) => String(r.message_id))
                  )
                }
              : {}),
            failure: cachedFailure,
            onFailedTurnItemId: (turnId) => {
              pageFailedTurnId = turnId
            },
            resolveUsageLimit: mail ? resolveCachedUsageLimit : () => undefined
          }
        )
      } else if (mail && !contextHasUsageLimit) {
        // Reuse the page's already-read pause state instead of re-querying SQLite on mixed person+mail pages.
        contextHasUsageLimit = true
        if (pageFailedTurnId !== null) {
          context = createQueuePauseContext(
            { ...context, failedAtUsageLimit: resolveCachedUsageLimit(pageFailedTurnId) },
            context.clearMembers
          )
        }
      }
      if (queuePauseHoldingInContext(context, card)) {
        continue
      }
      const joins = card.deliveryMode === 'steer' || (mail && selection.mailJoinsTurn !== false)
      if (steer && (card.body.command || !joins)) {
        continue
      }
      if (selection.mailOnly && !mail) {
        // A person's card that could go now holds every later card until earlier mail is taken in.
        return { kind: 'selected', card: null }
      }
      if (pastUnavailableMail && mail) {
        continue
      }
      let owed: QueuedMessageOwed | undefined
      if (mail && card.body.from) {
        owed = selection.mail?.find(
          ([sender]) => sender === journalMailSenderKey(card.body.from!)
        )?.[1]
        if (owed === undefined) {
          return { kind: 'needs-custody', source: card.body.from }
        }
        if (owed === 'unavailable') {
          pastUnavailableMail = true
          continue
        }
      }
      return {
        kind: 'selected',
        card: {
          ...card,
          fingerprint: agentSessionSendBodyFingerprint(target.sessionId, card.body)
        },
        owed,
        ...(sawEditHeld ? { editHeld: true } : {})
      }
    }
    if (batchIds === undefined && rows.length < pageLimit) {
      return { kind: 'selected', card: null }
    }
  }
}

export function selectJournalDomainSubmissionCard(
  db: Database.Database,
  target: JournalDomainSubmissionTarget,
  operation: Submission,
  facts: JournalDomainSubmissionFacts,
  _savedAt: number
): JournalDomainQueueRow | null {
  const { consume, input } = operation
  if (!consume) {
    return null
  }
  if ((input.queuedMessageId ?? consume.messageId) !== consume.messageId) {
    throw new Error(`submission ${input.clientMessageId} names a draft it does not consume`)
  }
  const current = journalDomainQueueRow(db, target, consume.messageId)
  assertQueuedCardConsumable(
    {
      ...consume,
      owed: undefined,
      consumedAs: input.clientMessageId,
      fingerprint: input.payloadFingerprint
    },
    current?.card ?? null
  )
  const owed = consume.owed ? (facts.owed ?? 'unavailable') : 'owed'
  if (owed !== 'owed') {
    throw new QueuedMessageNotOwedError(consume.messageId, owed)
  }
  return current
}
