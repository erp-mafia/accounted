import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from '@/tests/pg/setup'
import { insertDraftJournalEntry, insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'

// Migration 20261207101500_ledger_account_entries_account_class_statistics.sql:
// statistics on substr(account_number, 1, 1) of ledger_account_entries, so the
// planner costs compute_prior_opening_balances' balance-sheet filter on the
// locator at the share it keeps instead of its 0.5 % default for a range on an
// expression. Costed at 0.5 %, a company with thousands of left-out verifikat
// got a nested loop that compared each of them with each of its locator rows,
// past the statement timeout on production. The function is unchanged; what
// is checked here is what the planner believes: with the statistics the
// filter keeps a real share of the locator's rows, and without them (dropped,
// rolled back) the 0.5 % default, so this file sees the regression it guards
// against. The share is read over the whole table, so the other ledgers a
// shard's database holds cannot move it the way they move one company's
// estimate.
//
// No plan is pinned here: in a small shared test database a small company's
// left-out join is rightly a nested loop, and which plan the planner takes
// depends on the other test files of the shard. The plans and timings from a
// production-shaped copy are in the pull request of 20261207101500.

const ACCOUNTS = ['1930', '2440', '5010']

async function ensureAccounts(companyId: string, userId: string): Promise<void> {
  for (const account of ACCOUNTS) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, $3, 'Konto ' || $3, left($3, 1)::int,
               CASE WHEN $3 < '2000' THEN 'asset' WHEN $3 < '3000' THEN 'liability' ELSE 'expense' END,
               CASE WHEN $3 < '2000' OR $3 >= '4000' THEN 'debit' ELSE 'credit' END)
       ON CONFLICT DO NOTHING`,
      [userId, companyId, account],
    )
  }
}

interface World {
  userId: string
  companyId: string
  periods: Record<string, string>
}

interface Line {
  account: string
  debit?: number
  credit?: number
}

let voucher = 0

/** A draft with lines, then posted the way the fixtures post (draft -> posted UPDATE). */
async function post(w: World, date: string, lines: Line[], params: { sourceType?: string; reversesId?: string } = {}): Promise<string> {
  voucher += 1
  const id = await insertDraftJournalEntry({
    userId: w.userId,
    companyId: w.companyId,
    fiscalPeriodId: w.periods[date.slice(0, 4)],
    entryDate: date,
    sourceType: params.sourceType ?? 'manual',
    status: 'draft',
    voucherNumber: voucher,
  })
  if (params.reversesId) {
    await getPool().query(`UPDATE public.journal_entries SET reverses_id = $2 WHERE id = $1`, [id, params.reversesId])
  }
  for (const [i, line] of lines.entries()) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, line.account, line.debit ?? 0, line.credit ?? 0, i],
    )
  }
  await getPool().query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
  return id
}

/**
 * One company: 60 verifikat in 2025 and 20 in 2026, each with two
 * balance-sheet lines and one income-statement line (two thirds of the
 * locator rows on classes 1 and 2), and 30 of the 2025 ones reversed by a
 * storno: 60 left-out verifikat before 2026.
 */
async function world(): Promise<World> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const periods: Record<string, string> = {
    '2025': await insertFiscalPeriod({ userId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' }),
    '2026': fiscalPeriodId,
  }
  await ensureAccounts(companyId, userId)
  const w: World = { userId, companyId, periods }
  const lines = (amount: number): Line[] => [
    { account: '5010', debit: amount },
    { account: '1930', credit: amount - 10 },
    { account: '2440', credit: 10 },
  ]
  for (let i = 0; i < 60; i += 1) {
    const day = `2025-${String(1 + (i % 12)).padStart(2, '0')}-10`
    const original = await post(w, day, lines(100 + i))
    if (i < 30) {
      const mirrored = lines(100 + i).map((l) => ({ account: l.account, debit: l.credit, credit: l.debit }))
      const reversal = await post(w, day, mirrored, { sourceType: 'storno', reversesId: original })
      await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [original, reversal])
    }
  }
  for (let i = 0; i < 20; i += 1) await post(w, '2026-03-10', lines(200 + i))
  return w
}

interface PlanNode {
  'Node Type': string
  'Relation Name'?: string
  'Plan Rows'?: number
  Plans?: PlanNode[]
}

async function planRows(client: PoolClient, sql: string): Promise<number> {
  const { rows } = await client.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (FORMAT JSON) ${sql}`)
  return rows[0]['QUERY PLAN'][0].Plan['Plan Rows'] ?? 0
}

/** How many of the locator's rows the planner expects the balance-sheet filter to keep, as a share. */
async function balanceSheetShare(client: PoolClient): Promise<number> {
  const all = await planRows(client, `SELECT 1 FROM public.ledger_account_entries a`)
  const kept = await planRows(
    client,
    `SELECT 1 FROM public.ledger_account_entries a WHERE substr(a.account_number, 1, 1) BETWEEN '1' AND '2'`,
  )
  return kept / all
}

describe('ledger_account_entries: statistics on the account class', () => {
  it('costs the balance-sheet filter at its share of the locator, and at 0.5 % without the statistics', async () => {
    // At least this ledger's 330 locator rows, two thirds of them on classes 1 and 2.
    await world()
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query('ANALYZE public.ledger_account_entries')
      // Most test ledgers book on 19xx and 2xxx as much as on the rest: well over a tenth.
      expect(await balanceSheetShare(client)).toBeGreaterThan(0.1)

      await client.query('DROP STATISTICS public.ledger_account_entries_account_class')
      await client.query('ANALYZE public.ledger_account_entries')
      expect(await balanceSheetShare(client)).toBeLessThan(0.05)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })
})
