import { describe, it, expect, vi, beforeEach } from 'vitest'

// ============================================================
// generateTrialBalance (issue #2470): period activity comes from the
// get_trial_balance_aggregates RPC. A table-keyed FIFO mock serves the reads
// that stay in JS (period row, chart of accounts, opening balances), plus an
// rpc mock keyed by function name so the RPC arguments and the bucket
// folding are assertable.
// ============================================================

type MockResult = { data?: unknown; error?: unknown }
let mockResults: Record<string, MockResult[]>

function makeBuilder(tableName: string) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'lt', 'lte', 'gte', 'neq', 'or', 'order', 'range', 'contains']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  const consume = (): MockResult => {
    const queue = mockResults[tableName]
    if (!queue || queue.length === 0) return { data: null, error: null }
    return queue.shift()!
  }
  b.single = vi.fn().mockImplementation(async () => consume())
  b.then = (resolve: (v: unknown) => void) => resolve(consume())
  return b
}

function makeClient() {
  const rpc = vi.fn().mockImplementation(async (fn: string) => {
    const queue = mockResults[`rpc:${fn}`]
    if (!queue || queue.length === 0) return { data: [], error: null }
    return queue.shift()!
  })
  return {
    from: vi.fn().mockImplementation((table: string) => makeBuilder(table)),
    rpc,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

import { generateTrialBalance, generateTrialBalanceWithYearOpening } from '../trial-balance'

let supabase: ReturnType<typeof makeClient>

beforeEach(() => {
  vi.clearAllMocks()
  mockResults = {}
  supabase = makeClient()
})

const CHART = {
  data: [
    { account_number: '1930', account_name: 'Företagskonto', account_class: 1 },
    { account_number: '3001', account_name: 'Försäljning', account_class: 3 },
  ],
  error: null,
}

// getOpeningBalances also goes through rpc (compute_prior_opening_balances)
// when the period has no OB entry, so select the aggregates call by name.
function rpcArgs(): Record<string, unknown> {
  const calls = supabase.rpc.mock.calls.filter((c: unknown[]) => c[0] === 'get_trial_balance_aggregates')
  expect(calls).toHaveLength(1)
  return calls[0][1]
}

describe('generateTrialBalance via get_trial_balance_aggregates', () => {
  it('sums the period bucket into rows and never reads journal tables', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'period', account_number: '3001', debit: 0, credit: '700' },
            { bucket: 'period', account_number: '1930', debit: 750, credit: 0 },
          ],
          error: null,
        },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include' })

    expect(result.rows.map((r) => r.account_number)).toEqual(['1930', '3001'])
    expect(result.rows[0]).toMatchObject({
      account_name: 'Företagskonto',
      opening_debit: 0,
      period_debit: 750,
      closing_debit: 750,
    })
    // Numeric arrives as a string from some PostgREST configurations: coerced.
    expect(result.rows[1]).toMatchObject({ period_credit: 700, closing_credit: 700 })
    expect(result.totalDebit).toBe(750)
    expect(result.totalCredit).toBe(700)
    expect(result.isBalanced).toBe(false)

    // The one journal read is the lookup of an unlinked IB verifikat (the
    // period has no opening_balance_entry_id); no lines are read.
    const tables = supabase.from.mock.calls.map((c: unknown[]) => c[0])
    expect(tables.filter((t: unknown) => t === 'journal_entries')).toHaveLength(1)
    expect(tables).not.toContain('journal_entry_lines')
    expect(rpcArgs()).toEqual({
      p_company_id: 'company-1',
      p_fiscal_period_id: 'period-1',
      p_closing_mode: 'include',
      p_from_date: null,
      p_to_date: null,
      p_exclude_entry_id: null,
      p_dimensions: null,
    })
  })

  it('passes the closing mode, the date range and the OB entry through', async () => {
    mockResults = {
      fiscal_periods: [
        {
          data: {
            period_start: '2024-01-01',
            period_end: '2024-12-31',
            opening_balance_entry_id: 'ob-1',
            closing_entry_id: 'closing-1',
            is_closed: true,
          },
          error: null,
        },
      ],
      // getOpeningBalances reads the OB entry's lines through the entry-lines
      // fetch: entries first, then lines.
      journal_entries: [{ data: [{ id: 'ob-1' }], error: null }],
      journal_entry_lines: [
        { data: [{ id: 'l1', account_number: '1930', debit_amount: 100, credit_amount: 0 }], error: null },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', {
      closingEntry: 'exclude-final',
      fromDate: '2024-04-01',
      toDate: '2024-06-30',
    })

    expect(rpcArgs()).toMatchObject({
      p_closing_mode: 'exclude-final',
      p_from_date: '2024-04-01',
      p_to_date: '2024-06-30',
      p_exclude_entry_id: 'ob-1',
      p_dimensions: null,
    })
    // IB from the OB entry survives an empty activity result.
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({ account_number: '1930', opening_debit: 100, closing_debit: 100 })
  })

  it('counts an unlinked IB verifikat once when earlier years exist (crm#1845)', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      // The lookup of the year's posted IB verifikat: entries, then lines.
      journal_entries: [{ data: [{ id: 'ib-unlinked' }], error: null }],
      journal_entry_lines: [
        {
          data: [
            { id: 'l1', journal_entry_id: 'ib-unlinked', account_number: '1930', debit_amount: 400, credit_amount: 0, dimensions: null },
            { id: 'l2', journal_entry_id: 'ib-unlinked', account_number: '2081', debit_amount: 0, credit_amount: 400, dimensions: null },
          ],
          error: null,
        },
      ],
      // The same balances carried in from the earlier years.
      'rpc:compute_prior_opening_balances': [
        {
          data: [
            { account_number: '1930', debit: 400, credit: 0 },
            { account_number: '2081', debit: 0, credit: 400 },
          ],
          error: null,
        },
      ],
      'rpc:get_trial_balance_aggregates': [
        { data: [{ bucket: 'period', account_number: '1930', debit: 50, credit: 0 }], error: null },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include' })

    // The verifikat is the IB, so the period movement leaves it out.
    expect(rpcArgs()).toMatchObject({ p_exclude_entry_id: 'ib-unlinked' })
    const bank = result.rows.find((r) => r.account_number === '1930')
    expect(bank).toMatchObject({ opening_debit: 400, period_debit: 50, closing_debit: 450 })
    const equity = result.rows.find((r) => r.account_number === '2081')
    expect(equity).toMatchObject({ opening_credit: 400, closing_credit: 400 })
    // Read once, by generateTrialBalance; getOpeningBalances is handed the result.
    const tables = supabase.from.mock.calls.map((c: unknown[]) => c[0])
    expect(tables.filter((t: unknown) => t === 'journal_entries')).toHaveLength(1)
  })

  it('folds the rollforward bucket into IB and keeps the period bucket as activity', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'period', account_number: '1930', debit: 500, credit: 0 },
            { bucket: 'period', account_number: '3001', debit: 0, credit: 500 },
            { bucket: 'rollforward', account_number: '1930', debit: 2000, credit: 0 },
            { bucket: 'rollforward', account_number: '3001', debit: 0, credit: 2000 },
          ],
          error: null,
        },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
      fromDate: '2024-04-01',
      toDate: '2024-06-30',
    })

    const acc1930 = result.rows.find((r) => r.account_number === '1930')!
    expect(acc1930.opening_debit).toBe(2000)
    expect(acc1930.period_debit).toBe(500)
    expect(acc1930.closing_debit).toBe(2500)
    const acc3001 = result.rows.find((r) => r.account_number === '3001')!
    expect(acc3001.opening_credit).toBe(2000)
    expect(acc3001.period_credit).toBe(500)
    expect(acc3001.closing_credit).toBe(2500)
    expect(result.isBalanced).toBe(true)
  })

  it('adds a rollforward on top of a prior-period IB for the same account', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      // No OB entry: getOpeningBalances falls back to the prior-period RPC.
      'rpc:compute_prior_opening_balances': [
        { data: [{ account_number: '1930', debit: 1000, credit: 0 }], error: null },
      ],
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'rollforward', account_number: '1930', debit: 250, credit: 0 },
            { bucket: 'period', account_number: '1930', debit: 0, credit: 50 },
          ],
          error: null,
        },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
      fromDate: '2024-07-01',
    })

    expect(rpcArgs()).toMatchObject({ p_from_date: '2024-07-01', p_to_date: null })
    // Unfiltered: the IB fallback call is exactly what it always was.
    expect(supabase.rpc).toHaveBeenCalledWith('compute_prior_opening_balances', {
      p_company_id: 'company-1',
      p_period_start: '2024-01-01',
    })
    expect(result.rows[0]).toMatchObject({
      opening_debit: 1250,
      period_credit: 50,
      closing_debit: 1250,
      closing_credit: 50,
    })
  })

  it('keeps the year\'s IB apart from the ingående saldo the rollforward builds', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      'rpc:compute_prior_opening_balances': [
        { data: [{ account_number: '1930', debit: 1000, credit: 0 }], error: null },
      ],
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'rollforward', account_number: '1930', debit: 250, credit: 0 },
            // Arose after the year started: in the ingående saldo, not the IB.
            { bucket: 'rollforward', account_number: '1510', debit: 300, credit: 0 },
            { bucket: 'period', account_number: '1930', debit: 0, credit: 50 },
          ],
          error: null,
        },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalanceWithYearOpening(supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
      fromDate: '2024-07-01',
    })

    expect(result.yearOpening).toEqual(new Map([['1930', { debit: 1000, credit: 0 }]]))
    expect(result.rows.find((r) => r.account_number === '1930')).toMatchObject({ opening_debit: 1250, closing_debit: 1250 })
    expect(result.rows.find((r) => r.account_number === '1510')).toMatchObject({ opening_debit: 300, closing_debit: 300 })
  })

  it('leaves yearOpening off generateTrialBalance: the Saldobalans route, the v1 API and MCP serialize it whole', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      'rpc:compute_prior_opening_balances': [
        { data: [{ account_number: '1930', debit: 1000, credit: 0 }], error: null },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include' })

    expect(Object.keys(result).sort()).toEqual(['isBalanced', 'rows', 'totalCredit', 'totalDebit'])
  })

  it('sends the dimension filter to both RPCs: the filtered view opens at the object\'s IB (#3313)', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      // The registry: projekt accumulates across years.
      dimensions: [{ data: [{ sie_dim_no: 6 }], error: null }],
      // The derived IB, scoped by p_dimensions to the object's tagged lines.
      'rpc:compute_prior_opening_balances': [
        { data: [{ account_number: '1930', debit: 1200, credit: 0 }], error: null },
      ],
      'rpc:get_trial_balance_aggregates': [
        { data: [{ bucket: 'period', account_number: '1930', debit: 500, credit: 0 }], error: null },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', {
      closingEntry: 'exclude-all-year-end',
      dimensions: { '6': 'P001' },
    })

    expect(rpcArgs()).toMatchObject({
      p_closing_mode: 'exclude-all-year-end',
      p_dimensions: { '6': 'P001' },
    })
    expect(supabase.rpc).toHaveBeenCalledWith('compute_prior_opening_balances', {
      p_company_id: 'company-1',
      p_period_start: '2024-01-01',
      p_dimensions: { '6': 'P001' },
    })
    expect(result.rows[0]).toMatchObject({ opening_debit: 1200, period_debit: 500, closing_debit: 1700 })
  })

  it('sums several codes of one dimension: one read per code, the union of their lines', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      // The registry, read once per code: projekt accumulates across years.
      dimensions: [
        { data: [{ sie_dim_no: 6 }], error: null },
        { data: [{ sie_dim_no: 6 }], error: null },
      ],
      chart_of_accounts: [CHART],
    }
    // Each code's own figures, answered by the filter the call carries.
    const byCode: Record<string, { ib: unknown[]; activity: unknown[] }> = {
      P001: {
        ib: [{ account_number: '1930', debit: 1200, credit: 0 }],
        activity: [
          { bucket: 'period', account_number: '1930', debit: 500, credit: 0 },
          { bucket: 'period', account_number: '3001', debit: 0, credit: 500 },
        ],
      },
      P002: {
        ib: [{ account_number: '1930', debit: 300, credit: 0 }],
        activity: [
          { bucket: 'period', account_number: '3001', debit: 0, credit: 250.5 },
          { bucket: 'period', account_number: '1930', debit: 250.5, credit: 0 },
        ],
      },
    }
    supabase.rpc.mockImplementation(async (fn: string, args: { p_dimensions?: Record<string, string> }) => {
      const code = args.p_dimensions?.['6']
      if (!code) return { data: [], error: null }
      if (fn === 'compute_prior_opening_balances') return { data: byCode[code].ib, error: null }
      if (fn === 'get_trial_balance_aggregates') return { data: byCode[code].activity, error: null }
      return { data: [], error: null }
    })

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', {
      closingEntry: 'exclude-all-year-end',
      // A repeated code counts once.
      dimensions: { '6': ['P001', 'P002', 'P001'] },
    })

    const aggregateFilters = supabase.rpc.mock.calls
      .filter((c: unknown[]) => c[0] === 'get_trial_balance_aggregates')
      .map((c: unknown[]) => (c[1] as { p_dimensions: unknown }).p_dimensions)
    expect(aggregateFilters).toEqual([{ '6': 'P001' }, { '6': 'P002' }])
    expect(result.rows.find((r) => r.account_number === '1930')).toMatchObject({
      opening_debit: 1500,
      period_debit: 750.5,
      closing_debit: 2250.5,
    })
    expect(result.rows.find((r) => r.account_number === '3001')).toMatchObject({ period_credit: 750.5 })
  })

  it('reads a one-code list exactly as the plain filter', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2026-01-01', period_end: '2026-12-31', opening_balance_entry_id: null }, error: null },
      ],
      dimensions: [{ data: [{ sie_dim_no: 1 }], error: null }],
      chart_of_accounts: [CHART],
    }

    await generateTrialBalance(supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
      dimensions: { '1': ['KS01'] },
    })

    expect(rpcArgs()).toMatchObject({ p_dimensions: { '1': 'KS01' } })
  })

  it('treats an empty dimension object as no filter', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      chart_of_accounts: [CHART],
    }

    await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include', dimensions: {} })

    expect(rpcArgs()).toMatchObject({ p_dimensions: null })
  })

  it('does not fetch reversed year-end ids in JS: the RPC resolves the chain', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      chart_of_accounts: [CHART],
    }

    await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'exclude-all-year-end' })

    // Only the unlinked IB lookup reads journal_entries.
    const tables = supabase.from.mock.calls.map((c: unknown[]) => c[0])
    expect(tables.filter((t: unknown) => t === 'journal_entries')).toHaveLength(1)
    expect(tables).not.toContain('journal_entry_lines')
    expect(rpcArgs()).toMatchObject({ p_closing_mode: 'exclude-all-year-end' })
  })

  it('fails closed before calling the RPC when a closed period has no closing entry', async () => {
    mockResults = {
      fiscal_periods: [
        {
          data: {
            period_start: '2025-01-01',
            period_end: '2025-12-31',
            opening_balance_entry_id: null,
            closing_entry_id: null,
            is_closed: true,
          },
          error: null,
        },
      ],
      chart_of_accounts: [{ data: [], error: null }],
    }

    await expect(
      generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'exclude-final' }),
    ).rejects.toThrow(/missing closing_entry_id/i)

    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('surfaces an RPC error instead of an empty report', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      'rpc:get_trial_balance_aggregates': [{ data: null, error: { message: 'statement timeout' } }],
      chart_of_accounts: [CHART],
    }

    await expect(
      generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include' }),
    ).rejects.toThrow(/get_trial_balance_aggregates failed: statement timeout/)
  })

  it('returns the empty report when neither IB nor activity exists', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2026-01-01', period_end: '2026-12-31', opening_balance_entry_id: null }, error: null },
      ],
      chart_of_accounts: [{ data: [], error: null }],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include' })

    expect(result).toEqual({ rows: [], totalDebit: 0, totalCredit: 0, isBalanced: true })
  })

  it('sends a sub-range and a dimension filter in the same RPC call', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2026-01-01', period_end: '2026-12-31', opening_balance_entry_id: null }, error: null },
      ],
      dimensions: [{ data: [{ sie_dim_no: 1 }], error: null }],
      chart_of_accounts: [CHART],
    }

    await generateTrialBalance(supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
      fromDate: '2026-06-01',
      dimensions: { '1': 'KS01' },
    })

    // One call carries both: the roll-forward bucket is filtered too.
    expect(rpcArgs()).toMatchObject({ p_from_date: '2026-06-01', p_dimensions: { '1': 'KS01' } })
  })

  it('adds period activity to the IB from the opening-balance entry, per account', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2025-01-01', period_end: '2025-12-31', opening_balance_entry_id: 'ob-1' }, error: null },
      ],
      journal_entries: [{ data: [{ id: 'ob-1' }], error: null }],
      journal_entry_lines: [
        {
          data: [
            { id: 'l1', account_number: '1930', debit_amount: 8000, credit_amount: 0 },
            { id: 'l2', account_number: '2099', debit_amount: 0, credit_amount: 8000 },
          ],
          error: null,
        },
      ],
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'period', account_number: '1930', debit: 1000, credit: 0 },
            { bucket: 'period', account_number: '3001', debit: 0, credit: 1000 },
          ],
          error: null,
        },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-2', { closingEntry: 'include' })

    expect(result.rows.map((r) => r.account_number)).toEqual(['1930', '2099', '3001'])
    expect(result.rows[0]).toMatchObject({ opening_debit: 8000, period_debit: 1000, closing_debit: 9000, closing_credit: 0 })
    expect(result.rows[1]).toMatchObject({ opening_credit: 8000, period_credit: 0, closing_credit: 8000 })
    expect(result.rows[2]).toMatchObject({ opening_debit: 0, opening_credit: 0, closing_credit: 1000 })
  })

  it('labels an account missing from the chart "Konto {number}" with the class from its first digit', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      'rpc:get_trial_balance_aggregates': [
        { data: [{ bucket: 'period', account_number: '5410', debit: 200, credit: 0 }], error: null },
      ],
      chart_of_accounts: [{ data: [], error: null }],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include' })

    expect(result.rows[0]).toMatchObject({ account_name: 'Konto 5410', account_class: 5 })
  })

  it('rounds folded amounts to öre', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null }, error: null },
      ],
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            // 33.33 + 33.33 + 33.34 is not exactly 100 in floating point.
            { bucket: 'period', account_number: '1930', debit: 33.33, credit: 0 },
            { bucket: 'period', account_number: '1930', debit: 33.33, credit: 0 },
            { bucket: 'period', account_number: '1930', debit: 33.34, credit: 0 },
            { bucket: 'period', account_number: '3001', debit: 0, credit: 100 },
          ],
          error: null,
        },
      ],
      chart_of_accounts: [CHART],
    }

    const result = await generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'include' })

    expect(result.rows[0].closing_debit).toBe(100)
    expect(result.totalDebit).toBe(100)
    expect(result.totalCredit).toBe(100)
    expect(result.isBalanced).toBe(true)
  })

  it('does not fail closed for a period klarmarkerad in a previous system (closed_externally)', async () => {
    mockResults = {
      fiscal_periods: [
        {
          data: {
            period_start: '2024-01-01',
            period_end: '2024-12-31',
            opening_balance_entry_id: null,
            closing_entry_id: null,
            is_closed: true,
            closed_externally: true,
          },
          error: null,
        },
      ],
      chart_of_accounts: [{ data: [], error: null }],
    }

    // The closing verifikat lives in the old software: nothing to strip, the
    // booked balances are the statutory pre-closing balances.
    await expect(
      generateTrialBalance(supabase, 'company-1', 'period-1', { closingEntry: 'exclude-final' }),
    ).resolves.toMatchObject({ isBalanced: true })
    expect(rpcArgs()).toMatchObject({ p_closing_mode: 'exclude-final' })
  })
})
