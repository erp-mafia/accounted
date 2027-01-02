/**
 * buildDispositionsProposal: the shared core of GET /bokslutsdispositioner
 * and the MCP preview tool. These tests pin the schablonintäkt rate
 * behaviour that broke every pre-2025 bokslut in production: the SLR table
 * only had 2025/2026, and the builder consulted it unconditionally, so a
 * räkenskapsår 2024 AB with no periodiseringsfonder at all got a generic 500
 * at step 3 of the wizard.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExistingFond } from '../reserves/periodiseringsfond-service'

// These cases are K2 years: the year's framework (the per-year resolver) is K2.
vi.mock('@/lib/bokslut/framework-for-year', () => ({
  frameworkForYear: vi.fn(async () => 'k2'),
  frameworkOnDate: vi.fn(async () => 'k2'),
}))
vi.mock('@/lib/reports/income-statement', () => ({
  generateIncomeStatement: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/bokslut-tax-voucher', () => ({ bokslutTaxVoucher: vi.fn(), bokslutAvsattningVoucher: vi.fn() }))
vi.mock('@/lib/bokslut/tax-provision/bolagsskatt-calculator', () => ({
  calculateBolagsskatt: vi.fn(),
  getBookedBolagsskatt: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/result-before-tax', () => ({
  readYearResult: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/tax-adjustment-service', () => ({
  // INK2S 4.9 (lib/bokslut/assets/building-tax-service): no buildings here.
  loadBuildingTaxAdjustment: vi.fn(async () => ({ net: 0, lines: [], warnings: [] })),
  loadTaxAdjustmentSnapshot: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/sarskild-loneskatt-calculator', () => ({
  assessSarskildLoneskatt: vi.fn(),
}))
vi.mock('@/lib/bokslut/reserves/overavskrivningar-calculator', () => ({
  calculateOveravskrivningar: vi.fn(),
}))
vi.mock('@/lib/reports/ink2/prior-year-deficit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/ink2/prior-year-deficit')>()),
  priorYearDeficit: vi.fn(async () => null),
}))
vi.mock('@/lib/bokslut/reserves/periodiseringsfond-service', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/lib/bokslut/reserves/periodiseringsfond-service')
  >()
  return { ...actual, listExistingPeriodiseringsfonder: vi.fn() }
})

import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { bokslutTaxVoucher } from '@/lib/bokslut/tax-provision/bokslut-tax-voucher'
import { calculateBolagsskatt, getBookedBolagsskatt } from '@/lib/bokslut/tax-provision/bolagsskatt-calculator'
import { readYearResult } from '@/lib/bokslut/tax-provision/result-before-tax'
import { loadBuildingTaxAdjustment, loadTaxAdjustmentSnapshot } from '@/lib/bokslut/tax-provision/tax-adjustment-service'
import { buildingTaxAdjustment } from '@/lib/bokslut/assets/building-tax'
import { assessSarskildLoneskatt } from '@/lib/bokslut/tax-provision/sarskild-loneskatt-calculator'
import { calculateOveravskrivningar } from '@/lib/bokslut/reserves/overavskrivningar-calculator'
import {
  listExistingPeriodiseringsfonder,
  SchablonintaktRateNotConfiguredError,
} from '@/lib/bokslut/reserves/periodiseringsfond-service'
import { priorYearDeficit } from '@/lib/reports/ink2/prior-year-deficit'
import { computePeriodiseringsfondSchablonintakt } from '@/lib/reports/ink2/schablonintakt'
import {
  avsattningAboveCap,
  avsattningDisposition,
  bolagsskattDisposition,
  bookedDispositionCorrections,
  buildDispositionsProposal,
  dividendConfirmationWarning,
  fondSchablonintakt,
  type DispositionState,
} from '../dispositions-proposal-builder'
import type { TaxAdjustmentItem, TaxAdjustmentSnapshot } from '../types'
import type { Asset, TrialBalanceRow } from '@/types'

function supabaseFor(period: { period_start: string; period_end: string; is_closed?: boolean }, entityType = 'aktiebolag') {
  const periodBuilder = {
    select: vi.fn(),
    eq: vi.fn(),
    single: vi.fn().mockResolvedValue({
      data: {
        id: 'period-1',
        name: `Räkenskapsår ${period.period_end.slice(0, 4)}`,
        period_start: period.period_start,
        period_end: period.period_end,
        is_closed: period.is_closed ?? false,
        opening_balance_entry_id: null,
      },
      error: null,
    }),
  }
  periodBuilder.select.mockReturnValue(periodBuilder)
  periodBuilder.eq.mockReturnValue(periodBuilder)
  const settingsBuilder = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { entity_type: entityType }, error: null }),
  }
  settingsBuilder.select.mockReturnValue(settingsBuilder)
  settingsBuilder.eq.mockReturnValue(settingsBuilder)
  // No INK2 inputs saved: no gåva, no share sale answers.
  const inputsBuilder = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }
  inputsBuilder.select.mockReturnValue(inputsBuilder)
  inputsBuilder.eq.mockReturnValue(inputsBuilder)
  return {
    // companies is the canonical fallback resolveCompanyEntityType reads
    // when the settings hint is not a known form; it answers the same.
    from: vi.fn((table: string) => {
      if (table === 'ink2_declaration_inputs') return inputsBuilder
      return table === 'company_settings' || table === 'companies' ? settingsBuilder : periodBuilder
    }),
  } as unknown as SupabaseClient
}

const fond2120 = (opening_balance: number): ExistingFond => ({
  account_number: '2120',
  cohort_year: 2020,
  balance: opening_balance,
  opening_balance,
  must_return_this_year: false,
})

const bolagsskattProposal = {
  kind: 'bolagsskatt' as const,
  label: 'Bolagsskatt 20,6 %',
  description: 'Skatt på årets skattemässiga resultat.',
  amount: 20_600,
  lines: [
    { account_number: '8910', debit_amount: 20_600, credit_amount: 0 },
    { account_number: '2512', debit_amount: 0, credit_amount: 20_600 },
  ],
  warnings: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(generateIncomeStatement).mockResolvedValue({
    net_result: 100_000,
  } as Awaited<ReturnType<typeof generateIncomeStatement>>)
  vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 100_000, beforeTax: 100_000 })
  vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
    items: [],
    nonDeductibleExpenses: 0,
    nonTaxableIncome: 0,
    deficitCarryforward: 0,
  })
  vi.mocked(getBookedBolagsskatt).mockResolvedValue(0)
  vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([])
  vi.mocked(calculateOveravskrivningar).mockResolvedValue({
    status: 'not_applicable',
    proposal: null,
    currentReserve: 0,
    currentPeriodChange: 0,
    targetReserve: 0,
    maximumSignedChange: 0,
  })
  vi.mocked(assessSarskildLoneskatt).mockResolvedValue({ proposal: null, completed: null })
  vi.mocked(calculateBolagsskatt).mockReturnValue(bolagsskattProposal)
})

describe('buildDispositionsProposal: the prior-year deficit reminder (INK2S 4.14 a)', () => {
  const lastYear = { fiscalPeriodName: 'Räkenskapsår 2025', deficit: 84_000 }
  const reminded = (warnings: readonly string[] | undefined) => (warnings ?? []).some((w) => w.includes('underskott på 84000 kr'))
  const snapshot = (lossRegister?: TaxAdjustmentSnapshot['lossRegister']): TaxAdjustmentSnapshot => ({
    items: [],
    nonDeductibleExpenses: 0,
    nonTaxableIncome: 0,
    deficitCarryforward: 0,
    ...(lossRegister ? { lossRegister } : {}),
  })

  it('reminds when 4.14 a is empty, with the register switched off or switched on without a row for the year', async () => {
    vi.mocked(priorYearDeficit).mockResolvedValue(lastYear)
    const supabase = supabaseFor({ period_start: '2026-01-01', period_end: '2026-12-31' })
    for (const taxAdjustments of [snapshot(), snapshot({ row: null, overridden: false })]) {
      vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(taxAdjustments)
      const proposal = await buildDispositionsProposal(supabase, 'company-1', 'period-1')
      expect(reminded((proposal as { warnings?: string[] }).warnings)).toBe(true)
    }
  })

  it('says that last year was not checked when it could not be read', async () => {
    vi.mocked(priorYearDeficit).mockResolvedValueOnce('unread')
    const proposal = await buildDispositionsProposal(supabaseFor({ period_start: '2026-01-01', period_end: '2026-12-31' }), 'company-1', 'period-1')
    expect((proposal as { warnings?: string[] }).warnings).toContainEqual(expect.stringMatching(/^Kunde inte kontrolleras: .*punkt 4\.14a/))
  })

  it('stays quiet when the register has a row for the year', async () => {
    vi.mocked(priorYearDeficit).mockResolvedValue(lastYear)
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(
      snapshot({
        row: { taxLossCarryforwardId: 'tlc-1', broughtForward: 0, amountBlockReduction: 0, groupBlockReduction: 0, deductible: 0, source: 'manual' },
        overridden: false,
      }),
    )
    const proposal = await buildDispositionsProposal(supabaseFor({ period_start: '2026-01-01', period_end: '2026-12-31' }), 'company-1', 'period-1')
    expect(reminded((proposal as { warnings?: string[] }).warnings)).toBe(false)
    expect(priorYearDeficit).not.toHaveBeenCalled()
  })
})

describe('buildDispositionsProposal: schablonintäkt rate resolution', () => {
  it('builds the FY2024 proposal for an AB without periodiseringsfonder (the reported case)', async () => {
    const supabase = supabaseFor({ period_start: '2024-01-01', period_end: '2024-12-31' })

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.entityType).toBe('aktiebolag')
    expect(result.proposals.map((p) => p.kind)).toContain('bolagsskatt')
    // Inga fonder: no schablonintäkt reaches the tax base.
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenCalledWith(
      expect.objectContaining({
        manualAdjustments: expect.objectContaining({ schablonintaktPeriodiseringsfond: 0 }),
      }),
    )
  })

  it('builds the same juridisk-person proposal for an ekonomisk förening (IL 65 kap. 10 §)', async () => {
    const supabase = supabaseFor(
      { period_start: '2024-01-01', period_end: '2024-12-31' },
      'ekonomisk_forening',
    )

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.entityType).toBe('ekonomisk_forening')
    expect(result.proposals.map((p) => p.kind)).toContain('bolagsskatt')
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenCalled()
  })

  it('returns no dispositions for an ideell förening (INK3, income mostly tax-exempt under IL 7 kap.)', async () => {
    const supabase = supabaseFor(
      { period_start: '2024-01-01', period_end: '2024-12-31' },
      'ideell_forening',
    )

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.entityType).toBe('ideell_forening')
    expect(result.proposals).toEqual([])
    expect(vi.mocked(calculateBolagsskatt)).not.toHaveBeenCalled()
  })

  it('does not consult the SLR table for a no-fond company even on an unmapped closing year', async () => {
    const supabase = supabaseFor({ period_start: '2019-01-01', period_end: '2019-12-31' })

    await expect(
      buildDispositionsProposal(supabase, 'company-1', 'period-1'),
    ).resolves.toMatchObject({ entityType: 'aktiebolag' })
  })

  it('folds the closing-year SLR into the tax base when fonder carried an opening balance', async () => {
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([fond2120(100_000)])
    const supabase = supabaseFor({ period_start: '2024-01-01', period_end: '2024-12-31' })

    await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    // 100 000 × 2.62 % (SLR 2023-11-30) = 2 620 kr schablonintäkt, INK2S 4.6a.
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenCalledWith(
      expect.objectContaining({
        manualAdjustments: expect.objectContaining({ schablonintaktPeriodiseringsfond: 2_620 }),
      }),
    )
  })

  it('counts a fond on an account without a year (2110) and says the six-year limit is unchecked', async () => {
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([
      { ...fond2120(100_000), account_number: '2110', cohort_year: null },
    ])
    const supabase = supabaseFor({ period_start: '2024-01-01', period_end: '2024-12-31' })

    const proposal = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenCalledWith(
      expect.objectContaining({
        manualAdjustments: expect.objectContaining({ schablonintaktPeriodiseringsfond: 2_620 }),
      }),
    )
    expect(proposal.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('konto 2110 saknar avsättningsår')]),
    )
    expect(proposal.proposals.some((p) => p.kind === 'periodiseringsfond_ateforing')).toBe(false)
  })

  it('fails closed with the typed registry error when fonder exist and the year is unmapped', async () => {
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([fond2120(100_000)])
    const supabase = supabaseFor({ period_start: '2019-01-01', period_end: '2019-12-31' })

    await expect(
      buildDispositionsProposal(supabase, 'company-1', 'period-1'),
    ).rejects.toBeInstanceOf(SchablonintaktRateNotConfiguredError)
  })
})

describe('buildDispositionsProposal: the schablonintäkt of a räkenskapsår that is not twelve months', () => {
  // IL 30 kap. 6 a § andra stycket: "Om beskattningsåret är längre eller
  // kortare än tolv månader, ska schablonintäkten justeras i motsvarande mån."
  // The judge is INK2S 4.6a for the same fonder and year: the tax the bokslut
  // books rests on the figure the declaration files.
  const fond2125 = (opening: number): ExistingFond => ({ ...fond2120(opening), account_number: '2125', cohort_year: 2025 })
  const declared = (opening: number, start: string, end: string) => {
    const row = {
      account_number: '2125',
      account_name: 'Periodiseringsfond 2025',
      account_class: 2,
      opening_debit: 0,
      opening_credit: opening,
      period_debit: 0,
      period_credit: 0,
      closing_debit: 0,
      closing_credit: opening,
    } as TrialBalanceRow
    return computePeriodiseringsfondSchablonintakt([row], start, end)
  }
  const schablonintaktInEveryTaxBase = () =>
    vi.mocked(calculateBolagsskatt).mock.calls.map(([input]) => input.manualAdjustments?.schablonintaktPeriodiseringsfond)

  it.each([
    // 100 000 kr x 2,55 % (SLR 2025-11-30, a year ending in 2026) x months / 12.
    ['an 18-month year', '2025-07-01', '2026-12-31', 100_000, 3_825],
    ['a 6-month year', '2026-07-01', '2026-12-31', 100_000, 1_275],
    ['a brutet twelve-month year', '2025-07-01', '2026-06-30', 100_000, 2_550],
    // 99 999 kr x 2,55 % = 2 549,97 kr: whole kronor with the öre dropped, as filed.
    ['a calendar year whose amount has öre', '2026-01-01', '2026-12-31', 99_999, 2_549],
  ])('puts the declared INK2S 4.6a in the tax and in the avsättning cap for %s', async (_name, start, end, opening, expected) => {
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([fond2125(opening)])

    const proposal = await buildDispositionsProposal(supabaseFor({ period_start: start, period_end: end }), 'company-1', 'period-1')

    expect(declared(opening, start, end).amount).toBe(expected)
    expect(new Set(schablonintaktInEveryTaxBase())).toEqual(new Set([expected]))
    // The cap is 25 % of the överskott the schablonintäkt is part of (IL 30 kap. 5 §).
    expect(proposal.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')?.amount)
      .toBe(Math.floor((100_000 + expected) * 0.25))
  })

  it('says the amount was adjusted for the length of the year, as the declaration does', async () => {
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([fond2125(100_000)])

    const long = await buildDispositionsProposal(supabaseFor({ period_start: '2025-07-01', period_end: '2026-12-31' }), 'company-1', 'period-1')
    expect(long.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/18 månader \(18\/12 av helårsbeloppet\)/)]))

    const twelve = await buildDispositionsProposal(supabaseFor({ period_start: '2025-07-01', period_end: '2026-06-30' }), 'company-1', 'period-1')
    expect((twelve.warnings ?? []).join(' ')).not.toMatch(/helårsbeloppet/)
  })

  it('leaves the schablonintäkt out with a warning, as the declaration does, for a year that does not start on the first of a month', async () => {
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([fond2125(100_000)])

    const proposal = await buildDispositionsProposal(supabaseFor({ period_start: '2026-01-15', period_end: '2026-12-31' }), 'company-1', 'period-1')

    expect(declared(100_000, '2026-01-15', '2026-12-31').amount).toBe(0)
    expect(new Set(schablonintaktInEveryTaxBase())).toEqual(new Set([0]))
    expect(proposal.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/första dagen i en månad/)]))
  })
})

describe('fondSchablonintakt: the base is the fonder at the start of the year (IL 30 kap. 6 a §)', () => {
  it('counts a fond held all year and one återförd during it, never one avsatt in this bokslut', () => {
    const state = {
      fiscalYear: 2025,
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
      existingFonder: [
        // Avsatt in this bokslut: opening 0, no schablonintäkt.
        { account_number: '2125', cohort_year: 2025, balance: 200_000, opening_balance: 0, must_return_this_year: false },
        // Held all year.
        { account_number: '2123', cohort_year: 2023, balance: 100_000, opening_balance: 100_000, must_return_this_year: false },
        // Fully återförd during the year: the schablonintäkt is still due.
        { account_number: '2120', cohort_year: 2020, balance: 0, opening_balance: 50_000, must_return_this_year: true },
      ],
    } as DispositionState

    // (100 000 + 50 000) x 3 %, a rate passed with the request.
    expect(fondSchablonintakt(state, 0.03)).toEqual({ amount: 4_500, warnings: [] })
  })

  it('adjusts a rate passed with the request for the length of the year too', () => {
    const state = {
      fiscalYear: 2026,
      periodStart: '2025-07-01',
      periodEnd: '2026-12-31',
      existingFonder: [fond2120(100_000)],
    } as DispositionState

    // 100 000 x 3 % x 18 / 12.
    expect(fondSchablonintakt(state, 0.03).amount).toBe(4_500)
  })

  it('leaves the schablonintäkt out with a warning for a year that started before 2019, as the declaration does', () => {
    const state = {
      fiscalYear: 2020,
      periodStart: '2018-12-01',
      periodEnd: '2020-05-31',
      existingFonder: [fond2120(100_000)],
    } as DispositionState

    const result = fondSchablonintakt(state)
    expect(result.amount).toBe(0)
    expect(result.warnings.join(' ')).toMatch(/före 2019/)
  })
})

describe('buildDispositionsProposal: forms without corporate tax dispositions', () => {
  // The gate is the profile capability, not the form name: a förening used
  // to fall into the same branch as an enskild firma only by accident of
  // `!== 'aktiebolag'`, and the wizard then showed it the NE-bilaga section.
  it.each(['enskild_firma', 'ideell_forening'] as const)(
    'returns no proposals and computes no bolagsskatt for %s',
    async (entityType) => {
      const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' }, entityType)

      const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

      expect(result.entityType).toBe(entityType)
      expect(result.proposals).toEqual([])
      expect(result.netResultBefore).toBe(100_000)
      expect(result.taxAdjustments).toBeUndefined()
      expect(vi.mocked(calculateBolagsskatt)).not.toHaveBeenCalled()
      expect(vi.mocked(calculateOveravskrivningar)).not.toHaveBeenCalled()
    },
  )

  it('refuses a form the registry does not know instead of defaulting it', async () => {
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' }, 'handelsbolag')

    await expect(buildDispositionsProposal(supabase, 'company-1', 'period-1')).rejects.toThrow(
      /Unknown company entity_type/,
    )
  })
})

describe('buildDispositionsProposal: the result the declaration reads', () => {
  it('shows the year before dispositions and rests the cap and the tax on the year before tax', async () => {
    // readYearResult: 120 000 before dispositions, 15 000 of återföring booked.
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 120_000, beforeTax: 135_000 })
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' })

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.netResultBefore).toBe(120_000)
    // The periodiseringsfond cap is 25 % of the base, and the bolagsskatt
    // base is the same result after the avsättning.
    const avsattning = result.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')
    expect(avsattning?.amount).toBe(33_750)
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenCalledWith(
      expect.objectContaining({ resultBeforeTax: 135_000 - 33_750 }),
    )
  })

  it('warns when the booked tax no longer matches the base, a stock count booked after it', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 60_000, beforeTax: 60_000 })
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(20_600)
    vi.mocked(calculateBolagsskatt).mockReturnValue({ ...bolagsskattProposal, amount: 12_360 })
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' })

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.completedDispositions).toEqual([
      expect.objectContaining({ kind: 'bolagsskatt', amount: 20_600, status: 'needs_correction' }),
    ])
    expect(result.completedDispositions?.[0]).not.toHaveProperty('reversibleVoucher')
  })

  it("offers the step's own tax voucher for storno when the tax no longer matches, and only then", async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 60_000, beforeTax: 60_000 })
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(20_600)
    vi.mocked(calculateBolagsskatt).mockReturnValue({ ...bolagsskattProposal, amount: 12_360 })
    vi.mocked(bokslutTaxVoucher).mockResolvedValue({ id: 'tax-1', voucher: 'I4', date: '2025-12-31' })
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' })

    const changed = await buildDispositionsProposal(supabase, 'company-1', 'period-1')
    expect(bokslutTaxVoucher).toHaveBeenCalledWith(supabase, 'company-1', 'period-1', 20_600)
    expect(changed.completedDispositions).toEqual([
      expect.objectContaining({
        status: 'needs_correction',
        reversibleVoucher: { id: 'tax-1', voucher: 'I4', date: '2025-12-31' },
      }),
    ])

    vi.mocked(bokslutTaxVoucher).mockClear()
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(12_360)
    const matching = await buildDispositionsProposal(supabase, 'company-1', 'period-1')
    expect(matching.completedDispositions?.[0]).not.toHaveProperty('reversibleVoucher')
    expect(bokslutTaxVoucher).not.toHaveBeenCalled()
  })

  it('hands the same verdict to a caller that closes the year without the wizard', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 60_000, beforeTax: 60_000 })
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(20_600)
    vi.mocked(calculateBolagsskatt).mockReturnValue({ ...bolagsskattProposal, amount: 12_360 })
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' })

    const corrections = await bookedDispositionCorrections(supabase, 'company-1', 'period-1')

    expect(corrections).toHaveLength(1)
    expect(corrections[0]).toMatch(/^Bokförd skatt är 20\s600\skr/)

    vi.mocked(getBookedBolagsskatt).mockResolvedValue(12_360)
    expect(await bookedDispositionCorrections(supabase, 'company-1', 'period-1')).toEqual([])
  })

  it('takes the tax the bokslut booked before the öre were dropped as booked, and nothing above it', async () => {
    // 90 460 x 20,6 % = 18 634,76: the tax is 18 634 kr, the bokslut booked 18 635 kr before.
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 90_460, beforeTax: 90_460 })
    vi.mocked(calculateBolagsskatt).mockReturnValue({
      ...bolagsskattProposal,
      amount: 18_634,
      computation: { taxableResult: 90_460, taxableResultClamped: 90_460, taxAmount: 18_634 },
    })
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' })

    vi.mocked(getBookedBolagsskatt).mockResolvedValue(18_635)
    const asBooked = await buildDispositionsProposal(supabase, 'company-1', 'period-1')
    expect(asBooked.completedDispositions).toEqual([
      expect.objectContaining({ kind: 'bolagsskatt', amount: 18_635, status: 'booked', warnings: [] }),
    ])
    expect(await bookedDispositionCorrections(supabase, 'company-1', 'period-1')).toEqual([])

    vi.mocked(getBookedBolagsskatt).mockResolvedValue(18_636)
    const above = await buildDispositionsProposal(supabase, 'company-1', 'period-1')
    expect(above.completedDispositions).toEqual([
      expect.objectContaining({ kind: 'bolagsskatt', amount: 18_636, status: 'needs_correction' }),
    ])
  })
})

/**
 * crm#1688 (accounted#180): a first AB year with a small profit, where the
 * proposed maximum överavskrivning turns the result into a loss. The preview's
 * bolagsskatt was 0 kr with nothing on screen saying why, a hand-booked tax
 * was "wrong" against proposals not booked yet, and skipping the överavskrivning
 * left no bolagsskatt card to book the tax with.
 */
