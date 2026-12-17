import { describe, it, expect, vi, beforeEach } from 'vitest'

// The period's unlinked IB verifikat has its own tests
// (opening-balance/unlinked.test.ts, opening-balances.test.ts); here the
// year has none, so the queued journal reads stay the report's own.
vi.mock('@/lib/import/opening-balance/unlinked', () => ({
  findUnlinkedOpeningBalance: vi.fn(async () => null),
}))

// ============================================================
// Mock Supabase: table-keyed result queues
// ============================================================

type MockResult = { data?: unknown; error?: unknown; count?: number }
let mockResults: Record<string, MockResult[]>

function makeBuilder(tableName: string) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'lt', 'neq', 'order', 'range', 'update', 'limit']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  const consume = (): MockResult => {
    const queue = mockResults[tableName]
    if (!queue || queue.length === 0) {
      // The two-step entry-lines fetch (lib/bookkeeping/entry-lines.ts) reads
      // journal_entries before journal_entry_lines. Tests queue line rows
      // directly, so default the entries step to one generic entry.
      if (tableName === 'journal_entries') {
        return { data: [{ id: 'entry-1' }], error: null }
      }
      return { data: null, error: null }
    }
    return queue.shift()!
  }
  b.single = vi.fn().mockImplementation(async () => consume())
  b.maybeSingle = b.single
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

import { validateBalanceContinuity } from '../continuity-check'

let supabase: ReturnType<typeof makeClient>

beforeEach(() => {
  vi.clearAllMocks()
  mockResults = {}
  supabase = makeClient()
})

