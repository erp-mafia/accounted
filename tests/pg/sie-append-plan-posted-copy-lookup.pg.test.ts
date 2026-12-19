import { beforeAll, describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { nestedPlans, type PlanNode } from './nested-plans'
import { getPool } from './setup'

/**
 * Migration 20261219093000: sie_append_plan asks, for each of the year's
 * reversed imported copies, whether the year holds a posted copy of the same
 * source voucher (its company_reversed step). Without an index on the number
 * that check read the company's whole year again for every reversed copy, and
 * a year whose first import was replaced (every copy reversed, then booked
 * again) ran the plan past the statement timeout.
 *
 * Production's generic plan expects a handful of rows for one company's year
 * and joins by nested loop. The planner settings here give the test ledger
 * that plan, and the year holds some thousand posted entries without a source
 * number so that reading it again costs what it does in production. What is
 * held is that the posted-copy check, which runs once for each reversed copy,
 * is a lookup by that copy's source number and never the year read again. The
 * verdicts are held by sie-append-reversed-copies.pg.test.ts.
 */

const NESTED_LOOP_PLAN = [
  'plan_cache_mode = force_generic_plan',
  'enable_hashjoin = off',
  'enable_mergejoin = off',
  'enable_seqscan = off',
]

/** The node of the CTE `name`, wherever it sits in the statement's tree. */
function cte(node: PlanNode, name: string): PlanNode | undefined {
  if (node['Subplan Name'] === `CTE ${name}`) return node
  for (const child of node.Plans ?? []) {
    const found = cte(child, name)
    if (found) return found
  }
  return undefined
}

/** Everything a scan is read and filtered by: its own conditions and its bitmap index scans'. */
function conditions(node: PlanNode): string {
  return [node['Index Cond'], node['Recheck Cond'], node.Filter, ...(node.Plans ?? []).map(conditions)].filter(Boolean).join(' AND ')
}

/** Each scan of `relation`, whether it is on the inner side of a nested loop, and what it is read by. */
function scans(node: PlanNode, relation: string, inner = false): Array<{ inner: boolean; conditions: string }> {
  const own = node['Relation Name'] === relation ? [{ inner, conditions: conditions(node) }] : []
  const loop = node['Node Type'] === 'Nested Loop'
  return [
    ...own,
    ...(node.Plans ?? []).flatMap((child) =>
      scans(child, relation, inner || (loop && child['Parent Relationship'] === 'Inner'))),
  ]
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

  it('reads no journal_entries range again for each reversed copy', async () => {
    const entries = [{
      sourceId: 'A1', sourceOrdinal: 1, series: 'A', date: '2026-03-04', description: 'Synthetic voucher',
      sourceSeries: 'A', sourceNumber: 1, sourceType: 'import', sieImportId: '00000000-0000-0000-0000-000000000000',
      lines: [
        { account_number: '1930', debit_amount: 100, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 100 },
      ],
    }]
    const plans = await nestedPlans(userId, `SELECT public.sie_append_plan($1, $2, 'Fortnox', $3::jsonb)`,
      [companyId, periodId, JSON.stringify(entries)], NESTED_LOOP_PLAN)
    const reversed = plans.map(({ plan }) => cte(plan, 'company_reversed')).find(Boolean)
    expect(reversed).toBeDefined()

    // The posted copy (p): the scan that is neither the reversed copies (o)
    // nor the company's storno of one (s). It runs once for each reversed
    // copy, so it must be a lookup by o's source number, not the year read again.
    const posted = scans(reversed!, 'journal_entries')
      .filter((scan) => !scan.conditions.includes('reversed') && !scan.conditions.includes('storno'))
    expect(posted).toHaveLength(1)
    expect(posted[0].inner).toBe(true)
    expect(posted[0].conditions).toContain('source_voucher_number = o.source_voucher_number')
  })
})