describe('buildDispositionsProposal: a 0 kr bolagsskatt the proposals cause', () => {
  const overavskrivning = {
    kind: 'overavskrivningar' as const,
    label: 'Förändring av överavskrivningar',
    description: 'Överavskrivning enligt 30-regeln.',
    amount: 10_959,
    signedAmount: 10_959,
    lines: [],
    warnings: [],
  }

  beforeEach(async () => {
    const actual = await vi.importActual<
      typeof import('@/lib/bokslut/tax-provision/bolagsskatt-calculator')
    >('@/lib/bokslut/tax-provision/bolagsskatt-calculator')
    vi.mocked(calculateBolagsskatt).mockImplementation(actual.calculateBolagsskatt)
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 9_112.36, beforeTax: 9_112.36 })
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      items: [],
      nonDeductibleExpenses: 480,
      nonTaxableIncome: 0,
      deficitCarryforward: 0,
    })
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'ready',
      proposal: overavskrivning,
      currentReserve: 0,
      currentPeriodChange: 0,
      targetReserve: 10_959,
      maximumSignedChange: 10_959,
    })
  })

  const period = { period_start: '2025-06-24', period_end: '2026-06-30' }

  it('names the proposal that zeroes the tax, and the tax on the ledger as it stands', async () => {
    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    expect(result.taxBasis).toEqual({
      bookedResultBeforeTax: 9_112.36,
      pending: [{ kind: 'overavskrivningar', label: 'Förändring av överavskrivningar', resultEffect: -10_959 }],
      taxWithProposals: 0,
      // floor10(9 112,36 + 480) = 9 590; 9 590 x 20,6 % = 1 975,54, öre dropped.
      taxAsBooked: 1_975,
      // The one proposal that takes the 1 975 kr to 0 kr, and what it takes off the result.
      zeroedBy: [{ kind: 'overavskrivningar', label: 'Förändring av överavskrivningar', resultEffect: -10_959 }],
    })
  })

  it('names every proposal that lowers the result, never an återföring that raises it', async () => {
    // A mandatory återföring (+1 000) and an SLP (-500) beside the överavskrivning.
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([
      { ...fond2120(1_000), must_return_this_year: true },
    ])
    vi.mocked(assessSarskildLoneskatt).mockResolvedValue({
      proposal: {
        kind: 'sarskild_loneskatt',
        label: 'Särskild löneskatt',
        description: 'Särskild löneskatt på pensionskostnader.',
        amount: 500,
        lines: [],
        warnings: [],
      },
      completed: null,
    })

    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    expect(result.taxBasis?.pending.map((p) => p.kind)).toEqual([
      'periodiseringsfond_ateforing',
      'overavskrivningar',
      'sarskild_loneskatt',
    ])
    expect(result.taxBasis?.taxWithProposals).toBe(0)
    expect(result.taxBasis?.zeroedBy).toEqual([
      { kind: 'overavskrivningar', label: 'Förändring av överavskrivningar', resultEffect: -10_959 },
      { kind: 'sarskild_loneskatt', label: 'Särskild löneskatt', resultEffect: -500 },
    ])
    const tax = result.proposals.find((p) => p.kind === 'bolagsskatt')
    // formatCurrency spaces are non-breaking: \s matches them.
    expect(tax?.description).toMatch(
      /Förändring av överavskrivningar \(-10\s959\skr\), Särskild löneskatt \(-500\skr\)/,
    )
    expect(tax?.description).not.toContain('Återföring')
    // The mandatory återföring is pending, so the ledger's tax is not what
    // skipping the överavskrivning gives: no figure, but the överavskrivning
    // can still be skipped.
    expect(tax?.description).not.toContain('Utan dem')
    expect(tax?.description).toContain('avmarkera dem')
  })

  it('offers no skip when only a tax owed (SLP) zeroes it', async () => {
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'not_applicable',
      proposal: null,
      currentReserve: 0,
      currentPeriodChange: 0,
      targetReserve: 0,
      maximumSignedChange: 0,
    })
    vi.mocked(assessSarskildLoneskatt).mockResolvedValue({
      proposal: {
        kind: 'sarskild_loneskatt',
        label: 'Särskild löneskatt',
        description: 'Särskild löneskatt på pensionskostnader.',
        amount: 9_600,
        lines: [],
        warnings: [],
      },
      completed: null,
    })

    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    expect(result.taxBasis?.zeroedBy.map((p) => p.kind)).toEqual(['sarskild_loneskatt'])
    const tax = result.proposals.find((p) => p.kind === 'bolagsskatt')
    expect(tax?.description).toMatch(/Särskild löneskatt \(-9\s600\skr\)/)
    expect(tax?.description).not.toContain('Utan dem')
    expect(tax?.description).not.toContain('avmarkera')
  })

  it('still offers the bolagsskatt card, so skipping the överavskrivning books the tax', async () => {
    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    const tax = result.proposals.find((p) => p.kind === 'bolagsskatt')
    expect(tax?.amount).toBe(0)
    expect(tax?.description).toContain('Förändring av överavskrivningar (-10 959 kr)')
    // The tax the ledger carries without it: the amount the 0 kr hides.
    expect(tax?.description).toMatch(/Utan dem blir skatten 1\s975\skr\./)
    expect(tax?.description).toContain('avmarkera dem')
    expect(tax?.description).not.toMatch(/[\u2013\u2014]/)
    // The tax math is unchanged: the card's computation is the preview's.
    expect(tax?.computation).toEqual(expect.objectContaining({ taxAmount: 0 }))
  })

  it('explains a hand-booked tax with both figures and the way out', async () => {
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(2_431)

    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    expect(result.proposals.find((p) => p.kind === 'bolagsskatt')).toBeUndefined()
    const [booked] = result.completedDispositions ?? []
    expect(booked).toEqual(expect.objectContaining({ kind: 'bolagsskatt', status: 'needs_correction' }))
    const warning = booked.warnings[0]
    expect(warning).toContain('Bokförd skatt är 2 431 kr')
    expect(warning).toContain('skatten blir 0 kr om de föreslagna dispositionerna bokförs')
    expect(warning).toContain('Förändring av överavskrivningar (-10 959 kr)')
    expect(warning).toContain('Utan dem blir skatten 1 975 kr')
    expect(warning).toContain('Storna verifikationen med den bokförda skatten')
    expect(warning).not.toMatch(/[–—]/)
  })

  it('offers no bolagsskatt card in a loss year, where nothing carries tax', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: -5_000, beforeTax: -5_000 })

    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    expect(result.proposals.find((p) => p.kind === 'bolagsskatt')).toBeUndefined()
    expect(result.taxBasis?.taxAsBooked).toBe(0)
    // The ledger carries no tax, so no proposal is what zeroes it.
    expect(result.taxBasis?.zeroedBy).toEqual([])
  })

  it('keeps the plain bolagsskatt card when the tax stays above 0 kr', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 100_000, beforeTax: 100_000 })

    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    const tax = result.proposals.find((p) => p.kind === 'bolagsskatt')
    expect(tax?.amount).toBeGreaterThan(0)
    expect(tax?.description).not.toContain('avmarkera')
    // Lowered, not zeroed: the pending list still carries the överavskrivning.
    expect(result.taxBasis?.pending.map((p) => p.kind)).toContain('overavskrivningar')
    expect(result.taxBasis?.zeroedBy).toEqual([])
  })
})

