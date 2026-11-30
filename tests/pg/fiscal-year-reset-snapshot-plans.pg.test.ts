/**
 * pg-real: fiscal_year_reset_snapshot answers exactly as before after
 * 20261130001212 rewrote its cross-year reference check (one EXISTS per
 * reference column instead of an IN over three columns) and its
 * documents_to_detach count (a UNION of the two links instead of an OR).
 *
 * The definition before (20261109153200) is loaded from its own migration
 * file under another name, and both run on the same books: storno pairs and
 * a rättelse across years in both directions, references that stay inside
 * one year, an entry with two references into the year, and documents on an
 * entry, on a line, on both and on neither, plus a second company. The two
 * answers must be equal for every year of both companies.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getPool } from '@/tests/pg/setup'
import { seedCompany, insertFiscalPeriod } from '@/tests/pg/fixtures'

const BEFORE = 'fiscal_year_reset_snapshot_before_index_plans'

type Snapshot = {
  ok: boolean
  code?: string
  blockers?: Array<{ code: string; count?: number }>
  counts?: { vouchers: number; documents_to_detach: number }
}

function definitionBefore(): string {
  const source = readFileSync(
    join(process.cwd(), 'supabase/migrations/20261109153200_sie_import_undone_at.sql'),
    'utf8',
  )
  const head = 'CREATE OR REPLACE FUNCTION public.fiscal_year_reset_snapshot('
  const start = source.indexOf(head)
  const end = source.indexOf('$function$;', start)
  if (start < 0 || end < 0) throw new Error('fiscal_year_reset_snapshot not found in 20261109153200')
  return `CREATE OR REPLACE FUNCTION public.${BEFORE}(` + source.slice(start + head.length, end + '$function$;'.length)
}

async function snapshot(fn: string, companyId: string, periodId: string): Promise<Snapshot> {
  const { rows } = await getPool().query<{ result: Snapshot }>(
    `SELECT public.${fn}($1::uuid, $2::uuid) AS result`,
    [companyId, periodId],
  )
  return rows[0].result
}

/** A verifikat with two lines and optional references, posted unless asked not to be. */
async function insertEntry(params: {
  companyId: string
  userId: string
  periodId: string
  entryDate: string
  voucherNumber: number
  status?: 'posted' | 'draft'
  sourceType?: string
  correctionOfId?: string
  reversesId?: string
}): Promise<{ id: string; lineId: string }> {
  const id = randomUUID()
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, entry_date,
          description, source_type, status, correction_of_id, reverses_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'Snapshot plans', $7, 'draft', $8, $9)`,
      [
        id,
        params.userId,
        params.companyId,
        params.periodId,
        params.voucherNumber,
        params.entryDate,
        params.sourceType ?? 'manual',
        params.correctionOfId ?? null,
        params.reversesId ?? null,
      ],
    )
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, '1930', 1000, 0), ($1, '3001', 0, 1000)
       RETURNING id`,
      [id],
    )
    if ((params.status ?? 'posted') === 'posted') {
      await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
    }
    await client.query('COMMIT')
    return { id, lineId: rows[0].id }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** Storno: the reversal points at the original and the original is marked reversed by it. */
async function markReversed(originalId: string, stornoId: string): Promise<void> {
  await getPool().query(
    `UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`,
    [originalId, stornoId],
  )
}

