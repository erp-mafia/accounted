import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const ink2Mock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reports/ink2/ink2-engine', () => ({ generateINK2Declaration: ink2Mock }))

import {
  buildFyllnadsinbetalningEstimate,
  fyllnadsinbetalningSplit,
  loadFyllnadsinbetalningEstimate,
} from '../fyllnadsinbetalning-estimate'

const YEAR_2026 = { id: 'fy-2026', name: '2026', start: '2026-01-01', end: '2026-12-31', isClosed: false }
const DAYS = { over30k: '2027-02-12', rest: '2027-05-03' }

describe('fyllnadsinbetalningSplit', () => {
  it('puts the part over 30 000 kr on the first day and up to 30 000 kr on the second', () => {
    expect(fyllnadsinbetalningSplit(43000)).toEqual({ over30k: 13000, rest: 30000 })
    expect(fyllnadsinbetalningSplit(25000)).toEqual({ over30k: 0, rest: 25000 })
    expect(fyllnadsinbetalningSplit(30000)).toEqual({ over30k: 0, rest: 30000 })
  })

  it('asks for nothing when the debited F-skatt covers the tax or is unknown', () => {
    expect(fyllnadsinbetalningSplit(0)).toEqual({ over30k: 0, rest: 0 })
    expect(fyllnadsinbetalningSplit(-5000)).toEqual({ over30k: 0, rest: 0 })
    expect(fyllnadsinbetalningSplit(null)).toEqual({ over30k: 0, rest: 0 })
  })
})

describe('buildFyllnadsinbetalningEstimate', () => {
  it('takes bolagsskatt on the överskott and särskild löneskatt on the underlag, less the debited F-skatt', () => {
    const estimate = buildFyllnadsinbetalningEstimate({
      fiscalYear: YEAR_2026,
      surplus: 500004,
      slpUnderlag: 10000,
      slpNegativtUnderlag: 0,
      gavaUnderlag: 0,
      debited: { amount: 60000, source: 'skattekonto' },
      dueDates: DAYS,
    })
    // 500 000 (whole tens) at 20,6 % and 10 000 at 24,26 %.
    expect(estimate).toMatchObject({
      fiscalYear: { id: 'fy-2026', name: '2026', start: '2026-01-01', end: '2026-12-31' },
      preliminary: true,
      bolagsskatt: 103000,
      sarskildLoneskatt: 2426,
      estimatedTax: 105426,
      remaining: 45426,
      over30k: { amount: 15426, dueDate: '2027-02-12' },
      rest: { amount: 30000, dueDate: '2027-05-03' },
    })
    expect(estimate.fiscalYear).not.toHaveProperty('isClosed')
  })

  it("takes the skattereduktion for gåvor off the bolagsskatt (Skatteverket's example, 1.16)", () => {
    const estimate = buildFyllnadsinbetalningEstimate({
      fiscalYear: YEAR_2026, surplus: 300000, slpUnderlag: 0, slpNegativtUnderlag: 0, gavaUnderlag: 10000,
      debited: { amount: 0, source: 'skattekonto' }, dueDates: DAYS,
    })
    expect(estimate).toMatchObject({ bolagsskatt: 59740, estimatedTax: 59740, remaining: 59740 })
  })

  it('leaves särskild löneskatt out when there is a negative underlag, and is final once the year is closed', () => {
    const estimate = buildFyllnadsinbetalningEstimate({
      fiscalYear: { ...YEAR_2026, isClosed: true },
      surplus: 100000,
      slpUnderlag: 10000,
      slpNegativtUnderlag: 2000,
      gavaUnderlag: 0,
      debited: { amount: 0, source: 'stated' },
      dueDates: DAYS,
    })
    expect(estimate.sarskildLoneskatt).toBeNull()
    expect(estimate.estimatedTax).toBe(20600)
    expect(estimate.preliminary).toBe(false)
  })

  it('states no remaining figure without a debited F-skatt', () => {
    const estimate = buildFyllnadsinbetalningEstimate({
      fiscalYear: YEAR_2026, surplus: 100000, slpUnderlag: 0, slpNegativtUnderlag: 0, gavaUnderlag: 0, debited: null, dueDates: DAYS,
    })
    expect(estimate.remaining).toBeNull()
    expect(estimate.over30k.amount).toBe(0)
    expect(estimate.rest.amount).toBe(0)
  })
})