/**
 * The user's choices on the cards before bolagsskatt: skipping the
 * avsättning, or typing another amount, must move the previewed tax to the
 * one the POST books. The judge is the POST path itself: the same builder run
 * on the ledger after the chosen avsättning is booked previews the tax the
 * POST books then (nothing pending), and it must equal the tax the choice
 * previewed before.
 */
describe('buildDispositionsProposal: the tax follows the choices on the cards', () => {
  const period = { period_start: '2025-01-01', period_end: '2025-12-31' }
  const slpProposal = {
    kind: 'sarskild_loneskatt' as const,
    label: 'Särskild löneskatt',
    description: 'Särskild löneskatt på pensionskostnader.',
    amount: 5_000,
    lines: [],
    warnings: [],
  }

  beforeEach(async () => {
    const actual = await vi.importActual<
      typeof import('@/lib/bokslut/tax-provision/bolagsskatt-calculator')
    >('@/lib/bokslut/tax-provision/bolagsskatt-calculator')
    vi.mocked(calculateBolagsskatt).mockImplementation(actual.calculateBolagsskatt)
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 100_000, beforeTax: 100_000 })
  })

  /** The ledger once the avsättning is booked: the cost on 8811 in the result. */
  function avsattningBooked(amount: number) {
    vi.mocked(readYearResult).mockResolvedValue({
      beforeDispositions: 100_000,
      beforeTax: 100_000 - amount,
      rows: [{ account_number: '8811', closing_debit: amount, closing_credit: 0 } as TrialBalanceRow],
    })
  }

  const taxOf = (result: Awaited<ReturnType<typeof buildDispositionsProposal>>) =>
    result.proposals.find((p) => p.kind === 'bolagsskatt')?.amount

  it('previews the tax with the full avsättning when nothing is chosen, as before', async () => {
    const result = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    expect(result.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')?.amount).toBe(25_000)
    // 20,6 % of 75 000.
    expect(taxOf(result)).toBe(15_450)
  })

  it('previews the tax without the avsättning when it is skipped, the tax the POST books', async () => {
    const preview = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', {
      skip: ['periodiseringsfond_avsattning'],
    })

    expect(taxOf(preview)).toBe(20_600)
    expect(preview.taxBasis?.pending).toEqual([])
    expect(preview.taxBasis?.taxWithProposals).toBe(preview.taxBasis?.taxAsBooked)
    // The card stays as proposed, so ticking it again needs no reload.
    expect(preview.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')?.amount).toBe(25_000)
  })

  it('previews the tax on a typed avsättning, the tax the POST books after it', async () => {
    const preview = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', {
      avsattningAmount: 10_000,
    })
    expect(preview.taxBasis?.pending).toEqual([
      expect.objectContaining({ kind: 'periodiseringsfond_avsattning', resultEffect: -10_000 }),
    ])

    avsattningBooked(10_000)
    const afterPost = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')

    // 20,6 % of 90 000.
    expect(taxOf(preview)).toBe(18_540)
    expect(taxOf(afterPost)).toBe(taxOf(preview))
  })

  it('caps a typed avsättning at the 25 % the POST books at most', async () => {
    const preview = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', {
      avsattningAmount: 60_000,
    })

    expect(taxOf(preview)).toBe(15_450)
  })

  it('counts an avsättning of 0 kr as skipped', async () => {
    const preview = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', {
      avsattningAmount: 0,
    })

    expect(taxOf(preview)).toBe(20_600)
  })

  it('finds a tax booked by hand without the avsättning correct once the avsättning is skipped', async () => {
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(20_600)

    const proposed = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')
    expect(proposed.completedDispositions).toEqual([
      expect.objectContaining({ kind: 'bolagsskatt', status: 'needs_correction' }),
    ])

    const skipped = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', {
      skip: ['periodiseringsfond_avsattning'],
    })
    expect(skipped.completedDispositions).toEqual([
      expect.objectContaining({ kind: 'bolagsskatt', amount: 20_600, status: 'booked' }),
    ])
  })

  it('raises the cap and the tax when the SLP is skipped', async () => {
    vi.mocked(assessSarskildLoneskatt).mockResolvedValue({ proposal: slpProposal, completed: null })

    const proposed = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1')
    // 25 % of 95 000; the tax on 95 000 - 23 750 (14 677,50, öre dropped).
    expect(proposed.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')?.amount).toBe(23_750)
    expect(taxOf(proposed)).toBe(14_677)

    const skipped = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', {
      skip: ['sarskild_loneskatt'],
    })
    // The avsättning card keeps its 23 750 kr, and that is what the POST
    // books (below the 25 000 kr cap without the SLP): the tax on 76 250
    // (15 707,50, öre dropped).
    expect(taxOf(skipped)).toBe(15_707)
    expect(skipped.taxBasis?.pending.map((p) => p.kind)).toEqual(['periodiseringsfond_avsattning'])
  })

  function overavskrivningProposed(amount: number) {
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'ready',
      proposal: {
        kind: 'overavskrivningar',
        label: 'Förändring av överavskrivningar',
        description: 'Överavskrivning enligt 30-regeln.',
        amount,
        signedAmount: amount,
        lines: [],
        warnings: [],
      },
      currentReserve: 0,
      currentPeriodChange: 0,
      targetReserve: amount,
      maximumSignedChange: amount,
    })
  }

  /** The card of the booked avsättning: its status, and what it says after the cap. */
  async function avsattningCard(choices: Parameters<typeof buildDispositionsProposal>[3] = {}) {
    const { completedDispositions } = await buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', choices)
    const card = completedDispositions?.find((d) => d.kind === 'periodiseringsfond_avsattning')
    return { status: card?.status, text: card?.warnings.join().replace(/\s/g, ' ') }
  }
  const SKIP_OVERAVSKRIVNINGAR =
    'Hoppa annars över överavskrivningarna, så ryms avsättningen, eller återför den med ett storno, så föreslås en ny i steget Dispositioner.'
  const STORNO = 'Återför annars avsättningen med ett storno, så föreslås en ny i steget Dispositioner.'

  it('holds a booked avsättning against the result the choices leave, and says when it fits without överavskrivningar', async () => {
    avsattningBooked(25_000)
    overavskrivningProposed(20_000)
    const { status, text } = await avsattningCard()
    expect(status).toBe('needs_correction')
    expect(text).toContain(
      `men högst 20 000 kr får dras av om de föreslagna dispositionerna bokförs (Förändring av överavskrivningar (-20 000 kr)): 25 % av överskottet före avdraget (IL 30 kap. 5 §). Saknas en skattemässig justering, fyll i den. ${SKIP_OVERAVSKRIVNINGAR}`,
    )
    expect(await avsattningCard({ skip: ['overavskrivningar'] })).toEqual({ status: 'booked', text: '' })
  })

  it('counts an SLP that is owed when it says what the booked avsättning fits with, and names only what is chosen', async () => {
    avsattningBooked(25_000)
    overavskrivningProposed(20_000)
    vi.mocked(assessSarskildLoneskatt).mockResolvedValue({ proposal: slpProposal, completed: null })
    expect((await avsattningCard()).text).toContain(
      `men högst 18 750 kr får dras av om de föreslagna dispositionerna bokförs (Förändring av överavskrivningar (-20 000 kr), Särskild löneskatt (-5 000 kr)): 25 % av överskottet före avdraget (IL 30 kap. 5 §). Saknas en skattemässig justering, fyll i den. ${STORNO}`,
    )
    expect((await avsattningCard({ skip: ['overavskrivningar'] })).text).toContain('men högst 23 750 kr får dras av om de föreslagna dispositionerna bokförs (Särskild löneskatt (-5 000 kr)): 25 %')
    expect((await avsattningCard({ skip: ['sarskild_loneskatt'] })).text).toContain('men högst 20 000 kr får dras av om de föreslagna dispositionerna bokförs (Förändring av överavskrivningar (-20 000 kr)): 25 %')
  })

  it('counts the fond that is due when it says what the booked avsättning fits with', async () => {
    avsattningBooked(29_000)
    overavskrivningProposed(20_000)
    vi.mocked(listExistingPeriodiseringsfonder).mockResolvedValue([
      { account_number: '2129', cohort_year: 2019, balance: 20_000, opening_balance: 20_000, must_return_this_year: true },
    ])
    // 25 % of 100 000 + 20 000 - 20 000, and of 120 000 without the överavskrivning.
    expect((await avsattningCard()).text).toContain(SKIP_OVERAVSKRIVNINGAR)
  })

  it('takes a typed överavskrivning up to the proposed maximum, and none when skipped', async () => {
    overavskrivningProposed(20_000)
    const choose = (choices: Parameters<typeof buildDispositionsProposal>[3]) =>
      buildDispositionsProposal(supabaseFor(period), 'company-1', 'period-1', {
        skip: ['periodiseringsfond_avsattning'],
        ...choices,
      })
    const overavskrivningEffect = async (choices: Parameters<typeof buildDispositionsProposal>[3]) =>
      (await choose(choices)).taxBasis?.pending.find((p) => p.kind === 'overavskrivningar')?.resultEffect

    expect(await overavskrivningEffect({})).toBe(-20_000)
    expect(await overavskrivningEffect({ overavskrivningarAmount: 5_000 })).toBe(-5_000)
    expect(await overavskrivningEffect({ overavskrivningarAmount: 90_000 })).toBe(-20_000)
    expect(taxOf(await choose({ overavskrivningarAmount: 5_000 }))).toBe(19_570)
    expect(taxOf(await choose({ skip: ['overavskrivningar', 'periodiseringsfond_avsattning'] }))).toBe(20_600)
  })
})

