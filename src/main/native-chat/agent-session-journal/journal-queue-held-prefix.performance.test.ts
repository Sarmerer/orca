import { expect, it, vi } from 'vitest'
import Database from '../../sqlite/sync-database'
import { migrateJournalDomainSchema } from './journal-domain-schema'
import { nextJournalDomainQueueCard } from './journal-domain-submission-consume'

// #56555: held cards (a pick refused at claim holds its card in place) are skipped in SQL, so each
// claim reads one page however many held cards sit ahead of the next card that can go.
it.each([100, 1_000])('reads one queue page past %i held cards', (count) => {
  const db = new Database(':memory:')
  const target = { sessionId: 'chat', epoch: 'epoch' }
  try {
    migrateJournalDomainSchema(db)
    db.prepare(
      `INSERT INTO journal_chat_state(session_id,workspace_id,epoch) VALUES('chat','workspace','epoch')`
    ).run()
    const insert = db.prepare(`INSERT INTO journal_queue_cards(session_id,epoch,message_id,revision,
      state,position,payload_json) VALUES('chat','epoch',?,1,'waiting',?,?)`)
    const card = (index: number, holdReason: string | null) => {
      const messageId = `m${String(index).padStart(5, '0')}`
      insert.run(
        messageId,
        index,
        JSON.stringify({
          messageId,
          state: 'waiting',
          position: index,
          holdReason,
          deliveryMode: 'queue',
          body: { text: `card ${index}` }
        })
      )
    }
    for (let index = 0; index < count; index++) {
      card(index, 'failedSend')
    }
    card(count, null)
    const statements = vi.spyOn(db, 'prepare')
    const pick = nextJournalDomainQueueCard(db, target, {
      reopenFloor: null,
      now: 0,
      steer: false,
      automatic: true
    })
    expect(pick).toMatchObject({ kind: 'selected', card: { position: count } })
    const pages = statements.mock.calls.filter(([sql]) =>
      sql.includes('FROM journal_queue_cards AS card')
    )
    expect(pages).toHaveLength(1)
  } finally {
    db.close()
  }
})
