import { afterEach, expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { migrateJournalDomainSchema } from './database/journal-domain-migrations'
import { JOURNAL_DOMAIN_SCHEMA_001 } from './database/journal-domain-schema-001'
import { readJournalSqlInput } from './journal-sql-input-reads'
import { JournalSqlScope } from './journal-sql-scope'

const SESSION = 'perf-tag-session'
const EPOCH = 'epoch-1'
const FINGERPRINT = 'fp-continue-body'

let db: Database.Database | undefined

afterEach(() => {
  db?.close()
  db = undefined
})

function seedSameFingerprintSubmissions(
  database: Database.Database,
  count: number,
  offset = 0
): void {
  database.exec('BEGIN')
  try {
    const insert = database.prepare(
      `INSERT INTO journal_submission_attempts(
        session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id,
        ordinal, submitted_at, fingerprint, dispatch_state, admitted_personal, payload_json
      ) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, 'accepted', 0, '{"origin":"host"}')`
    )
    for (let i = 0; i < count; i++) {
      const seq = offset + i
      const tag = seq.toString(16).padStart(16, '0')
      const ts = 1_700_000_000_000 + seq
      const messageId = `${ts.toString()}-${tag}${'a'.repeat(16)}`
      insert.run(SESSION, EPOCH, messageId, seq + 1, `orca:${messageId}`, seq, ts, FINGERPRINT)
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

it('uses journal_submission_tags PRIMARY KEY and keeps submission-with-tag O(log K) across 10x same-fingerprint history', () => {
  for (const count of [100, 1_000]) {
    db?.close()
    const database = new Database(':memory:')
    db = database
    migrateJournalDomainSchema(database)
    seedSameFingerprintSubmissions(database, count)

    const plan = database
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT message_id FROM journal_submission_tags
         WHERE session_id=? AND epoch=? AND fingerprint=? AND tag=?
         LIMIT 1`
      )
      .all(SESSION, EPOCH, FINGERPRINT, 'ffffffffffffffff')
      .map((row) => String(row.detail ?? ''))
      .join('\n')
    expect(plan).toContain('USING PRIMARY KEY')

    const missScope = new JournalSqlScope(database, SESSION, EPOCH)
    const miss = readJournalSqlInput(missScope, {
      kind: 'submission-with-tag',
      fingerprint: FINGERPRINT,
      tag: 'ffffffffffffffff'
    })
    expect(miss).toEqual({ kind: 'submission-with-tag', messageId: null })
    expect(missScope.work.rows).toBe(0)

    const targetTag = (count - 1).toString(16).padStart(16, '0')
    const hitScope = new JournalSqlScope(database, SESSION, EPOCH)
    const hit = readJournalSqlInput(hitScope, {
      kind: 'submission-with-tag',
      fingerprint: FINGERPRINT,
      tag: targetTag
    })
    expect(hit).toEqual({
      kind: 'submission-with-tag',
      messageId: expect.stringMatching(new RegExp(`^\\d{13}-${targetTag}[0-9a-f]{16}$`))
    })
    expect(hitScope.work.rows).toBe(1)

    // Rejecting the submission removes its tag entry via the UPDATE trigger.
    const hitMessageId = hit.kind === 'submission-with-tag' ? hit.messageId : null
    expect(hitMessageId).toEqual(expect.any(String))
    database
      .prepare(
        "UPDATE journal_submission_attempts SET dispatch_state='rejected' WHERE session_id=? AND epoch=? AND message_id=?"
      )
      .run(SESSION, EPOCH, hitMessageId)
    const afterReject = readJournalSqlInput(new JournalSqlScope(database, SESSION, EPOCH), {
      kind: 'submission-with-tag',
      fingerprint: FINGERPRINT,
      tag: targetTag
    })
    expect(afterReject).toEqual({ kind: 'submission-with-tag', messageId: null })
  }
})

it('does not scan pre-upgrade history on startup and keeps post-upgrade submission-with-tag O(log K)', () => {
  for (const postUpgradeCount of [100, 1_000]) {
    db?.close()
    const database = new Database(':memory:')
    db = database
    database.exec(JOURNAL_DOMAIN_SCHEMA_001)
    database.pragma('user_version = 2')
    // Pre-upgrade history predates this feature and must not be scanned on open.
    seedSameFingerprintSubmissions(database, 500, 0)

    migrateJournalDomainSchema(database)

    const preUpgradeIndexed = database
      .prepare('SELECT count(*) AS n FROM journal_submission_tags')
      .get()
    expect(Number(preUpgradeIndexed?.n ?? -1)).toBe(0)

    // Post-upgrade continuation submissions populate journal_submission_tags via triggers and stay O(log K).
    seedSameFingerprintSubmissions(database, postUpgradeCount, 1_000)

    const missScope = new JournalSqlScope(database, SESSION, EPOCH)
    expect(
      readJournalSqlInput(missScope, {
        kind: 'submission-with-tag',
        fingerprint: FINGERPRINT,
        tag: 'ffffffffffffffff'
      })
    ).toEqual({ kind: 'submission-with-tag', messageId: null })
    expect(missScope.work.rows).toBe(0)

    const targetTag = (1_000 + postUpgradeCount - 1).toString(16).padStart(16, '0')
    const hitScope = new JournalSqlScope(database, SESSION, EPOCH)
    expect(
      readJournalSqlInput(hitScope, {
        kind: 'submission-with-tag',
        fingerprint: FINGERPRINT,
        tag: targetTag
      })
    ).toEqual({
      kind: 'submission-with-tag',
      messageId: expect.stringMatching(new RegExp(`^\\d{13}-${targetTag}[0-9a-f]{16}$`))
    })
    expect(hitScope.work.rows).toBe(1)
  }
})

it('ignores ordinary client composer sends and skips tag rewrites when pending transitions to accepted', () => {
  const database = new Database(':memory:')
  db = database
  migrateJournalDomainSchema(database)

  // Ordinary 46-char client sends (admitted_personal=1, origin='client') must never populate journal_submission_tags.
  const insertClient = database.prepare(
    `INSERT INTO journal_submission_attempts(
      session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id,
      ordinal, submitted_at, fingerprint, dispatch_state, admitted_personal, payload_json
    ) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, 'pending', 1, '{"origin":"client"}')`
  )
  for (let i = 0; i < 50; i++) {
    const id = `${(1_700_000_000_000 + i).toString()}-${i.toString(16).padStart(32, '0')}`
    insertClient.run(SESSION, EPOCH, id, i + 1, `orca:${id}`, i, 1_700_000_000_000 + i, FINGERPRINT)
  }
  database
    .prepare(
      "UPDATE journal_submission_attempts SET dispatch_state='accepted' WHERE session_id=? AND epoch=?"
    )
    .run(SESSION, EPOCH)
  expect(
    Number(database.prepare('SELECT count(*) AS n FROM journal_submission_tags').get()?.n ?? -1)
  ).toBe(0)

  // A pending host continuation inserts 1 tag row; transitioning pending -> accepted must perform 0 tag-table mutations.
  const contId = '1700000001000-abcdef0123456789fedcba9876543210'
  database
    .prepare(
      `INSERT INTO journal_submission_attempts(
        session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id,
        ordinal, submitted_at, fingerprint, dispatch_state, admitted_personal, payload_json
      ) VALUES (?, ?, ?, 100, 0, 1, ?, 100, 1700000001000, ?, 'pending', 0, '{"origin":"host"}')`
    )
    .run(SESSION, EPOCH, contId, `orca:${contId}`, FINGERPRINT)
  const beforeChanges = Number(database.prepare('SELECT total_changes() AS n').get()?.n ?? 0)
  database
    .prepare(
      "UPDATE journal_submission_attempts SET dispatch_state='accepted' WHERE session_id=? AND epoch=? AND message_id=?"
    )
    .run(SESSION, EPOCH, contId)
  const afterChanges = Number(database.prepare('SELECT total_changes() AS n').get()?.n ?? 0)
  expect(afterChanges - beforeChanges).toBe(1)
  expect(
    readJournalSqlInput(new JournalSqlScope(database, SESSION, EPOCH), {
      kind: 'submission-with-tag',
      fingerprint: FINGERPRINT,
      tag: 'abcdef0123456789'
    })
  ).toEqual({ kind: 'submission-with-tag', messageId: contId })
})
