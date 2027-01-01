/**
 * The bokslutsdispositioner preview (GET, buildDispositionsProposal) and the
 * commit (POST) compute each amount with the same per-kind functions
 * (avsattningDisposition, bolagsskattDisposition): the preview with the
 * proposals before it as pending, the POST after posting them, so the effect
 * has moved from pending into the year's result. This pins that the amount
 * booked for each kind is the amount the preview showed.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/bokslut/tax-provision/bolagsskatt-calculator', () => ({
  // 20,6 % of the taxable base, the shape the real calculator returns.
  calculateBolagsskatt: vi.fn((opts: { resultBeforeTax: number; manualAdjustments: Record<string, number> }) => {
    const m = opts.manualAdjustments
    const base = Math.max(0, Math.floor(
      opts.resultBeforeTax + m.nonDeductibleExpenses - m.nonTaxableIncome - m.deficitCarryforward
      + m.schablonintaktPeriodiseringsfond + m.uppraekningPeriodiseringsfond,
    ))
    const amount = Math.round(base * 0.206)
    return { kind: 'bolagsskatt', label: 'Bolagsskatt', amount, lines: [], warnings: [] }
  }),
  getBookedBolagsskatt: vi.fn(),
}))

import { calculateBolagsskatt } from '@/lib/bokslut/tax-provision/bolagsskatt-calculator'
import {
  ateforingDispositions,
  avsattningDisposition,
  bolagsskattDisposition,
  fondUppraekning,
  type DispositionState,
} from '../dispositions-proposal-builder'
import type { TrialBalanceRow } from '@/types'

function stateWith(overrides: Partial<DispositionState> = {}): DispositionState {
  return {
    fiscalPeriodId: 'period-1',
    fiscalYear: 2025,
    result: { beforeDispositions: 430_000, beforeTax: 430_000 },
    taxAdjustments: { items: [], nonDeductibleExpenses: 12_000, nonTaxableIncome: 2_000, deficitCarryforward: 0 },
    bookedTax: 0,
    existingFonder: [
      { account_number: '2129', cohort_year: 2019, balance: 60_000, opening_balance: 60_000, must_return_this_year: true },
    ],
    buildingTaxAdjustment: 0,
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
    taxYears: [],
    fondMoves: [],
    ...overrides,
  }
}

describe('bokslutsdispositioner: the booked amount is the previewed amount', () => {
  it('for återföring, avsättning and bolagsskatt, committed in the canonical order', async () => {
    const slpAmount = 8_000

    // ---- Preview: nothing posted, earlier proposals pending ----
    const preview = stateWith()
    const ateforing = ateforingDispositions(preview, { schablonintaktRate: 0.025 })
    const ateforingTotal = ateforing.proposals.reduce((sum, p) => sum + p.amount, 0)
    expect(ateforingTotal).toBe(60_000)
    // The 2019 fond was set aside for a beskattningsår that began 2019-01-01:
    // återförd at 104 %, so 4.6d is 2 400 kr, pending like the återföring.
    expect(ateforing.uppraekning.amount).toBe(2_400)
    const previewAvsattning = avsattningDisposition(preview, {
      pendingResultEffect: ateforingTotal - slpAmount,
      schablonintaktAmount: ateforing.schablonintaktAmount,
      uppraekningAmount: ateforing.uppraekning.amount,
    })
    const previewTax = bolagsskattDisposition(preview, {
      pendingResultEffect: ateforingTotal - (previewAvsattning?.amount ?? 0) - slpAmount,
      schablonintaktAmount: ateforing.schablonintaktAmount,
      uppraekningAmount: ateforing.uppraekning.amount,
    })

    // ---- Commit: återföring and SLP posted (their effect is in the result) ----
    const afterAteforingAndSlp = stateWith({
      result: { beforeDispositions: 430_000 - slpAmount, beforeTax: 430_000 + ateforingTotal - slpAmount },
      // The fond is returned: the closing balance is 0, the opening (the
      // schablonintäkt base) is unchanged.
      existingFonder: [
        { account_number: '2129', cohort_year: 2019, balance: 0, opening_balance: 60_000, must_return_this_year: true },
      ],
    })
    // Booked, the återföring is no longer pending; the uppräkning follows it.
    expect(fondUppraekning(afterAteforingAndSlp).amount).toBe(2_400)
    const bookedAvsattning = avsattningDisposition(afterAteforingAndSlp, {
      pendingResultEffect: 0,
      schablonintaktAmount: ateforingDispositions(afterAteforingAndSlp, { schablonintaktRate: 0.025 }).schablonintaktAmount,
      uppraekningAmount: fondUppraekning(afterAteforingAndSlp).amount,
    })
    expect(bookedAvsattning?.amount).toBe(previewAvsattning?.amount)
    expect(bookedAvsattning?.amount).toBeGreaterThan(0)

    // ---- Commit: avsättning posted too, bolagsskatt last ----
    const avsattningAmount = bookedAvsattning!.amount
    const beforeTax = stateWith({
      result: { beforeDispositions: 430_000 - slpAmount, beforeTax: 430_000 + ateforingTotal - slpAmount - avsattningAmount },
      existingFonder: [
        { account_number: '2129', cohort_year: 2019, balance: 0, opening_balance: 60_000, must_return_this_year: true },
        { account_number: '2125', cohort_year: 2025, balance: avsattningAmount, opening_balance: 0, must_return_this_year: false },
      ],
    })
    const bookedTax = bolagsskattDisposition(beforeTax, {
      pendingResultEffect: 0,
      schablonintaktAmount: ateforingDispositions(beforeTax, { schablonintaktRate: 0.025 }).schablonintaktAmount,
      uppraekningAmount: fondUppraekning(beforeTax).amount,
    })
    expect(bookedTax.amount).toBe(previewTax.amount)
    const bases = vi.mocked(calculateBolagsskatt).mock.calls.map(([input]) => input.resultBeforeTax)
    expect(bases[1]).toBe(bases[0])
  })

  it('adds no uppräkning to the tax for a fond moved to another fond account', () => {
    const moved = stateWith({
      existingFonder: [
        { account_number: '2120', cohort_year: 2020, balance: 0, opening_balance: 60_000, must_return_this_year: false },
        { account_number: '2121', cohort_year: 2021, balance: 60_000, opening_balance: 0, must_return_this_year: false },
      ],
    })
    expect(fondUppraekning(moved).amount).toBe(0)
  })

  it('says that a fond proposed as återförd can have another uppräkning when it was moved this year', () => {
    // Set aside for 2020, booked on 2121, moved to 2120 and proposed as återförd from there.
    const returned = new Map([['2120', 60_000]])
    const moved = stateWith({
      existingFonder: [
        { account_number: '2120', cohort_year: 2020, balance: 60_000, opening_balance: 0, must_return_this_year: true },
        { account_number: '2121', cohort_year: 2021, balance: 0, opening_balance: 60_000, must_return_this_year: false },
      ],
      fondMoves: [{ from: '2121', to: '2120', amount: 60_000 }],
    })
    const uppraekning = fondUppraekning(moved, returned)
    expect(uppraekning.amount).toBe(0)
    expect(uppraekning.warnings).toEqual([expect.stringContaining('Det nya kontot ger ett annat belopp, 2400 kr.')])
  })

  const row = (account_number: string, amounts: Partial<TrialBalanceRow>): TrialBalanceRow => ({
    account_number, account_name: account_number, account_class: Number(account_number[0]),
    opening_debit: 0, opening_credit: 0, period_debit: 0, period_credit: 0, closing_debit: 0, closing_credit: 0,
    ...amounts,
  })

  it('says that the uppräkning can be too low when this year\'s avsättning is on the account of a fond that is återförd', () => {
    const setAside = row('8811', { period_debit: 80_000, closing_debit: 80_000 })
    const on2120 = (balance: number, rows: TrialBalanceRow[]) =>
      stateWith({
        result: { beforeDispositions: 430_000, beforeTax: 430_000, rows },
        existingFonder: [
          { account_number: '2120', cohort_year: 2020, balance, opening_balance: 60_000, must_return_this_year: false },
        ],
      })

    const booked = on2120(80_000, [
      row('2120', { opening_credit: 60_000, period_debit: 60_000, period_credit: 80_000, closing_credit: 80_000 }),
      setAside,
      row('8819', { period_credit: 60_000, closing_credit: 60_000 }),
    ])
    const proposed = on2120(140_000, [
      row('2120', { opening_credit: 60_000, period_credit: 80_000, closing_credit: 140_000 }),
      setAside,
    ])
    for (const uppraekning of [fondUppraekning(booked), fondUppraekning(proposed, new Map([['2120', 60_000]]))]) {
      expect(uppraekning.amount).toBe(0)
      expect(uppraekning.warnings).toEqual([expect.stringMatching(/60000 kr.*inte minskat.*på minskningen: 0 kr.*ska den vara 2400 kr/)])
    }
    // Nothing återfört, booked or proposed.
    expect(fondUppraekning(proposed).warnings).toEqual([])
  })

  // A fond at its sexårsgräns goes back with all that its account holds.
  it.each([
    ['the fond was återförd by hand', { period_debit: 60_000, period_credit: 30_000 }, 60_000, 30_000, 30_000],
    ['it was booked net with the avsättning', { period_debit: 30_000 }, 60_000, 30_000, 30_000],
    ['the fond is not återförd yet', { period_credit: 30_000 }, 0, 90_000, 30_000],
    ['nothing was set aside on it', {}, 0, 60_000, null],
    ['an återföring of it was taken back', { period_debit: 60_000, period_credit: 60_000 }, 0, 60_000, null],
  ])('says what a fond that has to go back takes along of this year\'s avsättning: %s', (_name, moved, income, balance, own) => {
    const state = stateWith({
      fiscalYear: 2026,
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      result: {
        beforeDispositions: 430_000,
        beforeTax: 430_000,
        rows: [
          row('2120', { opening_credit: 60_000, closing_credit: balance, ...moved }),
          row('8811', { period_debit: 30_000, closing_debit: 30_000 }),
          row('8819', { period_credit: income, closing_credit: income }),
        ],
      },
      existingFonder: [
        { account_number: '2120', cohort_year: 2020, balance, opening_balance: 60_000, must_return_this_year: true },
      ],
    })
    const { proposals, uppraekning } = ateforingDispositions(state)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({ amount: balance, required: true })
    expect(proposals[0].warnings.slice(1)).toEqual(
      own === null ? [] : [expect.stringMatching(new RegExp(`^Av beloppet kan ${own} kr vara årets avsättning, .*eget konto för årets fond först`))],
    )
    expect(uppraekning).toMatchObject({ amount: 2_400, warnings: [] })
  })

  it('says nothing of the kind when the user takes back this year\'s own fond', () => {
    const state = stateWith({
      result: {
        beforeDispositions: 430_000,
        beforeTax: 430_000,
        rows: [row('2125', { period_credit: 30_000, closing_credit: 30_000 }), row('8811', { period_debit: 30_000, closing_debit: 30_000 })],
      },
      existingFonder: [
        { account_number: '2125', cohort_year: 2025, balance: 30_000, opening_balance: 0, must_return_this_year: false },
      ],
    })
    expect(ateforingDispositions(state, { returns: { 2125: 10_000 } }).proposals).toMatchObject([{ amount: 10_000, warnings: [] }])
  })

  it('leaves the uppräkning to the user when the account of the fond names no year', () => {
    const state = stateWith({
      result: {
        beforeDispositions: 430_000,
        beforeTax: 430_000,
        rows: [
          row('2110', { opening_credit: 60_000, period_debit: 60_000, period_credit: 30_000, closing_credit: 30_000 }),
          row('8811', { period_debit: 30_000, closing_debit: 30_000 }),
          row('8819', { period_credit: 60_000, closing_credit: 60_000 }),
        ],
      },
      existingFonder: [
        { account_number: '2110', cohort_year: null, balance: 30_000, opening_balance: 60_000, must_return_this_year: false },
      ],
    })
    expect(ateforingDispositions(state).uppraekning).toMatchObject({
      amount: 0,
      warnings: [
        expect.stringMatching(/^Periodiseringsfonder på 60000 kr kan ha återförts i år, och konto 2110 saknar avsättningsår/),
        expect.stringMatching(/Räkna på det belopp som har återförts\.$/),
      ],
    })
  })
})
