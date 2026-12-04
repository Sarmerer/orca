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

type WaitingEntry = { messageId: string; position: number }
type WaitingCacheEntry = { queueRevision: number; entries: WaitingEntry[] }

const waitingIndexByDb = new WeakMap<Database.Database, boolean>()
const waitingCacheByDb = new WeakMap<Database.Database, Map<string, WaitingCacheEntry>>()

const cacheKey = (sessionId: string, epoch: string) => `${sessionId}\0${epoch}`

const compareWaitingEntry = (a: WaitingEntry, b: WaitingEntry) =>
  a.position - b.position || (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0)

export function hasJournalWaitingIndex(db: Database.Database): boolean {
  let has = waitingIndexByDb.get(db)
  if (has === undefined) {
    has = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='journal_queue_waiting'")
        .get()
    )
    waitingIndexByDb.set(db, has)
  }
  return has
}

function dbWaitingCache(db: Database.Database): Map<string, WaitingCacheEntry> {
  let cache = waitingCacheByDb.get(db)
  if (!cache) {
    cache = new Map()
    waitingCacheByDb.set(db, cache)
  }
  return cache
}

export function invalidateUpgradedWaitingCache(db: Database.Database, sessionId: string): void {
  const cache = waitingCacheByDb.get(db)
  if (!cache) {
    return
  }
  const prefix = `${sessionId}\0`
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key)
    }
  }
}

function seedUpgradedWaitingCache(
  db: Database.Database,
  sessionId: string,
  epoch: string,
  queueRevision: number
): WaitingEntry[] {
  const entries = db
    .prepare(`SELECT message_id, position
      FROM journal_queue_cards INDEXED BY journal_queue_order
      WHERE session_id=? AND epoch=? AND state IN ('waiting','returned') AND state='waiting'
      ORDER BY position, message_id`)
    .all(sessionId, epoch)
    .map((row) => ({ messageId: String(row.message_id), position: Number(row.position) }))
  dbWaitingCache(db).set(cacheKey(sessionId, epoch), { queueRevision, entries })
  return entries
}

/** On upgraded v2 DBs without journal_queue_waiting, serves cached ordered waiting IDs from writer memory (0 IPC, 0 returned scans). */
export function readUpgradedWaitingCardIds(
  db: Database.Database,
  sessionId: string,
  epoch: string
): readonly string[] | undefined {
  if (hasJournalWaitingIndex(db)) {
    return undefined
  }
  const head = db
    .prepare('SELECT queue_revision FROM journal_chat_state WHERE session_id=? AND epoch=?')
    .get(sessionId, epoch)
  if (!head) {
    return undefined
  }
  const rev = Number(head.queue_revision)
  const cached = waitingCacheByDb.get(db)?.get(cacheKey(sessionId, epoch))
  const entries =
    cached && cached.queueRevision === rev
      ? cached.entries
      : seedUpgradedWaitingCache(db, sessionId, epoch, rev)
  return entries.map((entry) => entry.messageId)
}

export function readJournalDomainWaitingCardCount(
  db: Database.Database,
  sessionId: string,
  epoch: string
): number {
  const index = hasJournalWaitingIndex(db) ? 'journal_queue_waiting' : 'journal_queue_order'
  const row = db
    .prepare(`SELECT COUNT(*) AS count
      FROM journal_queue_cards INDEXED BY ${index}
      WHERE session_id=? AND epoch=? AND state IN ('waiting','returned') AND state='waiting'`)
    .get(sessionId, epoch)
  return Number(row?.count ?? 0)
}

const INCREMENTAL_QUEUE_COMMANDS = new Set([
  'queue-insert',
  'queue-update',
  'queue-hold',
  'queue-withdraw',
  'queue-move',
  'queue-steer'
])

/** Computes scalar waiting count while keeping upgraded v2 writer-local waiting IDs in sync without IPC or extra SQLite scans. */
export function finishJournalDomainWaitingCardCount(
  db: Database.Database,
  sessionId: string,
  queue: { epoch: string; revision: number },
  operationKind: string,
  cards: readonly { messageId: string; position: number; state: string }[],
  placements?: readonly { messageId: string; position: number }[]
): number {
  if (hasJournalWaitingIndex(db)) {
    return readJournalDomainWaitingCardCount(db, sessionId, queue.epoch)
  }
  if (operationKind === 'open') {
    invalidateUpgradedWaitingCache(db, sessionId)
    return seedUpgradedWaitingCache(db, sessionId, queue.epoch, queue.revision).length
  }
  const key = cacheKey(sessionId, queue.epoch)
  const cached = waitingCacheByDb.get(db)?.get(key)
  if (cached && INCREMENTAL_QUEUE_COMMANDS.has(operationKind)) {
    let entries = cached.entries
    let dirtyOrder = false
    let copied = false
    const ensureCopy = () => {
      if (!copied) {
        entries = entries.slice()
        copied = true
      }
    }
    for (const card of cards) {
      const idx = entries.findIndex((entry) => entry.messageId === card.messageId)
      if (card.state === 'waiting') {
        if (idx === -1) {
          ensureCopy()
          const tail = entries.at(-1)
          const next = { messageId: card.messageId, position: card.position }
          entries.push(next)
          if (tail && compareWaitingEntry(tail, next) > 0) {
            dirtyOrder = true
          }
        } else if (entries[idx]!.position !== card.position) {
          ensureCopy()
          entries[idx] = { messageId: card.messageId, position: card.position }
          dirtyOrder = true
        }
      } else if (idx !== -1) {
        ensureCopy()
        entries.splice(idx, 1)
      }
    }
    if (placements?.length) {
      for (const placement of placements) {
        const idx = entries.findIndex((entry) => entry.messageId === placement.messageId)
        if (idx !== -1 && entries[idx]!.position !== placement.position) {
          ensureCopy()
          entries[idx] = { messageId: placement.messageId, position: placement.position }
          dirtyOrder = true
        }
      }
    }
    if (dirtyOrder) {
      entries.sort(compareWaitingEntry)
    }
    dbWaitingCache(db).set(key, { queueRevision: queue.revision, entries })
    return entries.length
  }
  invalidateUpgradedWaitingCache(db, sessionId)
  return readJournalDomainWaitingCardCount(db, sessionId, queue.epoch)
}
