import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import { getPool } from '@/tests/pg/setup'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod } from '@/tests/pg/fixtures'

/**
 * Migration 20261210140000: a derived opening balance (a fiscal year without
 * a linked IB verifikat) counts what the trial balances of the years before it
 * count, every posted and reversed verifikat, and leaves out only a reversed
 * verifikat together with the storno it names, both dated before the start:
 * the pair nets to zero, so it leaves the account without history.
 *
 * It left out every storno and every reversed verifikat before the start
 * instead. A storno moved out of a locked or closed year (correctEntry with
 * inFirstOpenPeriodWhenLocked) leaves its original posted, so the year after
 * the storno's year opened with the cancelled original still in it; a storno
 * of a storno books the original again, and the derived opening balance left
 * all three out.
 *
 * Judge: the previous year's utgående balans as its trial balance reads it
 * (the derived opening balance plus get_trial_balance_aggregates), with the
 * year's result carried on 2099 as the derived opening balance carries an
 * unclosed year's result (20261024140000). The line path must equal the
 * summary path.
 */

type Line = [account: string, debit: number, credit: number]
type Nets = Record<string, number>

interface Books {
  userId: string
  companyId: string
  periods: Record<string, string>
}

async function books(): Promise<Books> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId, entityType: 'aktiebolag' })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const periods: Record<string, string> = {}
  for (const year of ['2024', '2025', '2026']) {
    periods[year] = await insertFiscalPeriod({
      userId, companyId, name: year, periodStart: `${year}-01-01`, periodEnd: `${year}-12-31`,
    })
  }
  return { userId, companyId, periods }
}

