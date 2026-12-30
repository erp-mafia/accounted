import { beforeAll, describe, expect, it } from 'vitest'
import { insertDraftJournalEntry, insertFiscalPeriod, seedCompany } from './fixtures'
import { nestedPlans, type PlanNode } from './nested-plans'
import { getClient, getPool } from './setup'

/**
 * Migration 20261211055200: compute_prior_opening_balances reads the sums of
 * the left-out verifikat (a reversed verifikat and its storno) from the
 * locator, ledger_account_entries. Nothing tells the planner how many are left
 * out, and for a company with thousands it expected a handful: it joined them
 * to the table by looking each one up in the primary key, and as that key
 * starts with the company and ends with the verifikat, every lookup read the
 * company's whole range. Reports of such a company ran past the statement
 * timeout (the same join, the same way, as before 20261207101500).
 *
 * What is held here is that no estimate can bring that plan back: the range is
 * read on its own, once, and never as a side of a join. So are the company's
 * summaries, ledger_account_days (20261230070916). Which join a small test
 * ledger gets is the planner's business. The amounts are held by
 * derived-ib-storno-pairs.pg.test.ts and prior-opening-balances-summaries.pg.test.ts.
 */

const ACCOUNTS: Array<[account: string, type: string, normalBalance: string]> = [
  ['1930', 'asset', 'debit'],
  ['2440', 'liability', 'credit'],
  ['5010', 'expense', 'debit'],
]

type Line = [account: string, debit: number, credit: number]

describe('compute_prior_opening_balances and the locator', () => {
  let userId: string
  let companyId: string
  let period2025: string
  let voucherNumber = 0

  async function post(lines: Line[], storno?: { of: string }): Promise<string> {
    voucherNumber += 1
    const id = await insertDraftJournalEntry({
      userId,
      companyId,
      fiscalPeriodId: period2025,
      entryDate: '2025-03-10',
      sourceType: storno ? 'storno' : 'manual',
      status: 'draft',
      voucherNumber,
    })
    if (storno) await getPool().query('UPDATE public.journal_entries SET reverses_id = $2 WHERE id = $1', [id, storno.of])
    for (const [index, [account, debit, credit]] of lines.entries()) {
      await getPool().query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, account, debit, credit, index],
      )
    }
    await getPool().query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
    return id
  }

  beforeAll(async () => {
    ;({ userId, companyId } = await seedCompany())
    period2025 = await insertFiscalPeriod({ userId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
    for (const [account, type, normalBalance] of ACCOUNTS) {
      await getPool().query(
        `INSERT INTO public.chart_of_accounts
           (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
         VALUES ($1, $2, $3, 'Konto ' || $3, left($3, 1)::int, $4, $5)
         ON CONFLICT DO NOTHING`,
        [userId, companyId, account, type, normalBalance],
      )
    }
    // Two verifikat that count, and three that a storno cancels before 2026.
    for (const amount of [100, 200]) await post([['1930', amount, 0], ['2440', 0, amount]])
    for (const amount of [30, 40, 50]) {
      const original = await post([['5010', amount, 0], ['1930', 0, amount]])
      const reversal = await post([['5010', 0, amount], ['1930', amount, 0]], { of: original })
      await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [original, reversal])
    }
  })

  /**
   * Every scan of a table in a plan: whether a join sits above it inside its
   * own CTE, so that the join may run it again for every row of its other
   * side. A MATERIALIZED CTE runs at most once, however often its rows are read.
   */
  function scansOf(relation: string, node: PlanNode, underJoin = false): Array<{ underJoin: boolean }> {
    const own = node['Relation Name'] === relation ? [{ underJoin }] : []
    const isJoin = node['Node Type'] === 'Nested Loop' || node['Node Type'].endsWith('Join')
    return [
      ...own,
      ...(node.Plans ?? []).flatMap((child) =>
        scansOf(relation, child, child['Subplan Name']?.startsWith('CTE ') ? false : underJoin || isJoin),
      ),
    ]
  }

  /** How many scans of the locator one read of 2026's derived opening balance starts, with the six left-out verifikat at or below the threshold. */
  async function locatorReads(threshold: number): Promise<number> {
    const client = await getClient()
    const started = async () => {
      const { rows } = await client.query<{ n: string }>(
        `SELECT coalesce(seq_scan, 0) + coalesce(idx_scan, 0) AS n
         FROM pg_stat_xact_user_tables WHERE relid = 'public.ledger_account_entries'::regclass`,
      )
      return Number(rows[0].n)
    }
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('gnubok.entry_sums_min_left_out', $1, true)`, [String(threshold)])
      const before = await started()
      const { rows } = await client.query(`SELECT * FROM public.compute_prior_opening_balances($1, '2026-01-01')`, [companyId])
      expect(rows.length).toBeGreaterThan(0)
      return (await started()) - before
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  }

  it('never reads the locator or the summaries as a side of a join, whatever join the planner picks', async () => {
    const plans = await nestedPlans(userId, `SELECT * FROM public.compute_prior_opening_balances($1, '2026-01-01')`, [companyId])
    for (const relation of ['ledger_account_entries', 'ledger_account_days']) {
      expect(plans.flatMap(({ plan }) => scansOf(relation, plan)), relation).toEqual([{ underJoin: false }])
    }
  })

  it('reads it once for a company at the threshold, and not at all below it', async () => {
    expect(await locatorReads(6)).toBe(1)
    expect(await locatorReads(7)).toBe(0)
  })
})
