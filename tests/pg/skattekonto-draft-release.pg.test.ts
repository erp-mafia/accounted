import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import { insertDraftJournalEntry, seedCompany } from './fixtures'
import { releaseSkattekontoRowsTheDraftNoLongerBooks } from '@/lib/skatteverket/skattekonto-draft-release'

/**
 * A skattekonto row's draft (Bokför: source_type 'tax_account', source_id =
 * the row, the row linked to it) edited until it no longer moves 1630, then
 * posted. Against the real schema: the release before the commit
 * (lib/skatteverket/skattekonto-draft-release.ts) unlinks the row and clears
 * the draft's source_id, which the immutability trigger allows on a draft,
 * so after the posting journal_entries_system_source_live_unique lets the row
 * be booked again. Without the release, the posted verifikat keeps the row's
 * id and the index refuses the row's next Bokför for good.
 */
const INDEX = /journal_entries_system_source_live_unique/

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const rest = createPgRest({ role: 'service_role' })
const supabase: SupabaseClient = createClient('http://pg-real.invalid', 'pg-real-service-role', {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: rest.fetch },
  realtime: { transport: UnusedRealtimeTransport as never },
})

afterEach(() => {
  expect(rest.unsupported.splice(0)).toEqual([])
})

type Line = [account: string, debit: number, credit: number]

async function insertLines(entryId: string, lines: Line[]): Promise<void> {
  for (const [index, [account, debit, credit]] of lines.entries()) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines
         (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order, dimensions)
       VALUES ($1, $2, $3, $4, 'SEK', $5, '{}'::jsonb)`,
      [entryId, account, debit, credit, index],
    )
  }
}

/** A settled moms debit on the skattekonto, its Bokför draft holding `lines`, and the row linked to the draft. */
async function bookedRowWithDraft(lines: Line[]): Promise<{ companyId: string; userId: string; fiscalPeriodId: string; rowId: string; draftId: string }> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const rowId = randomUUID()
  await getPool().query(
    `INSERT INTO public.skattekonto_transactions
       (id, company_id, dedup_key, transaktionsdatum, transaktionstext, belopp_skatteverket, status)
     VALUES ($1, $2, $3, '2026-06-01', 'Moms maj', -5000, 'booked')`,
    [rowId, companyId, `pg-real-${rowId}`],
  )
  const draftId = await insertDraftJournalEntry({
    userId,
    companyId,
    fiscalPeriodId,
    entryDate: '2026-06-01',
    description: 'Skattekonto: Moms maj',
    sourceType: 'tax_account',
    sourceId: rowId,
    voucherNumber: 7,
  })
  await insertLines(draftId, lines)
  await getPool().query(`UPDATE public.skattekonto_transactions SET journal_entry_id = $2 WHERE id = $1`, [rowId, draftId])
  return { companyId, userId, fiscalPeriodId, rowId, draftId }
}

async function post(entryId: string): Promise<void> {
  await getPool().query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [entryId])
}

async function rowLink(rowId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ journal_entry_id: string | null }>(
    `SELECT journal_entry_id FROM public.skattekonto_transactions WHERE id = $1`,
    [rowId],
  )
  return rows[0].journal_entry_id
}

async function entry(entryId: string): Promise<{ status: string; source_type: string; source_id: string | null }> {
  const { rows } = await getPool().query<{ status: string; source_type: string; source_id: string | null }>(
    `SELECT status, source_type, source_id FROM public.journal_entries WHERE id = $1`,
    [entryId],
  )
  return rows[0]
}

function nextBokfor(seeded: { userId: string; companyId: string; fiscalPeriodId: string }, rowId: string) {
  return insertDraftJournalEntry({
    userId: seeded.userId,
    companyId: seeded.companyId,
    fiscalPeriodId: seeded.fiscalPeriodId,
    entryDate: '2026-06-01',
    description: 'Skattekonto: Moms maj',
    sourceType: 'tax_account',
    sourceId: rowId,
  })
}

describe('a skattekonto draft edited off the skattekonto, then posted', () => {
  it('without the release, the posted verifikat keeps the row and its next Bokför is refused (the bug)', async () => {
    const seeded = await bookedRowWithDraft([
      ['2650', 5000, 0],
      ['2018', 0, 5000],
    ])
    await post(seeded.draftId)

    expect(await rowLink(seeded.rowId)).toBe(seeded.draftId)
    await expect(nextBokfor(seeded, seeded.rowId)).rejects.toThrow(INDEX)
  })

  it('with the release, the row is unlinked, the posted verifikat names no row, and the row can be booked again', async () => {
    const seeded = await bookedRowWithDraft([
      ['2650', 5000, 0],
      ['2018', 0, 5000],
    ])

    const released = await releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, seeded.companyId, seeded.draftId)
    expect(released?.skattekonto_transaction_ids).toEqual([seeded.rowId])
    await post(seeded.draftId)

    expect(await rowLink(seeded.rowId)).toBeNull()
    expect(await entry(seeded.draftId)).toEqual({ status: 'posted', source_type: 'tax_account', source_id: null })
    await expect(nextBokfor(seeded, seeded.rowId)).resolves.toBeTruthy()
  })

  it('an unedited draft keeps its row and its source', async () => {
    const seeded = await bookedRowWithDraft([
      ['2650', 5000, 0],
      ['1630', 0, 5000],
    ])

    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, seeded.companyId, seeded.draftId)).resolves.toBeNull()
    await post(seeded.draftId)

    expect(await rowLink(seeded.rowId)).toBe(seeded.draftId)
    expect((await entry(seeded.draftId)).source_id).toBe(seeded.rowId)
  })
})
