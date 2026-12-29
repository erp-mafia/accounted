import { beforeEach, describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  fetchKpiAggregates,
  fetchKpiLedger,
  buildOpeningBalances,
  buildTrialBalanceRows,
  type KpiAggregates,
} from '../kpi-aggregates'

function emptyAgg(overrides: Partial<KpiAggregates> = {}): KpiAggregates {
  return { tb: [], tb_ex_year_end: [], ob: [], monthly: [], ...overrides }
}

describe('fetchKpiAggregates', () => {
  it('calls the RPC with the expected args and coerces numbers', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        tb: [{ account_number: '1930', debit: '125.5', credit: 0 }],
        tb_ex_year_end: [{ account_number: '3001', debit: null, credit: 100 }],
        ob: [],
        monthly: [{ year: 2026, month: '2', income: '10.25', expenses: undefined }],
      },
      error: null,
    })
    const supabase = { rpc } as never

    const agg = await fetchKpiAggregates(supabase, 'company-1', 'period-1', 'ob-1')

    expect(rpc).toHaveBeenCalledWith('get_kpi_report_aggregates', {
      p_company_id: 'company-1',
      p_fiscal_period_id: 'period-1',
      p_ob_entry_id: 'ob-1',
    })
    expect(agg.tb).toEqual([{ account_number: '1930', debit: 125.5, credit: 0 }])
    expect(agg.tb_ex_year_end).toEqual([{ account_number: '3001', debit: 0, credit: 100 }])
    expect(agg.ob).toEqual([])
    expect(agg.monthly).toEqual([{ year: 2026, month: 2, income: 10.25, expenses: 0 }])
  })

  it('defaults missing sections to empty arrays', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = { rpc } as never

    const agg = await fetchKpiAggregates(supabase, 'company-1', 'period-1', null)
    expect(agg).toEqual(emptyAgg())
    expect(rpc).toHaveBeenCalledWith('get_kpi_report_aggregates', {
      p_company_id: 'company-1',
      p_fiscal_period_id: 'period-1',
      p_ob_entry_id: null,
    })
  })

  it('throws a prefixed error when the RPC fails', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } })
    const supabase = { rpc } as never

    await expect(
      fetchKpiAggregates(supabase, 'company-1', 'period-1', null)
    ).rejects.toThrow('get_kpi_report_aggregates failed: boom')
  })
})

describe('buildOpeningBalances', () => {
  it('sums the linked IB entry\'s rows per account', () => {
    const agg = emptyAgg({
      ob: [
        { account_number: '1930', debit: 5000, credit: 0 },
        // A duplicate account accumulates additively, mirroring the
        // per-line loop in opening-balances.ts lines 57-62.
        { account_number: '1930', debit: 250.5, credit: 0 },
        { account_number: '2010', debit: 0, credit: 5250.5 },
      ],
    })

    const balances = buildOpeningBalances(agg)
    expect(balances.get('1930')).toEqual({ debit: 5250.5, credit: 0 })
    expect(balances.get('2010')).toEqual({ debit: 0, credit: 5250.5 })
    expect(balances.size).toBe(2)
  })

  it('is empty without rows', () => {
    expect(buildOpeningBalances(emptyAgg()).size).toBe(0)
  })
})