describe('avsattningAboveCap: the överskott the 25 % is taken on (IL 30 kap. 5 §)', () => {
  const BOOKED = 200_000
  const none = { items: [], nonDeductibleExpenses: 0, nonTaxableIncome: 0, deficitCarryforward: 0 }
  // 400 000 before the avsättning, which is in the result.
  const capWith = (state: Partial<DispositionState>, options: Partial<Parameters<typeof avsattningAboveCap>[1]> = {}) =>
    avsattningAboveCap(
      {
        result: {
          beforeDispositions: 400_000,
          beforeTax: 400_000 - BOOKED,
          rows: [{ account_number: '8811', closing_debit: BOOKED, closing_credit: 0 } as TrialBalanceRow],
        },
        taxAdjustments: none,
        buildingTaxAdjustment: 0,
        ...state,
      } as DispositionState,
      { pendingResultEffect: 0, schablonintaktAmount: 0, ...options },
    )?.max

  it('is the result before the avsättning', () => {
    expect(capWith({})).toBe(100_000)
  })

  it.each<[string, Partial<DispositionState>, Partial<Parameters<typeof avsattningAboveCap>[1]>, number]>([
    ['non-deductible costs (4.3c)', { taxAdjustments: { ...none, nonDeductibleExpenses: 40_000 } }, {}, 110_000],
    ['non-taxable income (4.5c)', { taxAdjustments: { ...none, nonTaxableIncome: 40_000 } }, {}, 90_000],
    ['the underskott of earlier years (4.14a)', { taxAdjustments: { ...none, deficitCarryforward: 40_000 } }, {}, 90_000],
    ['the depreciation of buildings (4.9)', { buildingTaxAdjustment: 40_000 }, {}, 110_000],
    ['the share sales (4.7)', { shareSaleTaxEffect: -40_000 }, {}, 90_000],
    ['the schablonintäkt (4.6a)', {}, { schablonintaktAmount: 40_000 }, 110_000],
    ['the uppräkning (4.6d)', {}, { uppraekningAmount: 40_000 }, 110_000],
    ['what is proposed and not booked yet', {}, { pendingResultEffect: -40_000 }, 90_000],
  ])('counts %s', (_what, state, options, max) => {
    expect(capWith(state, options)).toBe(max)
  })
})