/** A draft with its lines, posted through commit_journal_entry as the engine posts it. */
async function post(
  b: Books,
  date: string,
  lines: Line[],
  options: { sourceType?: string; reversesId?: string; correctionOfId?: string } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
        entry_date, description, source_type, status, reverses_id, correction_of_id)
     VALUES ($1, $2, $3, $4, 0, 'A', $5, 'Test entry', $6, 'draft', $7, $8)`,
    [id, b.userId, b.companyId, b.periods[date.slice(0, 4)], date, options.sourceType ?? 'manual',
      options.reversesId ?? null, options.correctionOfId ?? null],
  )
  for (const [index, [account, debit, credit]] of lines.entries()) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, account, debit, credit, index],
    )
  }
  await getPool().query(`SELECT public.commit_journal_entry($1::uuid, $2::uuid)`, [b.companyId, id])
  return id
}

const mirror = (lines: Line[]): Line[] => lines.map(([account, debit, credit]) => [account, credit, debit])

/** A storno in the original's year: the original is marked reversed by it, as reverseEntry does. */
async function storno(b: Books, originalId: string, lines: Line[], date: string): Promise<string> {
  const id = await post(b, date, mirror(lines), { sourceType: 'storno', reversesId: originalId })
  await getPool().query(
    `UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`,
    [originalId, id],
  )
  return id
}

/** Net (debit - credit) per account, rows that net to zero left out. */
function nets(rows: Array<{ account_number: string; debit: unknown; credit: unknown }>): Nets {
  const out: Nets = {}
  for (const row of rows) {
    out[row.account_number] = (out[row.account_number] ?? 0) + Number(row.debit) - Number(row.credit)
  }
  for (const [account, net] of Object.entries(out)) {
    const rounded = roundOre(net)
    if (rounded === 0) delete out[account]
    else out[account] = rounded
  }
  return out
}

/**
 * The derived opening balance on every path, row for row (an account with a
 * zero row included): the summaries less the left-out lines, the summaries
 * less the locator's sums of the left-out entries (the threshold lowered to
 * none), and the lines with the summaries hidden.
 */
async function openingBalance(companyId: string, periodStart: string): Promise<Nets> {
  const read = async (path: 'summaries' | 'locator sums' | 'lines') => {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      if (path === 'lines') {
        await client.query('DELETE FROM public.ledger_account_days_companies WHERE company_id = $1', [companyId])
      }
      if (path === 'locator sums') {
        const { rows } = await client.query<{ ready: boolean }>('SELECT public.ledger_entry_sums_ready($1) AS ready', [companyId])
        expect(rows[0].ready).toBe(true)
        await client.query(`SELECT set_config('gnubok.entry_sums_min_left_out', '0', true)`)
      }
      const { rows } = await client.query<{ account_number: string; debit: string; credit: string }>(
        `SELECT account_number, trim_scale(debit)::text AS debit, trim_scale(credit)::text AS credit
         FROM public.compute_prior_opening_balances($1, $2)
         ORDER BY account_number`,
        [companyId, periodStart],
      )
      return rows
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  }
  const summary = await read('summaries')
  expect(await read('locator sums'), 'locator sums').toEqual(summary)
  expect(await read('lines'), 'line path').toEqual(summary)
  return nets(summary)
}

/**
 * The year's utgående balans as its trial balance reads it, the result carried
 * on 2099: the opening balance the next year must open with.
 */
async function carriedForward(b: Books, year: string): Promise<Nets> {
  const opening = await openingBalance(b.companyId, `${year}-01-01`)
  const { rows } = await getPool().query<{ activity: Array<{ bucket: string; account_number: string; debit: number; credit: number }> }>(
    `SELECT public.get_trial_balance_aggregates($1, $2, 'include') AS activity`,
    [b.companyId, b.periods[year]],
  )
  const closing = nets([
    ...Object.entries(opening).map(([account_number, net]) => ({ account_number, debit: net, credit: 0 })),
    ...rows[0].activity.filter((row) => row.bucket === 'period'),
  ])
  const carried: Nets = {}
  let result = 0
  for (const [account, net] of Object.entries(closing)) {
    if (account < '3000') carried[account] = net
    else result += net
  }
  carried['2099'] = (carried['2099'] ?? 0) + result
  return nets(Object.entries(carried).map(([account_number, net]) => ({ account_number, debit: net, credit: 0 })))
}

const sale: Line[] = [['1930', 5000, 0], ['3001', 0, 5000]]

describe('derived opening balance and storno pairs', () => {
  it('a storno moved out of a locked year counts in the year it is dated in', async () => {
    const b = await books()
    await post(b, '2024-03-01', sale)
    const originalLines: Line[] = [['6110', 1250, 0], ['1930', 0, 1250]]
    const original = await post(b, '2024-11-15', originalLines)
    await getPool().query('UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1', [b.periods['2024']])

    // What correctEntry writes for it in the first open year: the storno and
    // the corrected verifikat, both naming the original, which stays posted.
    await post(b, '2025-12-31', mirror(originalLines), { sourceType: 'storno', reversesId: original })
    await post(b, '2025-12-31', [['5460', 1250, 0], ['1930', 0, 1250]], { sourceType: 'correction', correctionOfId: original })
    const { rows } = await getPool().query('SELECT status FROM public.journal_entries WHERE id = $1', [original])
    expect(rows[0].status).toBe('posted')

    // 2025 opens with the original, which 2024 booked.
    expect(await openingBalance(b.companyId, '2025-01-01')).toEqual({ '1930': 3750, '2099': -3750 })
    // 2026 opens with what 2025 closed with: the original and its storno cancel.
    const opening2026 = await openingBalance(b.companyId, '2026-01-01')
    expect(opening2026).toEqual(await carriedForward(b, '2025'))
    expect(opening2026).toEqual({ '1930': 3750, '2099': -3750 })
  })

  it('a storno of a storno books the original again', async () => {
    const b = await books()
    await post(b, '2025-02-01', sale)
    const originalLines: Line[] = [['6110', 800, 0], ['1930', 0, 800]]
    const original = await post(b, '2025-04-01', originalLines)
    const first = await storno(b, original, originalLines, '2025-04-02')
    await storno(b, first, mirror(originalLines), '2025-04-03')

    const opening2026 = await openingBalance(b.companyId, '2026-01-01')
    expect(opening2026).toEqual(await carriedForward(b, '2025'))
    expect(opening2026).toEqual({ '1930': 4200, '2099': -4200 })
  })

  it('a storno and the verifikat it reverses in one year still leave nothing', async () => {
    const b = await books()
    await post(b, '2025-02-01', sale)
    const originalLines: Line[] = [['6110', 800, 0], ['1930', 0, 800]]
    const original = await post(b, '2025-04-01', originalLines)
    await storno(b, original, originalLines, '2025-04-02')

    const opening2026 = await openingBalance(b.companyId, '2026-01-01')
    expect(opening2026).toEqual(await carriedForward(b, '2025'))
    expect(opening2026).toEqual({ '1930': 5000, '2099': -5000 })
  })
})
