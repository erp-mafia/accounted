/**
 * The year-end step on books that carry the särskild löneskatt month by
 * month, the cost on 7530 against the accrual on 2943. The tax booked during
 * the year counts (Skatteverket: it "beräknas och kostnadsförs för det
 * beskattningsår som den hänförs till"), so the step proposes only what is
 * left, and a bolagsskatt already booked on that result is not asked to be
 * corrected. The real SLP and bolagsskatt calculators run here; the ledger
 * readers around them are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { TrialBalanceRow } from '@/types'

vi.mock('@/lib/bokslut/framework-for-year', () => ({
  frameworkForYear: vi.fn(async () => 'k2'),
  frameworkOnDate: vi.fn(async () => 'k2'),
}))
vi.mock('@/lib/bokslut/tax-provision/bolagsskatt-calculator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/tax-provision/bolagsskatt-calculator')>()),
  getBookedBolagsskatt: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/result-before-tax', () => ({
  readYearResult: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/tax-adjustment-service', () => ({
  loadBuildingTaxAdjustment: vi.fn(async () => ({ net: 0, lines: [], warnings: [] })),
  loadTaxAdjustmentSnapshot: vi.fn(async () => ({
    items: [],
    nonDeductibleExpenses: 0,
    nonTaxableIncome: 0,
    deficitCarryforward: 0,
  })),
}))
vi.mock('@/lib/bokslut/reserves/overavskrivningar-calculator', () => ({
  calculateOveravskrivningar: vi.fn(async () => ({
    status: 'not_applicable',
    proposal: null,
    currentReserve: 0,
    currentPeriodChange: 0,
    targetReserve: 0,
    maximumSignedChange: 0,
  })),
}))
vi.mock('@/lib/reports/ink2/prior-year-deficit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/ink2/prior-year-deficit')>()),
  priorYearDeficit: vi.fn(async () => null),
}))
vi.mock('@/lib/bokslut/reserves/periodiseringsfond-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/reserves/periodiseringsfond-service')>()),
  listExistingPeriodiseringsfonder: vi.fn(async () => []),
}))

import { getBookedBolagsskatt } from '@/lib/bokslut/tax-provision/bolagsskatt-calculator'
import { readYearResult } from '@/lib/bokslut/tax-provision/result-before-tax'
import { bookedDispositionCorrections, buildDispositionsProposal } from '../dispositions-proposal-builder'

type Line = { account_number: string; debit_amount: number; credit_amount: number }
type Row = Record<string, unknown>

/** The month's premium of 2 000 kr, and its tax (24,26 % is 485,20 kr) on 7530 against 2943 when `slp` is not 0. */
function month(n: number, slp: number): { id: string; lines: Line[] } {
  const lines: Line[] = [
    { account_number: '7412', debit_amount: 2_000, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 2_000 },
  ]
  if (slp !== 0) {
    lines.push(
      { account_number: '7530', debit_amount: slp, credit_amount: 0 },
      { account_number: '2943', debit_amount: 0, credit_amount: slp },
    )
  }
  return { id: `month-${n}`, lines }
}

/** Supabase over a few tables, applying the filters the real queries use. */
function supabaseWith(entries: Array<{ id: string; lines: Line[]; source_type?: string }>): SupabaseClient {
  const tables: Record<string, Row[]> = {
    fiscal_periods: [{
      id: 'period-1',
      company_id: 'company-1',
      name: 'Räkenskapsår 2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      opening_balance_entry_id: null,
      previous_period_id: null,
    }],
    company_settings: [{ company_id: 'company-1', entity_type: 'aktiebolag' }],
    companies: [{ id: 'company-1', entity_type: 'aktiebolag' }],
    journal_entries: entries.map(({ id, source_type }) => ({
      id,
      company_id: 'company-1',
      fiscal_period_id: 'period-1',
      status: 'posted',
      source_type: source_type ?? 'manual',
    })),
    journal_entry_lines: entries.flatMap((entry) =>
      entry.lines.map((line, index) => ({ id: `${entry.id}-${index}`, journal_entry_id: entry.id, ...line })),
    ),
  }
  const from = (table: string) => {
    if (!(table in tables)) throw new Error(`Unexpected table: ${table}`)
    let rows = [...tables[table]]
    const builder = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        rows = rows.filter((row) => row[column] === value)
        return builder
      },
      in: (column: string, values: unknown[]) => {
        rows = rows.filter((row) => values.includes(row[column]))
        return builder
      },
      order: () => builder,
      range: (start: number, end: number) => {
        rows = rows.slice(start, end + 1)
        return builder
      },
      single: async () =>
        rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: 'not found' } },
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: (value: { data: Row[]; error: null }) => void) => resolve({ data: rows, error: null }),
    }
    return builder
  }
  return { from } as unknown as SupabaseClient
}

beforeEach(() => {
  vi.clearAllMocks()
  // The result already carries the premiums and the tax booked on them, and
  // the year's avsättning to periodiseringsfond (8811), so no avsättning is
  // pending and the tax is on the result as it stands.
  vi.mocked(readYearResult).mockResolvedValue({
    beforeDispositions: 120_000,
    beforeTax: 100_000,
    rows: [{ account_number: '8811', closing_debit: 20_000, closing_credit: 0 } as TrialBalanceRow],
  })
  vi.mocked(getBookedBolagsskatt).mockResolvedValue(0)
})

