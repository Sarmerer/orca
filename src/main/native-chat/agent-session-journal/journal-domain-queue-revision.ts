import type Database from '../../sqlite/sync-database'

type Target = { sessionId: string; epoch: string }

/** Several dependency changes in one source unit share its next event position. */
export function invalidateJournalDomainQueue(
  db: Database.Database,
  target: Target,
  sequence?: number
): void {
  db.prepare(`UPDATE journal_chat_state SET queue_revision=MAX(queue_revision,COALESCE(?,last_sequence+1))
    WHERE session_id=? AND epoch=?`).run(sequence ?? null, target.sessionId, target.epoch)
}

export function readJournalDomainQueueRevision(db: Database.Database, sessionId: string) {
  const head = db
    .prepare(`SELECT epoch,queue_revision
    FROM journal_chat_state WHERE session_id=? AND epoch IS NOT NULL`)
    .get(sessionId)
  if (!head) {
    throw new Error('queue revision targets a retired chat')
  }
  return {
    epoch: String(head.epoch),
    revision: Number(head.queue_revision)
  }
}

const MAX_CACHED_WAITING_IDS = 64

export type JournalWaitingQueueBounds = {
  count: number
  firstPosition: number | null
  /** Complete ordered list of waiting card IDs when count <= 64, letting upgraded v2 skip returned gaps via PK lookups. */
  waitingIds?: readonly string[]
}

const waitingIndexByDb = new WeakMap<Database.Database, string>()

function waitingQueueIndex(db: Database.Database): string {
  let index = waitingIndexByDb.get(db)
  if (index === undefined) {
    index = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='journal_queue_waiting'")
      .get()
      ? 'journal_queue_waiting'
      : 'journal_queue_order'
    waitingIndexByDb.set(db, index)
  }
  return index
}

export function readJournalDomainWaitingQueueBounds(
  db: Database.Database,
  sessionId: string,
  epoch: string
): JournalWaitingQueueBounds {
  const index = waitingQueueIndex(db)
  const rows = db
    .prepare(`SELECT message_id, position
      FROM journal_queue_cards INDEXED BY ${index}
      WHERE session_id=? AND epoch=? AND state IN ('waiting','returned') AND state='waiting'
      ORDER BY position, message_id LIMIT ${MAX_CACHED_WAITING_IDS + 1}`)
    .all(sessionId, epoch)
  if (rows.length <= MAX_CACHED_WAITING_IDS) {
    return {
      count: rows.length,
      firstPosition: rows.length > 0 ? Number(rows[0]!.position) : null,
      waitingIds: rows.map((row) => String(row.message_id))
    }
  }
  const counted = db
    .prepare(`SELECT COUNT(*) AS count
      FROM journal_queue_cards INDEXED BY ${index}
      WHERE session_id=? AND epoch=? AND state IN ('waiting','returned') AND state='waiting'`)
    .get(sessionId, epoch)
  return {
    count: Number(counted?.count ?? rows.length),
    firstPosition: Number(rows[0]!.position)
  }
}

export function readJournalDomainWaitingCardCount(
  db: Database.Database,
  sessionId: string,
  epoch: string
): number {
  return readJournalDomainWaitingQueueBounds(db, sessionId, epoch).count
}

export const waitingQueueCommitFields = (head: {
  queueWaitingCount: number
  queueFirstWaitingPosition: number | null
  queueWaitingIds?: readonly string[]
}) => ({
  queueWaitingCount: head.queueWaitingCount,
  queueFirstWaitingPosition: head.queueFirstWaitingPosition,
  ...(head.queueWaitingIds !== undefined ? { queueWaitingIds: head.queueWaitingIds } : {})
})