/**
 * crm#1726: a holding AB whose result is a dividend on 8210. The dividend is
 * taxed until the user confirms the shares are näringsbetingade, and the
 * proposal says so; once confirmed (with the prior year's underskott), a tax
 * base at or below zero gets neither a periodiseringsfond nor bolagsskatt.
 */
describe('buildDispositionsProposal: dividends on shares (crm#1726)', () => {
  const dividend = (included: boolean): TaxAdjustmentItem => ({
    sourceKey: 'account:8210',
    source: 'detected',
    adjustmentType: 'non_taxable_income',
    description: 'Utdelningar på andelar i andra företag, skattefri om andelarna är näringsbetingade',
    accountNumber: '8210',
    amount: 100_000,
    included,
    needsConfirmation: true,
  })
  const manualNonTaxable = (amount: number): TaxAdjustmentItem => ({
    sourceKey: 'manual:non_taxable_income',
    source: 'manual',
    adjustmentType: 'non_taxable_income',
    description: 'Ej skattepliktiga intäkter',
    accountNumber: null,
    amount,
    included: amount > 0,
  })
  const snapshot = (items: TaxAdjustmentItem[], deficitCarryforward = 0): TaxAdjustmentSnapshot => ({
    items,
    nonDeductibleExpenses: 0,
    nonTaxableIncome: items
      .filter((i) => i.adjustmentType === 'non_taxable_income' && i.included)
      .reduce((sum, i) => sum + i.amount, 0),
    deficitCarryforward,
  })

  it('asks about an unconfirmed dividend and names the account and the rule', () => {
    const warning = dividendConfirmationWarning(snapshot([dividend(false)]))
    expect(warning).toContain('konto 8210')
    expect(warning).toContain('IL 24 kap. 35 §')
    expect(warning).toContain('Skattemässiga justeringar')
  })

  it('stays silent once the dividend is confirmed, or typed in by hand', () => {
    expect(dividendConfirmationWarning(snapshot([dividend(true)]))).toBeNull()
    expect(dividendConfirmationWarning(snapshot([dividend(false), manualNonTaxable(100_000)]))).toBeNull()
    expect(dividendConfirmationWarning(snapshot([dividend(false), manualNonTaxable(40_000)]))).not.toBeNull()
    expect(dividendConfirmationWarning(snapshot([]))).toBeNull()
  })

  it('puts the question in the proposal while the dividend is still taxed', async () => {
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(snapshot([dividend(false)]))
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' })

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.warnings?.some((w) => w.includes('konto 8210'))).toBe(true)
    // Unconfirmed, the proposal is unchanged: the dividend is in the base.
    expect(result.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')?.amount).toBe(25_000)
  })

  it('proposes neither periodiseringsfond nor bolagsskatt when the confirmed base is below zero', async () => {
    const actual = await vi.importActual<
      typeof import('@/lib/bokslut/tax-provision/bolagsskatt-calculator')
    >('@/lib/bokslut/tax-provision/bolagsskatt-calculator')
    vi.mocked(calculateBolagsskatt).mockImplementation(actual.calculateBolagsskatt)
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 98_000, beforeTax: 98_000 })
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(snapshot([dividend(true)], 2_000))
    const supabase = supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' })

    const result = await buildDispositionsProposal(supabase, 'company-1', 'period-1')

    expect(result.warnings?.some((w) => w.includes('konto 8210'))).toBe(false)
    expect(result.proposals.map((p) => p.kind)).not.toContain('periodiseringsfond_avsattning')
    expect(result.proposals.map((p) => p.kind)).not.toContain('bolagsskatt')
    expect(result.taxBasis?.taxAsBooked).toBe(0)
  })
})