describe('loadFyllnadsinbetalningEstimate', () => {
  const declaration = { fiscalYear: YEAR_2026, ink2: { '7104': 500000, '7132': 0, '7133': 0 }, confirmedFigures: [] }

  beforeEach(() => {
    vi.clearAllMocks()
    ink2Mock.mockResolvedValue(declaration)
  })

  it('answers null for a form that files no INK2', async () => {
    const { supabase } = createTableMockSupabase({ company_settings: { data: { entity_type: 'enskild_firma' } } } as never)
    expect(await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { todayIso: '2027-01-20' })).toBeNull()
    expect(ink2Mock).not.toHaveBeenCalled()
  })

  it('answers not_found for a räkenskapsår the company does not have', async () => {
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { entity_type: 'aktiebolag' } },
      fiscal_periods: { data: null },
    } as never)
    expect(await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { fiscalPeriodId: 'fy-x', todayIso: '2027-01-20' }))
      .toBe('not_found')
  })

  it('answers not_ended for a räkenskapsår that has not ended: no estimate for a running year', async () => {
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { entity_type: 'aktiebolag' } },
      fiscal_periods: { data: { id: 'fy-2027', name: '2027', period_start: '2027-01-01', period_end: '2027-12-31' } },
    } as never)
    expect(await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { fiscalPeriodId: 'fy-2027', todayIso: '2027-01-20' }))
      .toBe('not_ended')
    // Its last day itself is not past either.
    expect(await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { fiscalPeriodId: 'fy-2027', todayIso: '2027-12-31' }))
      .toBe('not_ended')
    expect(ink2Mock).not.toHaveBeenCalled()
  })

  it('takes the latest ended year with a day still ahead, and the F-skatt the skattekonto debits for it', async () => {
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { entity_type: 'aktiebolag', preliminary_tax_monthly: 9000, preliminary_tax_first_due_date: null } },
      fiscal_periods: { data: [{ id: 'fy-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }] },
      skattekonto_transactions: {
        data: [
          { status: 'booked', transaktionsdatum: '2026-02-12', forfallodatum: null, ranteberakningsdatum: '2026-02-13', transaktionstext: 'Debiterad preliminärskatt', belopp_skatteverket: -5000 },
          { status: 'booked', transaktionsdatum: '2026-03-12', forfallodatum: null, ranteberakningsdatum: '2026-03-13', transaktionstext: 'Debiterad preliminärskatt', belopp_skatteverket: -5000 },
          { status: 'upcoming', transaktionsdatum: '2027-01-18', forfallodatum: '2027-01-18', ranteberakningsdatum: '2027-01-19', transaktionstext: 'Debiterad preliminärskatt', belopp_skatteverket: -5000 },
        ],
      },
    } as never)
    const estimate = await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { todayIso: '2027-01-20' })
    expect(ink2Mock).toHaveBeenCalledWith(supabase, 'company-1', 'fy-2026')
    expect(estimate).toMatchObject({
      bolagsskatt: 103000,
      debited: { amount: 15000, source: 'skattekonto' },
      remaining: 88000,
      over30k: { amount: 58000, dueDate: '2027-02-12' },
      rest: { amount: 30000, dueDate: '2027-05-03' },
    })
  })

  it('falls back on the stated monthly amount for the months it is paid in', async () => {
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { entity_type: 'aktiebolag', preliminary_tax_monthly: 5000, preliminary_tax_first_due_date: '2026-09-14' } },
      fiscal_periods: { data: [{ id: 'fy-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }] },
      skattekonto_transactions: { data: [] },
    } as never)
    const estimate = await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { todayIso: '2027-01-20' })
    // September 2026 to January 2027: five months.
    expect(estimate).toMatchObject({ debited: { amount: 25000, source: 'stated' }, remaining: 78000 })
  })

  it('reads no debitering from a synced skattekonto that shows the year\'s other charges and no preliminärskatt', async () => {
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { entity_type: 'aktiebolag', preliminary_tax_monthly: null } },
      fiscal_periods: { data: [{ id: 'fy-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }] },
      skattekonto_transactions: {
        data: [{ status: 'booked', transaktionsdatum: '2026-05-12', forfallodatum: null, ranteberakningsdatum: '2026-05-13', transaktionstext: 'Moms januari-mars 2026', belopp_skatteverket: -8000 }],
      },
    } as never)
    const estimate = await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { todayIso: '2027-01-20' })
    expect(estimate).toMatchObject({ debited: { amount: 0, source: 'skattekonto' }, remaining: 103000 })
  })

  it('says it does not know the debitering when neither the skattekonto nor the settings tell', async () => {
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { entity_type: 'aktiebolag', preliminary_tax_monthly: null } },
      fiscal_periods: { data: [{ id: 'fy-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }] },
      skattekonto_transactions: { data: [] },
    } as never)
    const estimate = await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { todayIso: '2027-01-20' })
    expect(estimate).toMatchObject({ debited: null, remaining: null })
  })

  it('answers null once the later day has passed for every ended year', async () => {
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { entity_type: 'aktiebolag' } },
      fiscal_periods: { data: [{ id: 'fy-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }] },
    } as never)
    expect(await loadFyllnadsinbetalningEstimate(supabase as never, 'company-1', { todayIso: '2026-06-01' })).toBeNull()
  })
})