describe('validateBalanceContinuity', () => {
  it('returns valid for first period (no previous_period_id)', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p1', name: 'FY2024', period_start: '2024-01-01', previous_period_id: null, opening_balance_entry_id: null } },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p1')

    expect(result.valid).toBe(true)
    expect(result.discrepancies).toEqual([])
    expect(result.checked_accounts).toBe(0)
    expect(result.previous_period_name).toBeNull()
  })

  it('returns valid when IB matches UB', async () => {
    mockResults = {
      fiscal_periods: [
        // Target period
        { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: 'ob-1' } },
        // Previous period (for name)
        { data: { id: 'p1', name: 'FY2024', period_end: '2024-12-31' } },
        // Previous period (for generateTrialBalance)
        { data: { period_start: '2024-01-01', opening_balance_entry_id: null } },
      ],
      // Previous period activity (trial balance via get_trial_balance_aggregates;
      // its prior OB comes from compute_prior_opening_balances, defaults empty)
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'period', account_number: '1930', debit: 50000, credit: 0 },
            { bucket: 'period', account_number: '2099', debit: 0, credit: 30000 },
            { bucket: 'period', account_number: '1510', debit: 10000, credit: 0 },
          ],
        },
      ],
      journal_entry_lines: [
        // Current period OB entry lines (getOpeningBalances)
        {
          data: [
            { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
            { account_number: '2099', debit_amount: 0, credit_amount: 30000 },
            { account_number: '1510', debit_amount: 10000, credit_amount: 0 },
          ],
        },
      ],
      chart_of_accounts: [
        {
          data: [
            { account_number: '1510', account_name: 'Kundfordringar', account_class: 1 },
            { account_number: '1930', account_name: 'Företagskonto', account_class: 1 },
            { account_number: '2099', account_name: 'Årets resultat', account_class: 2 },
          ],
        },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(true)
    expect(result.discrepancies).toEqual([])
    expect(result.checked_accounts).toBe(3)
    expect(result.period_name).toBe('FY2025')
    expect(result.previous_period_name).toBe('FY2024')
  })

  it('detects discrepancy in one account', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: 'ob-1' } },
        { data: { id: 'p1', name: 'FY2024', period_end: '2024-12-31' } },
        { data: { period_start: '2024-01-01', opening_balance_entry_id: null } },
      ],
      // Previous UB: 1930 = 50000 debit
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'period', account_number: '1930', debit: 50000, credit: 0 },
            { bucket: 'period', account_number: '2099', debit: 0, credit: 50000 },
          ],
        },
      ],
      journal_entry_lines: [
        // Current IB: 1930 = 49000 debit (mismatch!)
        {
          data: [
            { account_number: '1930', debit_amount: 49000, credit_amount: 0 },
            { account_number: '2099', debit_amount: 0, credit_amount: 50000 },
          ],
        },
      ],
      chart_of_accounts: [
        {
          data: [
            { account_number: '1930', account_name: 'Företagskonto', account_class: 1 },
            { account_number: '2099', account_name: 'Årets resultat', account_class: 2 },
          ],
        },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(false)
    expect(result.discrepancies).toHaveLength(1)
    expect(result.discrepancies[0].account_number).toBe('1930')
    expect(result.discrepancies[0].previous_ub_net).toBe(50000)
    expect(result.discrepancies[0].current_ib_net).toBe(49000)
    expect(result.discrepancies[0].difference).toBe(1000)
  })

  it('detects account present in UB but not IB', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: 'ob-1' } },
        { data: { id: 'p1', name: 'FY2024', period_end: '2024-12-31' } },
        { data: { period_start: '2024-01-01', opening_balance_entry_id: null } },
      ],
      // Previous UB has 1510 and 2440
      'rpc:get_trial_balance_aggregates': [
        {
          data: [
            { bucket: 'period', account_number: '1510', debit: 10000, credit: 0 },
            { bucket: 'period', account_number: '2440', debit: 0, credit: 10000 },
          ],
        },
      ],
      journal_entry_lines: [
        // Current IB only has 1510 (2440 missing)
        {
          data: [
            { account_number: '1510', debit_amount: 10000, credit_amount: 0 },
          ],
        },
      ],
      chart_of_accounts: [
        {
          data: [
            { account_number: '1510', account_name: 'Kundfordringar', account_class: 1 },
            { account_number: '2440', account_name: 'Leverantörsskulder', account_class: 2 },
          ],
        },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(false)
    expect(result.discrepancies).toHaveLength(1)
    expect(result.discrepancies[0].account_number).toBe('2440')
    expect(result.discrepancies[0].previous_ub_net).toBe(-10000)
    expect(result.discrepancies[0].current_ib_net).toBe(0)
  })

  it('detects account present in IB but not UB', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: 'ob-1' } },
        { data: { id: 'p1', name: 'FY2024', period_end: '2024-12-31' } },
        { data: { period_start: '2024-01-01', opening_balance_entry_id: null } },
      ],
      // Previous UB: only 1930
      'rpc:get_trial_balance_aggregates': [
        { data: [{ bucket: 'period', account_number: '1930', debit: 50000, credit: 0 }] },
      ],
      journal_entry_lines: [
        // Current IB: 1930 + 1510 (1510 shouldn't be here)
        {
          data: [
            { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
            { account_number: '1510', debit_amount: 5000, credit_amount: 0 },
          ],
        },
      ],
      chart_of_accounts: [
        {
          data: [
            { account_number: '1930', account_name: 'Företagskonto', account_class: 1 },
          ],
        },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(false)
    expect(result.discrepancies).toHaveLength(1)
    expect(result.discrepancies[0].account_number).toBe('1510')
    expect(result.discrepancies[0].previous_ub_net).toBe(0)
    expect(result.discrepancies[0].current_ib_net).toBe(5000)
  })

  it('treats sub-öre float drift as valid (ORE_TOLERANCE = 0.005 SEK)', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: 'ob-1' } },
        { data: { id: 'p1', name: 'FY2024', period_end: '2024-12-31' } },
        { data: { period_start: '2024-01-01', opening_balance_entry_id: null } },
      ],
      'rpc:get_trial_balance_aggregates': [
        { data: [{ bucket: 'period', account_number: '1930', debit: 50000.001, credit: 0 }] },
      ],
      journal_entry_lines: [
        {
          data: [
            { account_number: '1930', debit_amount: 50000, credit_amount: 0 },
          ],
        },
      ],
      chart_of_accounts: [
        {
          data: [
            { account_number: '1930', account_name: 'Företagskonto', account_class: 1 },
          ],
        },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(true)
    expect(result.discrepancies).toEqual([])
  })

  // A year that ended without a booked resultatavslut opens the next year with
  // its result on the form's closing account (prior_opening_balance_lines).
  const unclosedPreviousYear = (entityType: string, ibRows: Array<{ account_number: string; debit: number; credit: number }>) => ({
    fiscal_periods: [
      { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: null } },
      { data: { id: 'p1', name: 'FY2024', period_end: '2024-12-31' } },
      { data: { period_start: '2024-01-01', opening_balance_entry_id: null } },
    ],
    // FY2024 earned 1000 and was never closed.
    'rpc:get_trial_balance_aggregates': [
      {
        data: [
          { bucket: 'period', account_number: '1930', debit: 1000, credit: 0 },
          { bucket: 'period', account_number: '3001', debit: 0, credit: 1000 },
        ],
      },
    ],
    // FY2024's own (empty) IB first, then FY2025's derived IB.
    'rpc:compute_prior_opening_balances': [{ data: [] }, { data: ibRows }],
    companies: [{ data: { entity_type: entityType } }],
    chart_of_accounts: [
      {
        data: [
          { account_number: '1930', account_name: 'Företagskonto', account_class: 1 },
          { account_number: '3001', account_name: 'Försäljning', account_class: 3 },
        ],
      },
    ],
  })

  it('reads the previous year as closed: a result left on its result accounts opens on 2099', async () => {
    mockResults = unclosedPreviousYear('aktiebolag', [
      { account_number: '1930', debit: 1000, credit: 0 },
      { account_number: '2099', debit: 0, credit: 1000 },
    ])

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(true)
    expect(result.discrepancies).toEqual([])
  })

  it("an enskild firma's unbooked result opens on 2010", async () => {
    mockResults = unclosedPreviousYear('enskild_firma', [
      { account_number: '1930', debit: 1000, credit: 0 },
      { account_number: '2010', debit: 0, credit: 1000 },
    ])

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(true)
  })

  it('still flags an opening balance that leaves the unbooked result out', async () => {
    mockResults = unclosedPreviousYear('aktiebolag', [{ account_number: '1930', debit: 1000, credit: 0 }])

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result.valid).toBe(false)
    expect(result.discrepancies).toEqual([
      { account_number: '2099', account_name: 'Årets resultat', previous_ub_net: -1000, current_ib_net: 0, difference: -1000 },
    ])
  })

  it('throws when period not found', async () => {
    mockResults = {
      fiscal_periods: [
        { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } },
      ],
    }

    await expect(
      validateBalanceContinuity(supabase, 'company-1', 'nonexistent')
    ).rejects.toThrow('Fiscal period not found')
  })

  it('throws when the previous period read fails', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: null } },
        { data: null, error: { message: 'timeout' } },
      ],
    }

    await expect(
      validateBalanceContinuity(supabase, 'company-1', 'p2')
    ).rejects.toThrow('Failed to read the previous fiscal year')
  })

  // The link is trusted only when the linked year ends the day before this
  // one starts (resolvePreviousFiscalPeriod). A link to a year two years back
  // is ignored; the year that does end the day before is the one compared.
  it('compares against the date-adjacent year when the link skips a year', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p3', name: 'FY2025', period_start: '2025-01-01', previous_period_id: 'p1', opening_balance_entry_id: 'ob-3' } },
        // The linked year ends 2023-12-31: not adjacent.
        { data: { id: 'p1', name: 'FY2023', period_end: '2023-12-31' } },
        // By date: the year ending 2024-12-31.
        { data: { id: 'p2', name: 'FY2024', period_end: '2024-12-31' } },
        { data: { period_start: '2024-01-01', opening_balance_entry_id: null } },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p3')

    expect(result.previous_period_name).toBe('FY2024')
  })

  it('treats a period with no year ending the day before as a first year', async () => {
    mockResults = {
      fiscal_periods: [
        { data: { id: 'p2', name: 'FY2025', period_start: '2025-01-01', previous_period_id: null, opening_balance_entry_id: null } },
        { data: null, error: null },
      ],
    }

    const result = await validateBalanceContinuity(supabase, 'company-1', 'p2')

    expect(result).toMatchObject({ valid: true, previous_period_name: null, checked_accounts: 0 })
  })
})