describe('buildDispositionsProposal: a cost typed by hand and booked on its account afterwards', () => {
  const cost = (fields: Partial<TaxAdjustmentItem>): TaxAdjustmentItem => ({
    sourceKey: 'account:6072',
    source: 'detected',
    adjustmentType: 'non_deductible_expense',
    description: 'Representation, ej avdragsgill',
    accountNumber: '6072',
    amount: 5_000,
    included: true,
    ...fields,
  })
  const typed = cost({
    sourceKey: 'manual:non_deductible_expenses', source: 'manual', description: 'Ytterligare ej avdragsgilla kostnader', accountNumber: null,
  })

  it.each([
    ['asks whether it is the same cost', { sinceSaved: 5_000 }, true],
    ['asks nothing once both are saved', {}, false],
  ])('%s', async (_what, fields, asks) => {
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      items: [cost(fields), typed], nonDeductibleExpenses: 10_000, nonTaxableIncome: 0, deficitCarryforward: 0,
    })
    const result = await buildDispositionsProposal(
      supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31' }), 'company-1', 'period-1',
    )
    expect(result.warnings?.some((w) => w.includes('på konto 6072 var inte med när'))).toBe(asks)
  })

  it.each([
    [false, 'frågan försvinner när justeringarna sparas igen.'],
    [true, 'inget behöver ändras.'],
  ])('sends nobody to a save that is refused: closed %s', async (isClosed, ends) => {
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      items: [cost({ sinceSaved: 5_000 }), typed], nonDeductibleExpenses: 10_000, nonTaxableIncome: 0, deficitCarryforward: 0,
    })
    const result = await buildDispositionsProposal(
      supabaseFor({ period_start: '2025-01-01', period_end: '2025-12-31', is_closed: isClosed }), 'company-1', 'period-1',
    )
    expect(result.warnings?.filter((w) => w.includes('på konto 6072 var inte med när'))).toEqual([expect.stringMatching(new RegExp(`${ends}$`))])
  })
})

