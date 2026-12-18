/**
 * The year-end step on books whose bolagsskatt for the year is already booked
 * on 8900 or an underkonto of 8910 Skatt som belastar årets resultat (8911),
 * as an SIE import from another system can bring. The result before tax leaves every
 * income-tax account out (INK2S 4.3a adds INK2R 3.25 back), so a tax the
 * "already booked" check does not see is proposed, and booked, a second time.
 * The real result reader, booked-tax reader and bolagsskatt calculator run
 * here; the ledger readers around them are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { TrialBalanceRow } from '@/types'

vi.mock('@/lib/bokslut/framework-for-year', () => ({
  frameworkForYear: vi.fn(async () => 'k2'),
  frameworkOnDate: vi.fn(async () => 'k2'),
}))
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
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

import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { getBookedBolagsskatt } from '../tax-provision/bolagsskatt-calculator'
import { readYearResult } from '../tax-provision/result-before-tax'
import { buildDispositionsProposal } from '../dispositions-proposal-builder'

type Row = Record<string, unknown>

/** A trial balance row with `net` as its closing balance, debit positive. */
function row(account: string, net: number): TrialBalanceRow {
  return {
    account_number: account,
    account_name: account,
    account_class: Number(account[0]),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: Math.max(net, 0),
    period_credit: Math.max(-net, 0),
    closing_debit: Math.max(net, 0),
    closing_credit: Math.max(-net, 0),
  }
}

/** Revenue 500 000 kr and costs 100 000 kr; the tax on its 400 000 kr is 82 400 kr. */
function ledgerWithTaxOn(account: string | null, tax = 82_400): void {
  const rows = [row('3001', -500_000), row('5010', 100_000), row('1930', 400_000)]
  if (account) rows.push(row(account, tax), row('2512', -tax))
  vi.mocked(generateTrialBalance).mockResolvedValue({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true } as never)
}

/** Supabase over the tables the proposal reads besides the trial balance. */
function supabase(): SupabaseClient {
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
    journal_entries: [],
    journal_entry_lines: [],
  }
  const from = (table: string) => {
    if (!(table in tables)) throw new Error(`Unexpected table: ${table}`)
    let rows = [...tables[table]]
    const builder = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        rows = rows.filter((r) => r[column] === value)
        return builder
      },
      in: (column: string, values: unknown[]) => {
        rows = rows.filter((r) => values.includes(r[column]))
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
})

describe('year-end step: the year\'s bolagsskatt booked on 8900 or an underkonto of 8910', () => {
  it('reads tax on 8900, 8910 and its underkonton as booked, and leaves it out of the result before tax', async () => {
    for (const account of ['8900', '8910', '8911', '8919']) {
      ledgerWithTaxOn(account)
      expect((await readYearResult(supabase(), 'company-1', 'period-1')).beforeTax).toBe(400_000)
      expect(await getBookedBolagsskatt(supabase(), 'company-1', 'period-1')).toBe(82_400)
    }
  })

  it('sums the tax booked across 8910 and an underkonto', async () => {
    const rows = [row('3001', -500_000), row('5010', 100_000), row('8910', 50_000), row('8911', 32_400), row('2512', -82_400)]
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true } as never)

    expect(await getBookedBolagsskatt(supabase(), 'company-1', 'period-1')).toBe(82_400)
  })

  it.each(['8900', '8911'])('proposes no second bolagsskatt when the tax is on %s, and shows the booked one', async (account) => {
    ledgerWithTaxOn(account)

    const result = await buildDispositionsProposal(supabase(), 'company-1', 'period-1', {
      skip: ['periodiseringsfond_avsattning'],
    })

    expect(result.proposals.map((p) => p.kind)).not.toContain('bolagsskatt')
    expect(result.completedDispositions).toContainEqual(
      expect.objectContaining({ kind: 'bolagsskatt', status: 'booked', amount: 82_400 }),
    )
  })

  it('proposes the tax when a booking on 8910 is reversed on an underkonto', async () => {
    // 8910 D 82 400 and 8911 C 82 400: nothing is booked as the year's tax.
    const rows = [row('3001', -500_000), row('5010', 100_000), row('1930', 400_000), row('8910', 82_400), row('8911', -82_400)]
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true } as never)

    expect(await getBookedBolagsskatt(supabase(), 'company-1', 'period-1')).toBe(0)
    const result = await buildDispositionsProposal(supabase(), 'company-1', 'period-1', {
      skip: ['periodiseringsfond_avsattning'],
    })
    expect(result.proposals.find((p) => p.kind === 'bolagsskatt')?.amount).toBe(82_400)
  })

  it('still proposes the year\'s tax when only an earlier year\'s, a refunded or a deferred tax is booked', async () => {
    for (const account of ['8920', '8930', '8940']) {
      ledgerWithTaxOn(account, 5_000)
      expect(await getBookedBolagsskatt(supabase(), 'company-1', 'period-1')).toBe(0)

      const result = await buildDispositionsProposal(supabase(), 'company-1', 'period-1', {
        skip: ['periodiseringsfond_avsattning'],
      })

      const tax = result.proposals.find((p) => p.kind === 'bolagsskatt')
      expect(tax?.amount).toBe(82_400)
      expect(tax?.lines.map((l) => l.account_number)).toEqual(['8910', '2512'])
    }
  })
})
