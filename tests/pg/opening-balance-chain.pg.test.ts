import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import {
  books,
  build,
  ownOpeningBalance,
  post,
  SCENARIOS,
  storno,
  yearOf,
  type Line,
  type Nets,
} from './opening-balance-chain-books'
import { getPool } from './setup'

/**
 * A fiscal year without an IB verifikat of its own opens on the closing
 * balance of the year before it, as that year's own reports show it (ÅRL
 * 2 kap. 4 §: the opening balance of a year shall equal the closing balance of
 * the year just before it). compute_prior_opening_balances reads it from the
 * latest earlier year that has one of its own.
 *
 * It added up every earlier verifikat in the app instead, with the EARLIEST
 * IB verifikat of each account, and took every later one for a restatement of
 * the same balance. Where the older years are only partly in the app, or the
 * later opening balance came from the old program, it is not: the year after
 * opened on figures that were not last year's closing balance, often out of
 * balance.
 *
 * The figures are worked out by hand in opening-balance-chain-books.ts;
 * tests/tool-pg/opening-balance-chain.tool.test.ts judges the same books by
 * the app's own reports.
 */

type Row = { account_number: string; debit: string; credit: string }

/** Net (debit - credit) per account, rows that net to zero left out. */
function nets(rows: Row[]): Nets {
  const out: Nets = {}
  for (const row of rows) {
    const net = roundOre(Number(row.debit) - Number(row.credit))
    if (net !== 0) out[row.account_number] = net
  }
  return out
}

/**
 * What the years before `day` carry into it, on every path and row for row:
 * the summaries less the left-out lines, the summaries less the locator's
 * sums (the threshold lowered to none), and the lines with the summaries
 * hidden.
 */
async function opensOn(companyId: string, day: string, dimensions: Record<string, string> | null = null): Promise<Nets> {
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
      const { rows } = await client.query<Row>(
        `SELECT account_number, trim_scale(debit)::text AS debit, trim_scale(credit)::text AS credit
         FROM public.compute_prior_opening_balances($1, $2, $3::jsonb)
         ORDER BY account_number`,
        [companyId, day, dimensions === null ? null : JSON.stringify(dimensions)],
      )
      return rows
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  }
  const summary = await read('summaries')
  expect(await read('locator sums'), `${day}: locator sums`).toEqual(summary)
  expect(await read('lines'), `${day}: line path`).toEqual(summary)
  return nets(summary)
}

describe('a year without an opening balance of its own opens on the closing balance before it', () => {
  it.each(SCENARIOS)('$name', async (scenario) => {
    const b = await build(scenario)
    for (const [day, opens] of Object.entries(scenario.opens)) {
      expect(await opensOn(b.companyId, day), day).toEqual(opens)
    }
  })

  it('changes nothing for a company whose years chain, whichever years have one of their own', async () => {
    const b = await books(['2022', '2023', '2024', '2025', '2026'])
    await post(b, '2022-01-15', [['1930', 25000], ['2081', -25000]])
    await post(b, '2022-03-01', [['1510', 1250.55], ['3001', -1000.44], ['2611', -250.11]])
    await post(b, '2022-04-01', [['1930', 1250.55], ['1510', -1250.55]])
    await post(b, '2022-06-30', [['5010', 333.33], ['2641', 83.33], ['1930', -416.66]])
    const cancelled: Line[] = [['6110', 99.99], ['1930', -99.99]]
    await storno(b, await post(b, '2022-08-01', cancelled), cancelled, '2022-08-02')
    await post(b, '2022-12-31', [['3001', 1000.44], ['5010', -333.33], ['2099', -667.11]], { sourceType: 'year_end' })
    // 2023 is not closed; one of its verifikat is cancelled in 2024.
    await post(b, '2023-03-03', [['1930', 10.1], ['3001', -10.1]])
    await post(b, '2023-05-10', [['2099', 667.11], ['2091', -667.11]])
    const moved: Line[] = [['6110', 40.05], ['1930', -40.05]]
    await storno(b, await post(b, '2023-12-20', moved), moved, '2024-01-10')
    await post(b, '2024-05-05', [['5010', 0.07], ['1930', -0.07]])
    await post(b, '2025-09-09', [['1930', 77.77], ['3001', -77.77]])

    const starts = ['2023-01-01', '2024-01-01', '2025-01-01', '2026-01-01']
    const opensAll = async () => Object.fromEntries(await Promise.all(starts.map(async (day) => [day, await opensOn(b.companyId, day)] as const)))
    const before = await opensAll()
    expect(before['2026-01-01']).toEqual({
      '1930': 25921.69, '2081': -25000, '2091': -667.11, '2099': -87.8, '2611': -250.11, '2641': 83.33,
    })
    for (const day of starts) {
      await ownOpeningBalance(b, day, Object.entries(before[day] as Nets))
      expect(await opensAll(), `${day} has its own`).toEqual(before)
    }
  })

  it("reads a project's opening balance by the same rule", async () => {
    const p1 = { '6': 'P1' }
    const p2 = { '6': 'P2' }
    const b = await books(['2023', '2024', '2025'])
    await post(b, '2023-06-01', [['1470', 90, p1], ['4010', -90, p1]])
    await ownOpeningBalance(b, '2024-01-01', [['1470', 1000, p1], ['1470', 500, p2], ['2081', -1500]])
    await post(b, '2024-06-01', [['1470', 300, { '1': 'K1', ...p1 }], ['4010', -300, { '1': 'K1', ...p1 }]])

    expect(await opensOn(b.companyId, '2025-01-01')).toEqual({ '1470': 1800, '2081': -1500, '2099': -300 })
    expect(await opensOn(b.companyId, '2025-01-01', p1)).toEqual({ '1470': 1300 })
    expect(await opensOn(b.companyId, '2025-01-01', p2)).toEqual({ '1470': 500 })
    expect(await opensOn(b.companyId, '2025-01-01', { '1': 'K1', ...p1 })).toEqual({ '1470': 300 })
    expect(await opensOn(b.companyId, '2025-01-01', { '6': 'P9' })).toEqual({})

    // The split per project that the year-end close books reads the same lines.
    const { rows } = await getPool().query<{ result: Array<{ account_number: string; dimensions: Record<string, string>; net: number | string }> }>(
      'SELECT public.compute_object_closing_balances($1, $2, $3::text[]) AS result',
      [b.companyId, yearOf(b, '2025-01-01').id, ['6']],
    )
    expect(rows[0].result.map((r) => ({ ...r, net: Number(r.net) }))).toEqual([
      { account_number: '1470', dimensions: p1, net: 1300 },
      { account_number: '1470', dimensions: p2, net: 500 },
    ])
  })

  it('opens a project on what was booked since an opening balance that is not split per project', async () => {
    const p1 = { '6': 'P1' }
    const b = await books(['2023', '2024', '2025'])
    await post(b, '2023-06-01', [['1470', 90, p1], ['4010', -90, p1]])
    await ownOpeningBalance(b, '2024-01-01', [['1470', 90], ['2099', -90]])
    await post(b, '2024-06-01', [['1470', 300, p1], ['4010', -300, p1]])

    // 2024's own report opens the project at 0 and closes it at 300.
    expect(await opensOn(b.companyId, '2025-01-01', p1)).toEqual({ '1470': 300 })
    expect(await opensOn(b.companyId, '2025-01-01')).toEqual({ '1470': 390, '2099': -390 })
  })
})