describe('year-end step: särskild löneskatt booked month by month on 7530', () => {
  const fullYear = (slp = 485.2) => Array.from({ length: 12 }, (_, i) => month(i + 1, slp))

  it('proposes no second särskild löneskatt and shows the booked one', async () => {
    const result = await buildDispositionsProposal(supabaseWith(fullYear()), 'company-1', 'period-1')

    expect(result.proposals.map((p) => p.kind)).not.toContain('sarskild_loneskatt')
    expect(result.completedDispositions).toContainEqual(
      expect.objectContaining({ kind: 'sarskild_loneskatt', status: 'booked', amount: 5_822.4 }),
    )
    // Nothing pending moves the result: the tax is on the books as they stand.
    expect(result.taxBasis?.pending).toEqual([])
    expect(result.proposals.find((p) => p.kind === 'bolagsskatt')?.amount).toBe(20_600)
  })

  it('accepts a bolagsskatt booked on that result instead of asking to correct it', async () => {
    // 20,6 % of 100 000 kr, booked by hand on 8910 (as from an earlier system).
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(20_600)
    const supabase = supabaseWith(fullYear())

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.completedDispositions).toContainEqual(
      expect.objectContaining({ kind: 'bolagsskatt', status: 'booked', amount: 20_600 }),
    )
    expect(result.completedDispositions?.some((d) => d.status === 'needs_correction')).toBe(false)
    // The MCP year-end readiness reads the same verdict.
    expect(await bookedDispositionCorrections(supabase, 'company-1', 'period-1')).toEqual([])
  })

  it('accepts the booked bolagsskatt when the monthly tax was booked in whole kronor', async () => {
    // 12 x 485 kr: 2,40 kr short of the year's 5 822,40 kr, rounding only.
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(20_600)
    const supabase = supabaseWith(fullYear(485))

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.proposals.map((p) => p.kind)).not.toContain('sarskild_loneskatt')
    expect(result.taxBasis?.pending).toEqual([])
    expect(result.completedDispositions).toContainEqual(
      expect.objectContaining({ kind: 'bolagsskatt', status: 'booked', amount: 20_600 }),
    )
    expect(await bookedDispositionCorrections(supabase, 'company-1', 'period-1')).toEqual([])
  })

  it('proposes only the months not booked yet, and taxes the result after them', async () => {
    // January to June carry their tax, July to December do not.
    const entries = Array.from({ length: 12 }, (_, i) => month(i + 1, i < 6 ? 485.2 : 0))

    const result = await buildDispositionsProposal(supabaseWith(entries), 'company-1', 'period-1')

    // 5 822,40 for the year less 2 911,20 booked: 2 911,20, in whole kronor.
    const slp = result.proposals.find((p) => p.kind === 'sarskild_loneskatt')
    expect(slp?.amount).toBe(2_911)
    expect(slp?.description).toContain('konto 7530')
    expect(result.taxBasis?.pending).toEqual([
      expect.objectContaining({ kind: 'sarskild_loneskatt', resultEffect: -2_911 }),
    ])
    expect(result.completedDispositions?.map((d) => d.kind)).not.toContain('sarskild_loneskatt')
  })

  it('proposes nothing more once its own särskild löneskatt is posted beside a credit, and takes the booked bolagsskatt', async () => {
    // A year without the monthly tax, and a 1 000 kr credit on 7530 (last
    // year's tax corrected, say): the step proposes the year's 5 822 kr.
    const year = [
      ...fullYear(0),
      {
        id: 'credit',
        lines: [
          { account_number: '7530', debit_amount: 0, credit_amount: 1_000 },
          { account_number: '2943', debit_amount: 1_000, credit_amount: 0 },
        ],
      },
    ]
    const first = await buildDispositionsProposal(supabaseWith(year), 'company-1', 'period-1')
    const slp = first.proposals.find((p) => p.kind === 'sarskild_loneskatt')
    expect(slp?.amount).toBe(5_822)

    // The step posts it as a year_end verifikat, and the tax on the result after it.
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(20_600)
    const posted = { id: 'disposition', source_type: 'year_end', lines: slp!.lines }
    const supabase = supabaseWith([...year, posted])
    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    // Not the 1 000 kr the credit would otherwise leave, pending in the tax.
    expect(result.proposals.map((p) => p.kind)).not.toContain('sarskild_loneskatt')
    expect(result.taxBasis?.pending).toEqual([])
    expect(result.completedDispositions).toContainEqual(
      expect.objectContaining({ kind: 'sarskild_loneskatt', status: 'booked', amount: 5_822 }),
    )
    expect(result.completedDispositions).toContainEqual(
      expect.objectContaining({ kind: 'bolagsskatt', status: 'booked', amount: 20_600 }),
    )
    expect(await bookedDispositionCorrections(supabase, 'company-1', 'period-1')).toEqual([])
  })
})