// The year as the trial balance reads it: over a real database, with the
// trial balance as judge, in tests/tool-pg/kpi-unlinked-opening-balance.tool.test.ts.
describe('fetchKpiLedger', () => {
  const YEAR = { id: 'period-1', period_start: '2026-01-01', opening_balance_entry_id: null }
  const { supabase, enqueue, reset } = createQueuedMockSupabase()
  const ibLine = (account: string, debit: number, credit: number) => ({
    id: `line-${account}`,
    journal_entry_id: 'ib-1',
    account_number: account,
    debit_amount: debit,
    credit_amount: credit,
    dimensions: {},
  })
  const PRIOR = [
    { account_number: '1930', debit: '5000.5', credit: '0' },
    { account_number: '2081', debit: 0, credit: 5000.5 },
  ]
  const PRIOR_BALANCES = { '1930': { debit: 5000.5, credit: 0 }, '2081': { debit: 0, credit: 5000.5 } }
  const aggregatesFor = (obEntryId: string | null) => ({
    p_company_id: 'company-1',
    p_fiscal_period_id: 'period-1',
    p_ob_entry_id: obEntryId,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('opens a year that points at its IB verifikat on that one, in a single read', async () => {
    enqueue({ data: { ob: [{ account_number: '1930', debit: 5000, credit: 0 }] } }) // rpc get_kpi_report_aggregates

    const { openingBalances } = await fetchKpiLedger(supabase as never, 'company-1', { ...YEAR, opening_balance_entry_id: 'ib-1' })

    expect(Object.fromEntries(openingBalances)).toEqual({ '1930': { debit: 5000, credit: 0 } })
    expect(supabase.rpc.mock.calls).toEqual([['get_kpi_report_aggregates', aggregatesFor('ib-1')]])
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('leaves an IB verifikat the year does not point at out of the movements, and opens on the earlier years', async () => {
    enqueue({ data: [{ id: 'ib-1' }] }) // journal_entries
    enqueue({ data: [ibLine('1930', 5000.5, 0), ibLine('1910', 100, 0), ibLine('2081', 0, 5100.5)] }) // journal_entry_lines
    enqueue({ data: PRIOR }) // rpc compute_prior_opening_balances
    enqueue({ data: [] }) // rpc prior_opening_balance_years: the closing balance before the year is not known
    enqueue({ data: { ob: [{ account_number: '1930', debit: 5000.5, credit: 0 }] } }) // rpc get_kpi_report_aggregates

    const { openingBalances } = await fetchKpiLedger(supabase as never, 'company-1', YEAR)

    expect(supabase.rpc).toHaveBeenCalledWith('get_kpi_report_aggregates', aggregatesFor('ib-1'))
    // 1930 and 2081 are restated and count once; 1910 is only in the verifikat.
    expect(Object.fromEntries(openingBalances)).toEqual({ ...PRIOR_BALANCES, '1910': { debit: 100, credit: 0 } })
  })

  it('opens a year without an IB verifikat on the earlier years', async () => {
    enqueue({ data: [] }) // journal_entries
    enqueue({ data: PRIOR }) // rpc compute_prior_opening_balances
    enqueue({ data: {} }) // rpc get_kpi_report_aggregates

    const { openingBalances } = await fetchKpiLedger(supabase as never, 'company-1', YEAR)

    expect(supabase.rpc).toHaveBeenCalledWith('get_kpi_report_aggregates', aggregatesFor(null))
    expect(Object.fromEntries(openingBalances)).toEqual(PRIOR_BALANCES)
  })

  it('throws when the earlier years cannot be read, rather than open at zero', async () => {
    enqueue({ data: [] }) // journal_entries
    enqueue({ error: { message: 'statement timeout' } }) // rpc compute_prior_opening_balances

    await expect(fetchKpiLedger(supabase as never, 'company-1', YEAR)).rejects.toThrow('statement timeout')
  })
})

describe('buildTrialBalanceRows', () => {
  const accountMap = new Map<string, { name: string; class: number }>([
    ['1930', { name: 'Företagskonto', class: 1 }],
    ['3001', { name: 'Försäljning 25%', class: 3 }],
  ])

  it('merges opening and period accounts and computes IB + period = UB', () => {
    const opening = new Map([
      ['1930', { debit: 5000, credit: 0 }],
      // Account only in opening: must still get a row.
      ['2081', { debit: 0, credit: 25000 }],
    ])
    const periodSums = [
      { account_number: '1930', debit: 12500, credit: 3000 },
      // Account only in period: must still get a row.
      { account_number: '3001', debit: 0, credit: 10000 },
    ]

    const rows = buildTrialBalanceRows(opening, periodSums, accountMap)

    expect(rows.map((r) => r.account_number)).toEqual(['1930', '2081', '3001'])
    expect(rows[0]).toEqual({
      account_number: '1930',
      account_name: 'Företagskonto',
      account_class: 1,
      opening_debit: 5000,
      opening_credit: 0,
      period_debit: 12500,
      period_credit: 3000,
      closing_debit: 17500,
      closing_credit: 3000,
    })
    expect(rows[1]).toMatchObject({
      account_number: '2081',
      opening_credit: 25000,
      period_debit: 0,
      period_credit: 0,
      closing_credit: 25000,
    })
    expect(rows[2]).toMatchObject({
      account_number: '3001',
      account_name: 'Försäljning 25%',
      account_class: 3,
      opening_debit: 0,
      period_credit: 10000,
      closing_credit: 10000,
    })
  })

  it('falls back to "Konto <n>" naming and first-digit class for unknown accounts', () => {
    const rows = buildTrialBalanceRows(
      new Map(),
      [
        { account_number: '2611', debit: 0, credit: 2500 },
        { account_number: 'X99', debit: 1, credit: 0 },
      ],
      accountMap
    )

    const unknown = rows.find((r) => r.account_number === '2611')!
    expect(unknown.account_name).toBe('Konto 2611')
    expect(unknown.account_class).toBe(2)

    // parseInt(n[0]) || 0 fallback: non-numeric first char lands class 0,
    // same as trial-balance.ts line 306.
    const weird = rows.find((r) => r.account_number === 'X99')!
    expect(weird.account_name).toBe('Konto X99')
    expect(weird.account_class).toBe(0)
  })

  it('rounds all six amount fields with Math.round(x * 100) / 100', () => {
    const opening = new Map([['1930', { debit: 0.1, credit: 0 }]])
    const rows = buildTrialBalanceRows(
      opening,
      [{ account_number: '1930', debit: 0.2, credit: 0.005 }],
      accountMap
    )

    // 0.1 + 0.2 = 0.30000000000000004 raw: closing must land on 0.3 exactly.
    expect(rows[0].opening_debit).toBe(0.1)
    expect(rows[0].period_debit).toBe(0.2)
    expect(rows[0].closing_debit).toBe(0.3)
    expect(rows[0].period_credit).toBe(0.01)
    expect(rows[0].closing_credit).toBe(0.01)
  })

  it('sorts rows by account_number with localeCompare', () => {
    const rows = buildTrialBalanceRows(
      new Map(),
      [
        { account_number: '8999', debit: 1, credit: 0 },
        { account_number: '1510', debit: 1, credit: 0 },
        { account_number: '2440', debit: 1, credit: 0 },
      ],
      accountMap
    )
    expect(rows.map((r) => r.account_number)).toEqual(['1510', '2440', '8999'])
  })

  it('returns no rows when both inputs are empty', () => {
    expect(buildTrialBalanceRows(new Map(), [], accountMap)).toEqual([])
  })
})

// Parity: the KPI rows now come from the trial balance's own row builder.
// The copy KPI used to keep (pinned to generateTrialBalance's tail) is
// reproduced here as the reference and must agree on rows with float noise,
// accounts missing from the chart, IB-only and period-only accounts.
describe('buildTrialBalanceRows: parity with the copy it replaced', () => {
  function legacyRows(
    openingBalances: Map<string, { debit: number; credit: number }>,
    periodSums: Array<{ account_number: string; debit: number; credit: number }>,
    accountMap: Map<string, { name: string; class: number }>,
  ) {
    const periodBalances = new Map<string, { debit: number; credit: number }>()
    for (const sums of periodSums) {
      const existing = periodBalances.get(sums.account_number) || { debit: 0, credit: 0 }
      existing.debit += Number(sums.debit) || 0
      existing.credit += Number(sums.credit) || 0
      periodBalances.set(sums.account_number, existing)
    }
    const r = (n: number) => Math.round(n * 100) / 100
    const rows = []
    for (const accountNumber of new Set([...openingBalances.keys(), ...periodBalances.keys()])) {
      const opening = openingBalances.get(accountNumber) || { debit: 0, credit: 0 }
      const period = periodBalances.get(accountNumber) || { debit: 0, credit: 0 }
      const info = accountMap.get(accountNumber) || { name: `Konto ${accountNumber}`, class: parseInt(accountNumber[0]) || 0 }
      rows.push({
        account_number: accountNumber,
        account_name: info.name,
        account_class: info.class,
        opening_debit: r(opening.debit),
        opening_credit: r(opening.credit),
        period_debit: r(period.debit),
        period_credit: r(period.credit),
        closing_debit: r(opening.debit + period.debit),
        closing_credit: r(opening.credit + period.credit),
      })
    }
    return rows.sort((a, b) => a.account_number.localeCompare(b.account_number))
  }

  it('gives the same rows as the old KPI copy', () => {
    const accountMap = new Map([
      ['1930', { name: 'Företagskonto', class: 1 }],
      ['3001', { name: 'Försäljning', class: 3 }],
    ])
    const agg = emptyAgg({
      ob: [
        { account_number: '1930', debit: 0.1, credit: 0 },
        { account_number: '1930', debit: 0.2, credit: 0 },
        { account_number: '2440', debit: 0, credit: 1234.56 },
      ],
    })
    const periodSums = [
      { account_number: '1930', debit: 1000.1, credit: 0.7 },
      { account_number: '1930', debit: 0.2, credit: 0 },
      { account_number: '3001', debit: 0, credit: 800.05 },
      { account_number: '6071', debit: 199.99, credit: 0 },
    ]
    const opening = buildOpeningBalances(agg)
    expect(buildTrialBalanceRows(opening, periodSums, accountMap)).toEqual(
      legacyRows(opening, periodSums, accountMap),
    )
  })
})
