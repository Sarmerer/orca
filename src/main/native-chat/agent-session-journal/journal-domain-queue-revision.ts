import type Database from '../../sqlite/sync-database'

type Target = { sessionId: string; epoch: string }

/** Several dependency changes in one source unit share its next event position. */
export function invalidateJournalDomainQueue(
  db: Database.Database,
  target: Target,
  sequence?: number
): void {
  // Evict any cached waiting list whenever a non-incremental write bumps queue_revision (blocks post-rollback revision reuse).
  if (!activePriorRevisionByDb.has(db)) {
    waitingCacheByDb.get(db)?.delete(target.sessionId)
  }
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

/** Matches SQLite BINARY (UTF-8 byte) order; zero allocations on ASCII/BMP text. */
export function compareSqliteBinaryText(a: string, b: string): number {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i)
    const cb = b.charCodeAt(i)
    if (ca !== cb) {
      return ca < 0xd800 && cb < 0xd800 ? ca - cb : Buffer.compare(Buffer.from(a), Buffer.from(b))
    }
  }
  return a.length - b.length
}

const MAX_CACHED_SESSIONS = 256

type WaitingCacheEntry = {
  epoch: string
  queueRevision: number
  positionsById: Map<string, number>
  orderedIds: readonly string[]
}

const waitingIndexByDb = new WeakMap<Database.Database, boolean>()
const waitingCacheByDb = new WeakMap<Database.Database, Map<string, WaitingCacheEntry>>()
const activePriorRevisionByDb = new WeakMap<
  Database.Database,
  { sessionId: string; epoch: string; revision: number }
>()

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

