/**
 * pin_document_on_transaction: a document is taken off the rows the caller
 * read and pinned to another in one step under a lock. Two callers at the
 * same moment never pin one document to two bank rows, and a row an approval
 * is booking right now keeps its document. When what the caller read is no
 * longer true, nothing is written.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, insertPostedJournalEntry, insertTransaction, seedCompany } from './fixtures'
import { getClient, getPool, withUserContext } from './setup'

interface Seed {
  userId: string
  companyId: string
  fiscalPeriodId: string
  /** Two unbooked bank rows and a document on neither. */
  row: string
  other: string
  doc: string
}

async function seed(): Promise<Seed> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const row = await insertTransaction({ companyId, userId })
  const other = await insertTransaction({ companyId, userId })
  return { userId, companyId, fiscalPeriodId, row, other, doc: await insertDocument(userId, companyId) }
}

async function insertDocument(userId: string, companyId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, user_id, company_id, storage_path, file_name, sha256_hash)
     VALUES ($1, $2, $3, $4, 'faktura.pdf', $5)`,
    [id, userId, companyId, `test/${id}.pdf`, id.replace(/-/g, '').padEnd(64, '0')],
  )
  return id
}

type Pin = { outcome: string; journal_entry_id: string | null }

async function pin(
  s: Seed,
  row: string,
  options: { leaves?: string[]; documentEntry?: string; doc?: string; client?: PoolClient } = {},
): Promise<Pin> {
  const { rows } = await (options.client ?? getPool()).query<Pin>(
    `SELECT outcome, journal_entry_id::text FROM public.pin_document_on_transaction($1, $2, $3, $4, $5)`,
    [s.companyId, row, options.doc ?? s.doc, options.documentEntry ?? null, options.leaves ?? []],
  )
  return rows[0]!
}

async function pins(s: Seed): Promise<Record<string, string | null>> {
  const { rows } = await getPool().query<{ id: string; document_id: string | null }>(
    `SELECT id::text, document_id::text FROM public.transactions WHERE company_id = $1`,
    [s.companyId],
  )
  return Object.fromEntries(rows.map((r) => [r.id, r.document_id]))
}

async function post(s: Seed): Promise<string> {
  return insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    entryDate: '2026-06-01',
    lines: [
      { accountNumber: '6540', debitAmount: 100, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 100 },
    ],
  })
}

describe('pin_document_on_transaction', () => {
  it('lets the second of two callers wait, and tells it that the first one took the document', async () => {
    const s = await seed()
    const [first, second] = [await getClient(), await getClient()]
    try {
      await first.query('BEGIN')
      expect(await pin(s, s.row, { client: first })).toEqual({ outcome: 'pinned', journal_entry_id: null })

      // Both read that nobody holds it. The second waits for the first.
      let answered = false
      const waiting = pin(s, s.other, { client: second }).then((answer) => {
        answered = true
        return answer
      })
      await expect
        .poll(async () => {
          const { rows } = await getPool().query(`SELECT 1 FROM pg_locks WHERE NOT granted AND pid = $1`, [
            (second as unknown as { processID: number }).processID,
          ])
          return rows.length
        }, { timeout: 5000 })
        .toBeGreaterThan(0)
      expect(answered).toBe(false)

      await first.query('COMMIT')
      expect(await waiting).toEqual({ outcome: 'changed', journal_entry_id: null })
    } finally {
      first.release()
      second.release()
    }
    expect(await pins(s)).toEqual({ [s.row]: s.doc, [s.other]: null })
  })

  it('moves the document off the row it was read on, its inbox item too', async () => {
    const s = await seed()
    await pin(s, s.other)
    const { rows: [item] } = await getPool().query<{ id: string }>(
      `INSERT INTO public.invoice_inbox_items (company_id, user_id, source, status, document_id, matched_transaction_id)
       VALUES ($1, $2, 'upload', 'received', $3, $4) RETURNING id::text`,
      [s.companyId, s.userId, s.doc, s.other],
    )

    expect(await pin(s, s.row, { leaves: [s.other] })).toEqual({ outcome: 'pinned', journal_entry_id: null })

    expect(await pins(s)).toEqual({ [s.row]: s.doc, [s.other]: null })
    const { rows } = await getPool().query(`SELECT matched_transaction_id FROM public.invoice_inbox_items WHERE id = $1`, [item!.id])
    expect(rows).toEqual([{ matched_transaction_id: null }])
  })

  it('counts a row only the inbox item is matched to as holding the document', async () => {
    const s = await seed()
    await getPool().query(
      `INSERT INTO public.invoice_inbox_items (company_id, user_id, source, status, document_id, matched_transaction_id)
       VALUES ($1, $2, 'upload', 'received', $3, $4)`,
      [s.companyId, s.userId, s.doc, s.other],
    )
    expect((await pin(s, s.row)).outcome).toBe('changed')
    expect(await pins(s)).toEqual({ [s.row]: null, [s.other]: null })
  })

  it('leaves the document on a row an approval is booking right now', async () => {
    const s = await seed()
    await pin(s, s.other)
    const { rows: [operation] } = await getPool().query<{ id: string }>(
      `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params, status)
       VALUES ($1, $2, 'categorize_transaction', 'Bokför', jsonb_build_object('transaction_id', $3::text), 'committing')
       RETURNING id::text`,
      [s.userId, s.companyId, s.other],
    )

    expect((await pin(s, s.row, { leaves: [s.other] })).outcome).toBe('being_booked')
    expect(await pins(s)).toEqual({ [s.row]: null, [s.other]: s.doc })

    // That approval ended without booking the row: the document moves.
    await getPool().query(`UPDATE public.pending_operations SET status = 'pending' WHERE id = $1`, [operation!.id])
    expect((await pin(s, s.row, { leaves: [s.other] })).outcome).toBe('pinned')
    expect(await pins(s)).toEqual({ [s.row]: s.doc, [s.other]: null })
  })

  it('never touches the lock of a row that is being booked: the booking would be refused as busy', async () => {
    const s = await seed()
    await pin(s, s.other)
    await getPool().query(
      `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params, status)
       VALUES ($1, $2, 'categorize_transaction', 'Bokför', jsonb_build_object('transaction_id', $3::text), 'committing')`,
      [s.userId, s.companyId, s.other],
    )
    const booking = await getPool().connect()
    const mover = await getPool().connect()
    try {
      await booking.query('BEGIN')
      await booking.query(`SELECT 1 FROM public.transactions WHERE id = $1 FOR UPDATE NOWAIT`, [s.other])
      await mover.query(`SET lock_timeout = '500ms'`)
      const { rows } = await mover.query(
        `SELECT outcome FROM public.pin_document_on_transaction($1, $2, $3, NULL, ARRAY[$4]::uuid[])`,
        [s.companyId, s.row, s.doc, s.other],
      )
      expect(rows).toEqual([{ outcome: 'being_booked' }])
    } finally {
      await mover.query('RESET lock_timeout')
      await booking.query('ROLLBACK')
      booking.release()
      mover.release()
    }
  })

  it('keeps an approval of the row it leaves from starting until the document has moved', async () => {
    const s = await seed()
    await pin(s, s.other)
    const { rows: [operation] } = await getPool().query<{ id: string }>(
      `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params, status)
       VALUES ($1, $2, 'categorize_transaction', 'Bokför', jsonb_build_object('transaction_id', $3::text), 'pending')
       RETURNING id::text`,
      [s.userId, s.companyId, s.other],
    )
    const mover = await getPool().connect()
    try {
      await mover.query('BEGIN')
      await mover.query(
        `SELECT * FROM public.pin_document_on_transaction($1, $2, $3, NULL, ARRAY[$4]::uuid[])`,
        [s.companyId, s.row, s.doc, s.other],
      )
      let claimed = false
      const claim = getPool()
        .query(`UPDATE public.pending_operations SET status = 'committing' WHERE id = $1 AND status = 'pending'`, [operation!.id])
        .then(() => { claimed = true })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(claimed).toBe(false)
      await mover.query('COMMIT')
      await claim
    } finally {
      mover.release()
    }
    expect(await pins(s)).toEqual({ [s.row]: s.doc, [s.other]: null })
  })

  it('takes nothing off a row that is booked by now', async () => {
    const s = await seed()
    await pin(s, s.other)
    await getPool().query(`UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1`, [s.other, await post(s)])

    expect((await pin(s, s.row, { leaves: [s.other] })).outcome).toBe('changed')
    expect(await pins(s)).toEqual({ [s.row]: null, [s.other]: s.doc })
  })

  it('writes nothing when the document went onto a verifikat after it was read', async () => {
    const s = await seed()
    const entry = await post(s)
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [entry, s.doc])

    expect((await pin(s, s.row)).outcome).toBe('changed')
    expect(await pins(s)).toEqual({ [s.row]: null, [s.other]: null })
  })

  it('pins a document already on the row\'s own verifikat beside the other rows that share it, and names the booking', async () => {
    const s = await seed()
    const entry = await post(s)
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [entry, s.doc])
    await getPool().query(`UPDATE public.transactions SET journal_entry_id = $2, document_id = $3 WHERE id = $1`, [s.other, entry, s.doc])
    await getPool().query(`UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1`, [s.row, entry])

    expect(await pin(s, s.row, { documentEntry: entry })).toEqual({ outcome: 'pinned', journal_entry_id: entry })
    expect(await pins(s)).toEqual({ [s.row]: s.doc, [s.other]: s.doc })
  })

  it('still refuses to replace a document that is a verifikat\'s underlag, with nothing moved', async () => {
    const s = await seed()
    const booked = await insertDocument(s.userId, s.companyId)
    await pin(s, s.row, { doc: booked })
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [await post(s), booked])
    await pin(s, s.other)

    await expect(pin(s, s.row, { leaves: [s.other] })).rejects.toThrow(/BFL_DOCUMENT_IMMUTABILITY/)
    expect(await pins(s)).toEqual({ [s.row]: booked, [s.other]: s.doc })
  })

  it('swaps the documents of two rows at the same moment without a deadlock', async () => {
    const s = await seed()
    const second = await insertDocument(s.userId, s.companyId)
    await pin(s, s.row)
    await pin(s, s.other, { doc: second })

    const outcomes = await Promise.all([
      pin(s, s.row, { doc: second, leaves: [s.other] }),
      pin(s, s.other, { leaves: [s.row] }),
    ])

    expect(outcomes.map((o) => o.outcome)).toEqual(['pinned', 'pinned'])
    const held = Object.values(await pins(s)).filter(Boolean)
    expect(new Set(held).size).toBe(held.length)
  })

  it('reaches only the caller\'s own company, and only for a role that may write', async () => {
    const s = await seed()
    const stranger = await seedCompany()
    const asUser = (userId: string) => withUserContext(userId, (client) => pin(s, s.row, { client }))

    expect((await asUser(s.userId)).outcome).toBe('pinned')
    expect((await asUser(stranger.userId)).outcome).toBe('transaction_not_found')
    // A viewer may read the row, never change it: nothing is said to be pinned.
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: s.companyId, userId: viewer, role: 'viewer' })
    expect((await asUser(viewer)).outcome).toBe('transaction_not_found')
    expect(await pins(s)).toEqual({ [s.row]: null, [s.other]: null })
  })
})