// IL 19 kap. 28 §: the bolagsskatt reads the INK2S 4.9 figure the
// declaration files, so a förbättringsutgift på annans fastighet whose lease
// ended in the year moves it exactly as it moves 4.9.
describe('buildDispositionsProposal: a förbättringsutgift på annans fastighet at lease end', () => {
  const Y2026 = { period_start: '2026-01-01', period_end: '2026-12-31' }
  const lease = (tax_plan_applies_from: string) =>
    ({
      id: 'l-1',
      name: 'Ombyggnad',
      category: 'leasehold_improvement',
      acquisition_date: '2024-01-01',
      acquisition_cost: 100_000,
      disposed_at: '2026-12-31',
      components: [],
      k3_components: null,
      value_adjustments: [],
      tax_depreciation_rate: 5,
      tax_depreciation_from: null,
      tax_primary_allowance: false,
      tax_plan_applies_from,
    }) as unknown as Asset

  it('adds nothing when the plan came after two closed years whose book depreciation stood', async () => {
    vi.mocked(loadBuildingTaxAdjustment).mockResolvedValueOnce(
      buildingTaxAdjustment([{ asset: lease('2026-01-01'), book: 20_000, residual: 40_000, bookBeforePlan: 40_000 }], Y2026),
    )
    await buildDispositionsProposal(supabaseFor(Y2026), 'company-1', 'period-1')
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenCalledWith(
      expect.objectContaining({ manualAdjustments: expect.objectContaining({ other: 0 }) }),
    )
  })

  it('deducts what the plan from acquisition left when it was stated then', async () => {
    vi.mocked(loadBuildingTaxAdjustment).mockResolvedValueOnce(
      buildingTaxAdjustment([{ asset: lease('2024-01-01'), book: 20_000, residual: 40_000 }], Y2026),
    )
    await buildDispositionsProposal(supabaseFor(Y2026), 'company-1', 'period-1')
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenCalledWith(
      expect.objectContaining({ manualAdjustments: expect.objectContaining({ other: -30_000 }) }),
    )
  })
})

