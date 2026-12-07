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
// is checked here is what the planner believes:
//
//   1. the estimate: with the statistics the filter keeps a real share of a
//      company's locator rows, and without them (dropped, rolled back) the
//      0.5 % default, so this file sees the regression it guards against
//   2. the plan the function gets for a company on the sums path: the left-out
//      verifikat are joined to the locator by hash
//
// Tables here are tiny, so nothing is said about speed: the plans and timings
// from a production-shaped copy are in the pull request.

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

/** How many of the company's locator rows the planner expects the balance-sheet filter to keep, as a share. */
async function balanceSheetShare(client: PoolClient, companyId: string): Promise<number> {
  const all = await planRows(client, `SELECT 1 FROM public.ledger_account_entries a WHERE a.company_id = '${companyId}'::uuid`)
  const kept = await planRows(
    client,
    `SELECT 1 FROM public.ledger_account_entries a
     WHERE a.company_id = '${companyId}'::uuid AND substr(a.account_number, 1, 1) BETWEEN '1' AND '2'`,
  )
  return kept / all
}

/** The join nodes with a scan of `relation` directly below them (through a Hash or a Materialize). */
function joinsOver(node: PlanNode, relation: string): string[] {
  const isJoin = node['Node Type'] === 'Nested Loop' || node['Node Type'].endsWith('Join')
  const scans = (child: PlanNode): boolean =>
    child['Relation Name'] === relation
    || ((child['Node Type'] === 'Hash' || child['Node Type'] === 'Materialize') && (child.Plans ?? []).some(scans))
  const own = isJoin && (node.Plans ?? []).some(scans) ? [node['Node Type']] : []
  return [...own, ...(node.Plans ?? []).flatMap((child) => joinsOver(child, relation))]
}

describe('ledger_account_entries: statistics on the account class', () => {
  it('costs the balance-sheet filter at its share of the locator, and at 0.5 % without the statistics', async () => {
    const w = await world()
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query('ANALYZE public.ledger_account_entries')
      // Two thirds of this company's rows, and of most test ledgers' rows, are on classes 1 and 2.
      expect(await balanceSheetShare(client, w.companyId)).toBeGreaterThan(0.3)

      await client.query('DROP STATISTICS public.ledger_account_entries_account_class')
      await client.query('ANALYZE public.ledger_account_entries')
      expect(await balanceSheetShare(client, w.companyId)).toBeLessThan(0.05)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('joins the left-out verifikat to the locator by hash on the sums path', async () => {
    const w = await world()
    const client = await getClient()
    const notices: string[] = []
    const onNotice = (notice: { message?: string }) => {
      if (notice.message) notices.push(notice.message)
    }
    client.on('notice', onNotice)
    try {
      await client.query('BEGIN')
      await client.query('ANALYZE public.ledger_account_entries')
      await client.query('ANALYZE public.journal_entries')
      // This ledger has 60 left-out verifikat before 2026; the sums path needs ledger_entry_sums_min_left_out().
      await client.query(`SELECT set_config('gnubok.entry_sums_min_left_out', '1', true)`)
      for (const setting of ['log_min_duration = 0', 'log_nested_statements = on', 'log_format = json', 'log_level = notice']) {
        await client.query(`SET LOCAL auto_explain.${setting}`)
      }
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: w.userId, role: 'authenticated' })])
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [w.userId])
      await client.query('SET LOCAL ROLE authenticated')
      const { rows } = await client.query(`SELECT * FROM public.compute_prior_opening_balances($1, '2026-01-01')`, [w.companyId])
      expect(rows.length).toBeGreaterThan(0)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.off('notice', onNotice)
      client.release()
    }
    const plans = notices
      .filter((message) => message.includes('"Plan"'))
      .map((message) => (JSON.parse(message.slice(message.indexOf('{'))) as { 'Query Text': string; Plan: PlanNode }))
    const body = plans.find((p) => p['Query Text'].includes('left_out_lines AS MATERIALIZED'))
    expect(body).toBeDefined()
    expect(joinsOver(body!.Plan, 'ledger_account_entries')).toEqual(['Hash Join'])
  })
})
