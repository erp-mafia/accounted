import { beforeAll, describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import type { PlanNode } from './nested-plans'
import { getPool } from './setup'

/**
 * Migration 20261219093000: sie_append_plan asks, for each of the year's
 * reversed imported copies, whether the year holds a posted copy of the same
 * source voucher (its company_reversed step). Without an index on the number
 * that check read the company's whole year again for every reversed copy, and
 * a year whose first import was replaced (every copy reversed, then booked
 * again) ran the plan past the statement timeout.
 *
 * What is held is that the check's own predicate, for a company whose year is
 * large, is read by an index lookup on the source number: the index exists,
 * is valid, and is what the planner picks for that predicate when the year is
 * not read whole (no sequential or bitmap scan). Which join the function's
 * plan uses depends on the statistics of the whole database and is left to
 * the planner; the measured plans are in the migration's pull request. The
 * verdicts are held by sie-append-reversed-copies.pg.test.ts.
 */

const INDEX = 'idx_journal_entries_posted_source_number'

/** The names of every index a plan reads. */
function indexNames(node: PlanNode): string[] {
  const own = (node as PlanNode & { 'Index Name'?: string })['Index Name']
  return [...(own ? [own] : []), ...(node.Plans ?? []).flatMap(indexNames)]
}

describe('sie_append_plan: the posted copy of a reversed copy is looked up by its number', () => {
  let userId: string
  let companyId: string
  let periodId: string

  beforeAll(async () => {
    ;({ userId, companyId, fiscalPeriodId: periodId } = await seedCompany())
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO public.journal_entries (user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
           entry_date, description, source_type, status)
         SELECT $1, $2, $3, n, 'Z', date '2026-01-01' + (n % 365), 'Synthetic entry', 'manual', 'draft'
         FROM generate_series(1, 3000) n`,
        [userId, companyId, periodId],
      )
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
         SELECT j.id, l.account, l.debit, l.credit, l.sort
         FROM public.journal_entries j
         CROSS JOIN (VALUES ('1930', 100, 0, 0), ('3001', 0, 100, 1)) l(account, debit, credit, sort)
         WHERE j.company_id = $1 AND j.voucher_series = 'Z'`,
        [companyId],
      )
      await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE company_id = $1 AND voucher_series = 'Z'`, [companyId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    await getPool().query('ANALYZE public.journal_entries')
  })

  it('has the index, valid, on the posted entries with a source number', async () => {
    const { rows } = await getPool().query<{ valid: boolean; def: string }>(
      `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i WHERE i.indexrelid = to_regclass($1)`,
      [`public.${INDEX}`],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].valid).toBe(true)
    expect(rows[0].def).toContain('(company_id, fiscal_period_id, source_voucher_number)')
    expect(rows[0].def).toContain("WHERE ((status = 'posted'::text) AND (source_voucher_number IS NOT NULL))")
  })

  it('looks up the posted copy of a source voucher by its number, not by reading the year', async () => {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL enable_seqscan = off')
      await client.query('SET LOCAL enable_bitmapscan = off')
      // The posted-copy check of company_reversed, for one reversed copy (o)
      // with source voucher A1.
      const { rows } = await client.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
        `EXPLAIN (FORMAT JSON)
         SELECT 1 FROM public.journal_entries p
         WHERE p.company_id = $1 AND p.fiscal_period_id = $2 AND p.status = 'posted'
           AND p.source_voucher_number = $3 AND p.source_voucher_series IS NOT DISTINCT FROM $4`,
        [companyId, periodId, 1, 'A'],
      )
      expect(indexNames(rows[0]['QUERY PLAN'][0].Plan)).toEqual([INDEX])
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })
})