describe('the share sales (INK2S 4.7) in the bolagsskatt and the periodiseringsfond base', () => {
  // A vinst of 50 000 kr on näringsbetingade aktier: the declaration takes it
  // away at 4.7 a, so the tax booked in the bokslut must too.
  const state = {
    fiscalYear: 2026,
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    result: { beforeDispositions: 600_000, beforeTax: 600_000 },
    taxAdjustments: { items: [], nonDeductibleExpenses: 0, nonTaxableIncome: 0, deficitCarryforward: 0 },
    existingFonder: [],
    buildingTaxAdjustment: 0,
    shareSaleTaxEffect: -50_000,
  } as unknown as DispositionState

  it('takes the bolagsskatt on the result as the declaration adjusts it', () => {
    bolagsskattDisposition(state, { pendingResultEffect: 0, schablonintaktAmount: 0 })
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenLastCalledWith({
      resultBeforeTax: 600_000,
      manualAdjustments: expect.objectContaining({ shareSales: -50_000, other: 0 }),
    })
    // A form that does not file INK2 has no share sales effect.
    bolagsskattDisposition({ ...state, shareSaleTaxEffect: undefined }, { pendingResultEffect: 0, schablonintaktAmount: 0 })
    expect(vi.mocked(calculateBolagsskatt)).toHaveBeenLastCalledWith(
      expect.objectContaining({ manualAdjustments: expect.objectContaining({ shareSales: 0 }) }),
    )
  })

  it('caps the avsättning at 25 % of the adjusted base', () => {
    const avsattning = avsattningDisposition(state, { pendingResultEffect: 0, schablonintaktAmount: 0 })
    expect(avsattning?.amount).toBe(137_500)
  })
})

