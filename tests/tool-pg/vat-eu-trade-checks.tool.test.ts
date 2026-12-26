/**
 * What the nightly helårsmoms pass writes (recordEuTradeChecks) and what the
 * deadline generator and the pass read back (readRecordedEuTradeYears,
 * readEuTradeChecks), through a real supabase-js client and a real PostgREST:
 * the upsert and the guarded updates are PostgREST requests, so a mocked client
 * cannot show that a no never overwrites a yes, or that a withdrawal finds the
 * row by the checked_at it read. The table's own rules are in
 * tests/pg/vat-eu-trade-fiscal-years.pg.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import {
  readEuTradeChecks,
  readLatestUndoneImports,
  readRecordedEuTradeYears,
  recordEuTradeChecks,
  withdrawEuTradeYear,
} from '@/lib/tax/fiscal-year-eu-trade'
import { alignYearlyVatDeadlinesWithBooks } from '@/lib/tax/deadline-generator'
import { createToolPgClient } from './client'

const answers = async (companyId: string) =>
  (
    await getPool().query(
      'SELECT fiscal_year_end, has_eu_trade, checked_at FROM public.vat_eu_trade_fiscal_years WHERE company_id = $1 ORDER BY fiscal_year_end',
      [companyId],
    )
  ).rows as Array<{ fiscal_year_end: string; has_eu_trade: boolean; checked_at: Date }>

describe('helårsmoms EU-trade reads over PostgREST', () => {
  it('writes each read, turns a no into a yes and never a yes into a no', async () => {
    const { companyId } = await seedCompany()
    const supabase = createToolPgClient()

    await recordEuTradeChecks(supabase, companyId, [
      { key: '2025-12', hasEuTrade: false },
      { key: '2026-12', hasEuTrade: false },
    ], new Date('2026-11-15T00:01:00Z'))
    await recordEuTradeChecks(supabase, companyId, [{ key: '2026-12', hasEuTrade: true }], new Date('2026-11-16T00:01:00Z'))
    await recordEuTradeChecks(supabase, companyId, [
      { key: '2025-12', hasEuTrade: false },
      { key: '2026-12', hasEuTrade: false },
    ], new Date('2026-11-17T00:01:00Z'))

    const rows = await answers(companyId)
    expect(rows.map((row) => [row.fiscal_year_end, row.has_eu_trade, row.checked_at.toISOString()])).toEqual([
      // A no read again gets the new read time.
      ['2025-12', false, '2026-11-17T00:01:00.000Z'],
      // A yes keeps its answer and the time it was found.
      ['2026-12', true, '2026-11-16T00:01:00.000Z'],
    ])

    expect((await readRecordedEuTradeYears(supabase, companyId)).byCompany.get(companyId)).toEqual(['2026-12'])
    const checks = await readEuTradeChecks(supabase)
    expect(checks.recorded.get(companyId)).toEqual(['2026-12'])
    expect(checks.checkedAt.get(companyId)?.get('2025-12')).toMatch(/^2026-11-17T00:01:00/)
  })

  it('withdraws the yes a read set out to check, and not one recorded since', async () => {
    const { companyId } = await seedCompany()
    const supabase = createToolPgClient()
    const seenOf = async () => (await readEuTradeChecks(supabase, companyId)).checkedAt.get(companyId)!.get('2026-12')!

    // Stored to the microsecond, as the column can hold.
    await getPool().query(
      "INSERT INTO public.vat_eu_trade_fiscal_years (company_id, fiscal_year_end, has_eu_trade, checked_at) VALUES ($1, '2026-12', true, '2026-11-16T00:01:00.123456Z')",
      [companyId],
    )
    const seen = await seenOf()
    // A new import's pass records it again before the withdrawal arrives.
    await recordEuTradeChecks(supabase, companyId, [{ key: '2026-12', hasEuTrade: true }], new Date('2026-11-17T10:00:00Z'))
    await withdrawEuTradeYear(supabase, companyId, '2026-12', seen, new Date('2026-11-17T09:59:00Z'))
    expect((await answers(companyId)).map((row) => row.has_eu_trade)).toEqual([true])

    await getPool().query(
      "UPDATE public.vat_eu_trade_fiscal_years SET checked_at = '2026-11-17T10:00:00.654321Z' WHERE company_id = $1",
      [companyId],
    )
    await withdrawEuTradeYear(supabase, companyId, '2026-12', await seenOf(), new Date('2026-11-18T00:01:00Z'))
    expect((await answers(companyId)).map((row) => [row.has_eu_trade, row.checked_at.toISOString()])).toEqual([
      [false, '2026-11-18T00:01:00.000Z'],
    ])
  })

  describe('a year recorded with EU trade before an import was undone', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    /** A yearly filer recorded with EU trade on 1 November, whose import was undone on the 14th. */
    async function undoneCompany() {
      const company = await seedCompany()
      const { companyId, userId, fiscalPeriodId } = company
      await getPool().query(
        `INSERT INTO public.company_settings (user_id, company_id, entity_type, vat_registered, moms_period)
         VALUES ($1, $2, 'aktiebolag', true, 'yearly')
         ON CONFLICT (company_id) DO UPDATE SET entity_type = 'aktiebolag', vat_registered = true, moms_period = 'yearly'`,
        [userId, companyId],
      )
      await getPool().query(
        `INSERT INTO public.vat_eu_trade_fiscal_years (company_id, fiscal_year_end, has_eu_trade, checked_at)
         VALUES ($1, '2026-12', true, '2026-11-01T02:00:00.123456Z')`,
        [companyId],
      )
      // stamp_sie_undone_at stamps the time on the job's own update
      // (tests/pg/sie-import-undone-at.pg.test.ts); a seeded row states it.
      await getPool().query(
        `INSERT INTO public.sie_imports
           (user_id, company_id, filename, file_hash, sie_type, status, job_state, job_kind, job_phase, fiscal_period_id, undone_at)
         VALUES ($1, $2, 'undone.se', md5(random()::text), 4, 'replaced', 'undone', 'import', 'finalize', $3, '2026-11-14T10:00:00.654321Z')`,
        [userId, companyId, fiscalPeriodId],
      )
      return company
    }
    const helarsmoms = async (companyId: string) =>
      (
        await getPool().query(
          `SELECT due_date::text AS due FROM public.deadlines
           WHERE company_id = $1 AND tax_deadline_type = 'moms_yearly' AND tax_period = '2026'`,
          [companyId],
        )
      ).rows.map((row: { due: string }) => row.due)

    it('goes back to the later date when the books hold no EU trade, and keeps the earlier one when they do', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-14T10:05:00Z') })
      const supabase = createToolPgClient()
      const without = await undoneCompany()
      await insertPostedJournalEntry({ ...without, entryDate: '2026-04-12' })
      const withTrade = await undoneCompany()
      // A service bought from another EU country, reverse charge.
      await insertPostedJournalEntry({
        ...withTrade,
        entryDate: '2026-04-12',
        lines: [
          { accountNumber: '4535', debitAmount: 1000, creditAmount: 0 },
          { accountNumber: '2645', debitAmount: 250, creditAmount: 0 },
          { accountNumber: '2614', debitAmount: 0, creditAmount: 250 },
          { accountNumber: '1930', debitAmount: 0, creditAmount: 1000 },
        ],
      })
      expect((await readLatestUndoneImports(supabase, without.companyId)).get(without.companyId)).toMatch(
        /^2026-11-14T10:00:00\.654321/,
      )

      for (const { companyId } of [without, withTrade]) {
        expect(await alignYearlyVatDeadlinesWithBooks(supabase, { companyId })).toEqual({
          companiesChecked: 1, companiesMoved: 1, companiesNotReached: 0,
        })
      }

      const answer = async (companyId: string) => (await answers(companyId)).map((row) => [row.has_eu_trade, row.checked_at.toISOString()])
      expect(await answer(without.companyId)).toEqual([[false, '2026-11-14T10:05:00.000Z']])
      expect(await helarsmoms(without.companyId)).toEqual(['2027-08-17'])
      expect(await answer(withTrade.companyId)).toEqual([[true, '2026-11-14T10:05:00.000Z']])
      expect(await helarsmoms(withTrade.companyId)).toEqual(['2027-02-26'])

      // Answered after the undo: the year is settled again.
      expect(await alignYearlyVatDeadlinesWithBooks(supabase, { companyId: withTrade.companyId })).toMatchObject({ companiesChecked: 0 })
    })
  })
})
