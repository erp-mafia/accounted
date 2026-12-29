/**
 * The verifikat list's correction fold over a real PostgREST.
 *
 * The fold is filtered joins of journal_entries to itself (applyCorrectionFold,
 * lib/bookkeeping/correction-fold.ts): embeds under an alias with no columns,
 * filters two joins down, and `<alias>.is.null` inside `or`. PostgREST reads
 * all of that, and which way each self-join points; a mocked client accepts
 * any string. Here the route's joins and filters run against stored verifikat
 * and must leave exactly the ones the fold's rule leaves, with a count that
 * agrees.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { CORRECTION_FOLD_JOINS, applyCorrectionFold } from '@/lib/bookkeeping/correction-fold'
import {
  applyVerifikatSearch,
  readVerifikatQuerySearch,
  verifikatSearchJoins,
} from '@/lib/bookkeeping/verifikat-search'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Seed = Awaited<ReturnType<typeof seedCompany>>

interface EntryOptions {
  sourceType?: 'manual' | 'storno' | 'correction'
  status?: 'draft' | 'posted' | 'reversed'
  reverses?: string
  corrects?: string
}

/** A verifikat as it stands in the ledger, named by its text: the chain is the point, not how it got there. */
async function book(seed: Seed, voucherNumber: number, description: string, options: EntryOptions = {}): Promise<string> {
  const id = randomUUID()
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
          description, source_type, status, reverses_id, correction_of_id)
       VALUES ($1, $2, $3, $4, $5, 'A', '2026-03-15', $6, $7, $8, $9, $10)`,
      [
        id, seed.userId, seed.companyId, seed.fiscalPeriodId, voucherNumber, description,
        options.sourceType ?? 'manual', options.status ?? 'posted', options.reverses ?? null, options.corrects ?? null,
      ],
    )
    await connection.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, '5010', 1000, 0), ($1, '1930', 0, 1000)`,
      [id],
    )
    await connection.query('COMMIT')
    return id
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    connection.release()
  }
}

describe('the correction fold over a real PostgREST', () => {
  const supabase = createToolPgClient()
  let companyId: string

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId

    await book(seed, 1, 'Plain')
    // Corrected: the original and its storno go, the correction stays.
    const wrong = await book(seed, 2, 'Wrong', { status: 'reversed' })
    await book(seed, 3, 'Storno of Wrong', { sourceType: 'storno', reverses: wrong })
    await book(seed, 4, 'Right', { sourceType: 'correction', corrects: wrong })
    // Reversed and not corrected: both stay.
    const voided = await book(seed, 5, 'Voided', { status: 'reversed' })
    await book(seed, 6, 'Storno of Voided', { sourceType: 'storno', reverses: voided })
    // A correction that is still a draft folds nothing.
    const pending = await book(seed, 7, 'Pending', { status: 'reversed' })
    await book(seed, 8, 'Storno of Pending', { sourceType: 'storno', reverses: pending })
    await book(seed, 0, 'Draft for Pending', { sourceType: 'correction', status: 'draft', corrects: pending })
    // A correction that was corrected in turn. Only a posted correction folds
    // what it corrects, so the first original and its storno show again.
    const first = await book(seed, 9, 'First', { status: 'reversed' })
    await book(seed, 10, 'Storno of First', { sourceType: 'storno', reverses: first })
    const second = await book(seed, 11, 'Second', { sourceType: 'correction', status: 'reversed', corrects: first })
    await book(seed, 12, 'Storno of Second', { sourceType: 'storno', reverses: second })
    await book(seed, 13, 'Third', { sourceType: 'correction', corrects: second })
    // A storno that names no original stays.
    await book(seed, 14, 'Storno of nothing', { sourceType: 'storno' })
  }, 30_000)

  /** The list's direct query in its default view, as the route builds it. */
  const list = async ({ search = null as string | null, from = 0, to = 49 } = {}) => {
    const needle = search ? readVerifikatQuerySearch(search, { periodId: null }) : null
    const query = supabase
      .from('journal_entries')
      .select(`*, lines:journal_entry_lines(*)${needle ? verifikatSearchJoins(needle) : ''}${CORRECTION_FOLD_JOINS}`, { count: 'exact' })
      .eq('company_id', companyId)
      .neq('status', 'draft')
      .order('voucher_number', { ascending: true })
      .range(from, to)
    const searched = search && needle ? applyVerifikatSearch(query, search, needle) : query
    const { data, error, count } = await applyCorrectionFold(searched, companyId)
    expect(error).toBeNull()
    const rows = (data ?? []) as unknown as (Record<string, unknown> & { description: string; lines: unknown[] })[]
    return { rows, texts: rows.map((row) => row.description), count }
  }

  const FOLDED_LIST = [
    'Plain', 'Right', 'Voided', 'Storno of Voided', 'Pending', 'Storno of Pending',
    'First', 'Storno of First', 'Third', 'Storno of nothing',
  ]

  it('folds a corrected verifikat and its storno, and nothing else', async () => {
    const { texts, count } = await list()
    expect(texts).toEqual(FOLDED_LIST)
    expect(count).toBe(FOLDED_LIST.length)
  })

  it('counts the whole folded list while it pages it', async () => {
    const { texts, count } = await list({ from: 2, to: 4 })
    expect(texts).toEqual(FOLDED_LIST.slice(2, 5))
    expect(count).toBe(FOLDED_LIST.length)
  })

  it('folds what a search finds, by text and by account', async () => {
    expect((await list({ search: 'wrong' })).texts).toEqual([])
    expect((await list({ search: 'storno' })).texts).toEqual([
      'Storno of Voided', 'Storno of Pending', 'Storno of First', 'Storno of nothing',
    ])
    const { texts, count } = await list({ search: '1930' })
    expect(texts).toEqual(FOLDED_LIST)
    expect(count).toBe(FOLDED_LIST.length)
  })

  it('answers the verifikat with their lines and nothing of what it joined', async () => {
    const { rows } = await list()
    const { data: plain } = await supabase
      .from('journal_entries')
      .select('*, lines:journal_entry_lines(*)')
      .eq('id', rows[0].id as string)
      .single()
    expect(Object.keys(rows[0]).sort()).toEqual(Object.keys(plain as object).sort())
    expect(rows.map((row) => row.lines.length)).toEqual(FOLDED_LIST.map(() => 2))
  })

  it("is not folded by another company's correction", async () => {
    // Service role, so no RLS: the company filter on the joins is what holds.
    const { data: voided } = await supabase
      .from('journal_entries').select('id').eq('company_id', companyId).eq('description', 'Voided').single()
    const other = await seedCompany()
    await book(other, 1, 'Foreign correction', { sourceType: 'correction', corrects: (voided as { id: string }).id })

    expect((await list()).texts).toEqual(FOLDED_LIST)
  })
})