function storeUpgradedWaitingEntry(
  db: Database.Database,
  sessionId: string,
  entry: WaitingCacheEntry
): void {
  let cache = waitingCacheByDb.get(db)
  if (!cache) {
    cache = new Map()
    waitingCacheByDb.set(db, cache)
  }
  cache.delete(sessionId)
  if (entry.positionsById.size === 0) {
    return
  }
  cache.set(sessionId, entry)
  if (cache.size > MAX_CACHED_SESSIONS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
}

export function invalidateUpgradedWaitingCache(db: Database.Database, sessionId: string): void {
  waitingCacheByDb.get(db)?.delete(sessionId)
}

export function clearUpgradedWaitingCache(db: Database.Database): void {
  waitingCacheByDb.get(db)?.clear()
}

const INCREMENTAL_QUEUE_COMMANDS = new Set([
  'queue-insert',
  'queue-update',
  'queue-hold',
  'queue-withdraw',
  'queue-move',
  'queue-steer'
])

/** Captures the pre-command revision strictly for the 6 incremental queue commands on warm upgraded v2 caches, evicting stale entries. */
export function beginUpgradedWaitingCommand(
  db: Database.Database,
  sessionId: string,
  operationKind: string
): () => void {
  if (!INCREMENTAL_QUEUE_COMMANDS.has(operationKind) || hasJournalWaitingIndex(db)) {
    return () => {}
  }
  const cache = waitingCacheByDb.get(db)
  const cached = cache?.get(sessionId)
  if (!cached) {
    return () => {}
  }
  const head = db
    .prepare(
      'SELECT epoch,queue_revision FROM journal_chat_state WHERE session_id=? AND epoch IS NOT NULL'
    )
    .get(sessionId)
  if (!head) {
    cache!.delete(sessionId)
    return () => {}
  }
  const epoch = String(head.epoch)
  const revision = Number(head.queue_revision)
  if (cached.epoch !== epoch || cached.queueRevision !== revision) {
    cache!.delete(sessionId)
    return () => {}
  }
  activePriorRevisionByDb.set(db, { sessionId, epoch, revision })
  return () => {
    activePriorRevisionByDb.delete(db)
  }
}

function seedUpgradedWaitingCache(
  db: Database.Database,
  sessionId: string,
  epoch: string,
  queueRevision: number
): readonly string[] {
  const rows = db
    .prepare(`SELECT message_id, position
      FROM journal_queue_cards INDEXED BY journal_queue_order
      WHERE session_id=? AND epoch=? AND state IN ('waiting','returned') AND state='waiting'
      ORDER BY position, message_id`)
    .all(sessionId, epoch)
  const positionsById = new Map<string, number>()
  const orderedIds: string[] = []
  for (const row of rows) {
    const id = String(row.message_id)
    positionsById.set(id, Number(row.position))
    orderedIds.push(id)
  }
  storeUpgradedWaitingEntry(db, sessionId, { epoch, queueRevision, positionsById, orderedIds })
  return orderedIds
}

/** On upgraded v2 DBs without journal_queue_waiting, returns cached ordered waiting IDs with zero allocation on warm hits. */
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
  const cache = waitingCacheByDb.get(db)
  const cached = cache?.get(sessionId)
  if (cached && cached.epoch === epoch && cached.queueRevision === rev) {
    cache!.delete(sessionId)
    cache!.set(sessionId, cached)
    return cached.orderedIds
  }
  return seedUpgradedWaitingCache(db, sessionId, epoch, rev)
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

/** Computes scalar waiting count while keeping upgraded v2 writer-local waiting IDs in sync in O(k + n log n), zero IPC. */
export function finishJournalDomainWaitingCardCount(
  db: Database.Database,
  sessionId: string,
  queue: { epoch: string; revision: number },
  operationKind: string,
  cards: readonly { messageId: string; position: number; state: string }[],
  placements?: readonly { messageId: string; position: number }[],
  priorRevision?: number
): number {
  if (hasJournalWaitingIndex(db)) {
    return readJournalDomainWaitingCardCount(db, sessionId, queue.epoch)
  }
  if (operationKind === 'open') {
    invalidateUpgradedWaitingCache(db, sessionId)
    return seedUpgradedWaitingCache(db, sessionId, queue.epoch, queue.revision).length
  }
  const active = activePriorRevisionByDb.get(db)
  const startRev =
    priorRevision ??
    (active && active.sessionId === sessionId && active.epoch === queue.epoch
      ? active.revision
      : undefined)
  const cached = waitingCacheByDb.get(db)?.get(sessionId)
  if (
    cached &&
    cached.epoch === queue.epoch &&
    startRev !== undefined &&
    cached.queueRevision === startRev &&
    INCREMENTAL_QUEUE_COMMANDS.has(operationKind)
  ) {
    let positionsById = cached.positionsById
    let mutableIds: string[] | undefined
    let removedAny = false
    let dirtyOrder = false
    const ensureMutable = (): string[] => {
      if (mutableIds === undefined) {
        positionsById = new Map(positionsById)
        mutableIds = cached.orderedIds.slice()
      }
      return mutableIds
    }
    for (const card of cards) {
      const existingPos = positionsById.get(card.messageId)
      if (card.state === 'waiting') {
        if (existingPos === undefined) {
          const ids = ensureMutable()
          const tailId = ids.at(-1)
          const tailPos = tailId === undefined ? undefined : positionsById.get(tailId)
          positionsById.set(card.messageId, card.position)
          ids.push(card.messageId)
          if (
            tailPos !== undefined &&
            (tailPos > card.position ||
              (tailPos === card.position && compareSqliteBinaryText(tailId!, card.messageId) > 0))
          ) {
            dirtyOrder = true
          }
        } else if (existingPos !== card.position) {
          ensureMutable()
          positionsById.set(card.messageId, card.position)
          dirtyOrder = true
        }
      } else if (existingPos !== undefined) {
        ensureMutable()
        positionsById.delete(card.messageId)
        removedAny = true
      }
    }
    if (placements?.length) {
      for (const placement of placements) {
        const existingPos = positionsById.get(placement.messageId)
        if (existingPos !== undefined && existingPos !== placement.position) {
          ensureMutable()
          positionsById.set(placement.messageId, placement.position)
          dirtyOrder = true
        }
      }
    }
    if (removedAny && mutableIds) {
      mutableIds = mutableIds.filter((id) => positionsById.has(id))
    }
    if (dirtyOrder && mutableIds) {
      mutableIds.sort((a, b) => {
        const diff = positionsById.get(a)! - positionsById.get(b)!
        return diff !== 0 ? diff : compareSqliteBinaryText(a, b)
      })
    }
    storeUpgradedWaitingEntry(db, sessionId, {
      epoch: queue.epoch,
      queueRevision: queue.revision,
      positionsById,
      orderedIds: mutableIds ?? cached.orderedIds
    })
    return positionsById.size
  }
  invalidateUpgradedWaitingCache(db, sessionId)
  return readJournalDomainWaitingCardCount(db, sessionId, queue.epoch)
}