async function insertDocument(params: {
  companyId: string
  userId: string
  entryId?: string
  lineId?: string
}): Promise<void> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, storage_path, file_name, sha256_hash, journal_entry_id, journal_entry_line_id)
     VALUES ($1, $2, $3, $4, 'underlag.pdf', $5, $6, $7)`,
    [id, params.userId, params.companyId, `test/${id}.pdf`, `hash-${id}`, params.entryId ?? null, params.lineId ?? null],
  )
}

describe('fiscal_year_reset_snapshot after 20261130001212', () => {
  beforeAll(async () => {
    await getPool().query(definitionBefore())
  })

  afterAll(async () => {
    await getPool().query(`DROP FUNCTION IF EXISTS public.${BEFORE}(uuid, uuid)`)
  })

  it('returns what the definition before it returned, for every year of both companies', async () => {
    const a = await seedCompany()
    const y2026 = a.fiscalPeriodId
    const y2025 = await insertFiscalPeriod({
      userId: a.userId, companyId: a.companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31',
    })
    const y2027 = await insertFiscalPeriod({
      userId: a.userId, companyId: a.companyId, name: '2027', periodStart: '2027-01-01', periodEnd: '2027-12-31',
    })
    const entry = (periodId: string, entryDate: string, voucherNumber: number, extra: Partial<Parameters<typeof insertEntry>[0]> = {}) =>
      insertEntry({ companyId: a.companyId, userId: a.userId, periodId, entryDate, voucherNumber, ...extra })

    // 2026, the year the snapshot is asked about.
    const t1 = await entry(y2026, '2026-02-01', 1)
    const t2 = await entry(y2026, '2026-03-01', 2)
    const t3 = await entry(y2026, '2026-04-01', 3)
    const t4 = await entry(y2026, '2026-05-01', 4)
    const t5 = await entry(y2026, '2026-06-01', 5)
    // The other years.
    const o2025 = await entry(y2025, '2025-03-01', 1)
    const p2025 = await entry(y2025, '2025-04-01', 2)
    const o2027 = await entry(y2027, '2027-01-15', 1)

    // Storno across years, 2027 reverses 2026: the storno points in by
    // reverses_id (and the original out by reversed_by_id).
    const s2027 = await entry(y2027, '2027-02-01', 2, { sourceType: 'storno', reversesId: t1.id })
    await markReversed(t1.id, s2027.id)
    // Storno across years, 2026 reverses 2025: the original points in by
    // reversed_by_id.
    const s2026 = await entry(y2026, '2026-07-01', 6, { sourceType: 'storno', reversesId: p2025.id })
    await markReversed(p2025.id, s2026.id)
    // Rättelse across years, 2027 corrects 2026, posted.
    await entry(y2027, '2027-03-01', 3, { sourceType: 'correction', correctionOfId: t2.id })
    // A draft in 2027 with two references into 2026: counted once.
    await entry(y2027, '2027-04-01', 0, { status: 'draft', correctionOfId: t3.id, reversesId: t4.id })
    // References that do not cross into 2026: 2027 to 2025, and 2026 to 2026.
    await entry(y2027, '2027-05-01', 4, { sourceType: 'correction', correctionOfId: o2025.id })
    await entry(y2026, '2026-08-01', 7, { sourceType: 'correction', correctionOfId: t5.id })

    // Documents: on a 2026 entry, on a 2026 line, on both links of one 2026
    // entry, on two different 2026 entries at once, on a 2025 entry with a
    // 2026 line, and outside 2026 or attached to nothing.
    const doc = (link: { entryId?: string; lineId?: string }) =>
      insertDocument({ companyId: a.companyId, userId: a.userId, ...link })
    await doc({ entryId: t1.id })
    await doc({ lineId: t2.lineId })
    await doc({ entryId: t3.id, lineId: t3.lineId })
    await doc({ entryId: t4.id, lineId: t5.lineId })
    await doc({ entryId: o2025.id, lineId: s2026.lineId })
    await doc({ entryId: o2025.id })
    await doc({ lineId: o2027.lineId })
    await doc({})

    // A second company with its own documents and storno pair.
    const b = await seedCompany()
    const b2027 = await insertFiscalPeriod({
      userId: b.userId, companyId: b.companyId, name: '2027', periodStart: '2027-01-01', periodEnd: '2027-12-31',
    })
    const bEntry = await insertEntry({
      companyId: b.companyId, userId: b.userId, periodId: b.fiscalPeriodId, entryDate: '2026-02-01', voucherNumber: 1,
    })
    const bStorno = await insertEntry({
      companyId: b.companyId, userId: b.userId, periodId: b2027, entryDate: '2027-02-01', voucherNumber: 1,
      sourceType: 'storno', reversesId: bEntry.id,
    })
    await markReversed(bEntry.id, bStorno.id)
    await insertDocument({ companyId: b.companyId, userId: b.userId, entryId: bEntry.id, lineId: bEntry.lineId })

    // The year asked about: the fixture reaches every rewritten branch.
    const after2026 = await snapshot('fiscal_year_reset_snapshot', a.companyId, y2026)
    expect(after2026.blockers).toContainEqual({ code: 'cross_year_reference', count: 4 })
    expect(after2026.counts).toEqual({ vouchers: 7, documents_to_detach: 5 })

    const cases: Array<[string, string]> = [
      [a.companyId, y2026],
      [a.companyId, y2025],
      [a.companyId, y2027],
      [b.companyId, b.fiscalPeriodId],
      [b.companyId, b2027],
      [a.companyId, b.fiscalPeriodId],
    ]
    for (const [companyId, periodId] of cases) {
      const before = await snapshot(BEFORE, companyId, periodId)
      const after = await snapshot('fiscal_year_reset_snapshot', companyId, periodId)
      expect(after, `${companyId} ${periodId}`).toEqual(before)
    }
  })
})
