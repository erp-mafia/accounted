/**
 * pg-real test for sie_append_plan_year_plus_request: what a request costs
 * grows with the year plus the request, not with one times the other, however
 * the planner joins the two.
 *
 * A year of 3 000 imported vouchers, every seventh reversed by the company
 * itself, is asked about 100: some it holds, some that look like one it holds,
 * some it knows nothing of. Every join is a nested loop, which the planner can
 * pick by itself for a company with many entries, since it expects one or a few
 * rows for any company's year. Counted is every row a step of the plan returns,
 * or looks at and drops. The body before is measured too: the way of measuring
 * sees the fault. Both bounds hold in whatever order the planner joins, and
 * leave room for the rows that earlier test files left in the tables.
 *
 * The rest of the journal is 300 companies without an import, whatever earlier
 * test files left there, and the statistics know them and not this year. An
 * index without a voucher's number then looks as cheap as one that has it
 * (held, in the function).
 *
 * That the verdicts are the same is held on generated years by
 * sie-append-plan-reads-year-once.pg.test.ts. The rows are written with
 * triggers off, in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import type { PlanNode } from './nested-plans'
import { getPool } from './setup'

const BEFORE = join(process.cwd(), 'supabase/migrations/20261220181500_sie_append_plan_reads_the_year_once.sql')
const BOOKED = 3000

type Measured = PlanNode & {
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
}

/** The rows the plan's steps return, or look at and drop. */
function rowsHandled(node: Measured): number {
  const own = (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * node['Actual Loops']
  return (node.Plans ?? []).reduce((sum, child) => sum + rowsHandled(child as Measured), own)
}

it('sie_append_plan costs the year plus the request, also when every join is a nested loop', async () => {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    const sql = readFileSync(BEFORE, 'utf8')
    await client.query(sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION'), sql.lastIndexOf('$$;') + 3)
      .replace('FUNCTION public.sie_append_plan(', 'FUNCTION public.sie_append_plan_before('))

    await client.query('DELETE FROM public.journal_entries WHERE company_id <> $1', [companyId])
    await client.query(
      `INSERT INTO public.journal_entries(user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
         description, source_type, status)
       SELECT $1, c.company, c.period, n, 'A', '2026-03-01', 'Synthetic voucher', 'manual', 'posted'
       FROM (SELECT gen_random_uuid() AS company, gen_random_uuid() AS period FROM generate_series(1, 300)) c
       CROSS JOIN generate_series(1, 3) n`,
      [userId],
    )
    await client.query('ANALYZE public.journal_entries')

    const batch = randomUUID()
    await client.query(
      `INSERT INTO public.sie_imports(id, user_id, company_id, fiscal_period_id, filename, file_hash, sie_type, status, migration_documentation)
       VALUES($1, $2, $3, $4, 'import.se', 'synthetic', 4, 'completed', '{"sourceSystem": "Fortnox"}')`,
      [batch, userId, companyId, fiscalPeriodId],
    )
    await client.query(
      `CREATE TEMP TABLE voucher ON COMMIT DROP AS
       SELECT n, gen_random_uuid() AS id, CASE WHEN n % 7 = 0 THEN gen_random_uuid() END AS storno, jsonb_build_object(
         'sourceOrdinal', n, 'series', 'A', 'date', date '2026-01-01' + n % 100, 'sourceSeries', 'A', 'sourceNumber', n,
         'lines', jsonb_build_array(
           jsonb_build_object('account_number', '1930', 'debit_amount', 100 + n, 'credit_amount', 0),
           jsonb_build_object('account_number', '3001', 'debit_amount', 0, 'credit_amount', 100 + n))) AS entry
       FROM generate_series(1, ${BOOKED + 25}) n`,
    )
    await client.query(
      `INSERT INTO public.journal_entries(id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
         description, source_type, status, reversed_by_id, import_batch_id, source_ordinal, source_content_hash, source_voucher_series, source_voucher_number)
       SELECT id, $1, $2, $3, n, 'A', (entry->>'date')::date, 'Synthetic voucher', 'import',
         CASE WHEN storno IS NULL THEN 'posted' ELSE 'reversed' END, storno, $4, n,
         encode(extensions.digest((entry - 'sourceOrdinal')::text, 'sha256'), 'hex'), 'A', n
       FROM voucher WHERE n <= $5`,
      [userId, companyId, fiscalPeriodId, batch, BOOKED],
    )
    await client.query(
      `INSERT INTO public.journal_entries(id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
         description, source_type, status)
       SELECT storno, $1, $2, $3, n, 'S', '2026-12-31', 'Synthetic storno', 'storno', 'posted'
       FROM voucher WHERE n <= $4 AND storno IS NOT NULL`,
      [userId, companyId, fiscalPeriodId, BOOKED],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines(journal_entry_id, account_number, debit_amount, credit_amount)
       SELECT v.id, l.account_number, l.debit_amount, l.credit_amount
       FROM voucher v
       CROSS JOIN LATERAL jsonb_to_recordset(v.entry->'lines') l(account_number text, debit_amount numeric, credit_amount numeric)
       WHERE v.n <= $1`,
      [BOOKED],
    )
    // 50 the year holds, 25 with the date and lines of one it holds under a number it does not, 25 new.
    const { rows: [{ asked }] } = await client.query<{ asked: unknown[] }>(
      `SELECT jsonb_agg(entry) AS asked FROM (
         SELECT entry FROM voucher WHERE n % 60 = 0 AND n <= $1
         UNION ALL SELECT entry || jsonb_build_object('sourceNumber', 90000 + n) FROM voucher WHERE n % 120 = 1 AND n <= $1
         UNION ALL SELECT entry FROM voucher WHERE n > $1) q`,
      [BOOKED],
    )
    expect(asked).toHaveLength(100)

    // Without sequential scans: they would count what other test files left in the table.
    for (const setting of ['enable_seqscan = off', 'enable_hashjoin = off', 'enable_mergejoin = off', 'enable_material = off',
      'enable_memoize = off', 'plan_cache_mode = force_generic_plan', 'auto_explain.log_min_duration = 0',
      'auto_explain.log_nested_statements = on', 'auto_explain.log_analyze = on', 'auto_explain.log_format = json',
      'auto_explain.log_level = notice']) {
      await client.query(`SET LOCAL ${setting}`)
    }
    const measure = async (fn: 'sie_append_plan' | 'sie_append_plan_before') => {
      const plans: Measured[] = []
      const onNotice = ({ message = '' }: { message?: string }) => {
        if (message.includes('{')) plans.push((JSON.parse(message.slice(message.indexOf('{'))) as { Plan: Measured }).Plan)
      }
      client.on('notice', onNotice)
      const { rows: [{ plan }] } = await client.query<{ plan: Array<{ verdict: string }> }>(
        `SELECT public.${fn}($1, $2, 'Fortnox', $3) AS plan`, [companyId, fiscalPeriodId, JSON.stringify(asked)])
      client.off('notice', onNotice)
      const verdicts = (verdict: string) => plan.filter((v) => v.verdict === verdict).length
      expect([verdicts('present'), verdicts('possible_duplicate'), verdicts('new')]).toEqual([50, 25, 25])
      return Math.max(...plans.map(rowsHandled))
    }

    expect(await measure('sie_append_plan_before')).toBeGreaterThan(BOOKED * asked.length)
    expect(await measure('sie_append_plan')).toBeLessThan((BOOKED * asked.length) / 2)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    // ANALYZE writes the row count outside the transaction: count what is left.
    await client.query('ANALYZE public.journal_entries').catch(() => {})
    client.release()
  }
})
