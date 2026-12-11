/**
 * The forecast's taxes, read from the company's own rows: helårsmoms only for
 * a räkenskapsår the company has (SFL 26 kap. 11 §), and one tax that cannot
 * be read leaves the others standing. Every other source is empty.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

const books = vi.hoisted(() => ({ rutor: vi.fn() }))

// Only the figures are the test's: which räkenskapsår a period is, and whether there is one, is the real rule.
vi.mock('@/lib/reports/vat-declaration', async (orig) => {
  const real = await orig<typeof import('@/lib/reports/vat-declaration')>()
  return {
    ...real,
    computeVatDeclaration: async (
      supabase: never,
      companyId: string,
      periodType: 'monthly' | 'quarterly' | 'yearly',
      year: number,
      period: number,
    ) => {
      const { start, end } = await real.resolvePeriodDates(supabase, companyId, periodType, year, period)
      return { declaration: { rutor: books.rutor(), period: { start, end } } }
    },
  }
})
vi.mock('../adapters/opening', async (orig) => ({
  ...(await orig<object>()),
  loadOpening: async () => ({
    opening: { amount: 100000, source: 'bank', as_of: null, age_days: null, accounts: [] },
    caveats: [],
    balanceTimes: new Map(),
  }),
}))
vi.mock('../adapters/payment-orders', async (orig) => ({ ...(await orig<object>()), loadPaymentOrders: async () => [] }))
vi.mock('../adapters/invoices', async (orig) => ({
  ...(await orig<object>()),
  loadReceivablesReport: async () => ({ entries: [], unconverted_fx_count: 0 }),
  loadPayablesReport: async () => ({ entries: [], unconverted_fx_count: 0 }),
}))
vi.mock('../adapters/salary', async (orig) => ({
  ...(await orig<object>()),
  loadSalaryInputs: async () => ({ runs: [], basisRun: null, employees: [], payDay: 25, avgifterRate: null, caveats: [] }),
}))
vi.mock('../adapters/recurring', async (orig) => ({
  ...(await orig<object>()),
  loadRecurringSchedules: async () => ({ schedules: [], vatRegistered: true }),
}))
vi.mock('../adapters/forecast-rows', async (orig) => ({
  ...(await orig<object>()),
  loadOpenForecastRows: async () => ({ rows: [], pastOpenRows: 0 }),
}))

import { buildCashForecast } from '../build'
import { loadLeftAfterKnownPayments } from '../known-left'

const TODAY = '2026-12-11'
const C = 'company-1'

const year = (period_start: string, period_end: string) => ({ company_id: C, name: 'Räkenskapsår', period_start, period_end })

/** An aktiebolag with F-skatt, an AGI for November and a synced skattekonto with a debit of its own ahead. */
function company(settings: Record<string, unknown>, rows: Record<string, Array<Record<string, unknown>>> = {}) {
  return createRowsMockSupabase({
    company_settings: [
      {
        company_id: C,
        entity_type: 'aktiebolag',
        vat_registered: true,
        vat_taxable_base_over_40m: false,
        vat_has_eu_trade: false,
        vat_filing_method: 'electronic',
        fiscal_year_start_month: 1,
        preliminary_tax_monthly: 5000,
        preliminary_tax_first_due_date: null,
        ...settings,
      },
    ],
    fiscal_periods: [],
    deadlines: [],
    vat_eu_trade_fiscal_years: [],
    vat_skatteverket_decisions: [],
    extension_data: [
      { company_id: C, extension_id: 'skatteverket', key: 'skattekonto_balance_snapshot', value: { saldo: { saldoSkatteverket: 0 }, fetchedAt: Date.parse('2026-12-10T06:00:00Z') } },
    ],
    skattekonto_transactions: [
      { company_id: C, status: 'upcoming', transaktionsdatum: '2026-12-28', forfallodatum: null, belopp_skatteverket: -900, transaktionstext: 'Förseningsavgift' },
    ],
    agi_declarations: [
      { company_id: C, period_year: 2026, period_month: 11, status: 'generated', total_tax: 9000, total_avgifter: 9426, tax_paid_at: null, salary_run_id: null },
    ],
    salary_runs: [],
    ...rows,
  })
}

type Tax = [date: string, source: string, amount: number]
const F_SKATT: Tax[] = [['2026-12-14', 'f_skatt', 5000], ['2027-01-18', 'f_skatt', 5000], ['2027-02-12', 'f_skatt', 5000]]
const AGI: Tax[] = [['2026-12-14', 'agi', 18426]]
const SKATTEKONTO: Tax[] = [['2026-12-28', 'skattekonto', 900]]

const byDay = (taxes: Tax[]) => [...taxes].sort((a, b) => (`${a}` < `${b}` ? -1 : 1))

async function forecastOf(db: ReturnType<typeof company>) {
  const forecast = await buildCashForecast(db.supabase as never, C, { today: TODAY })
  return { ...forecast, taxes: byDay(forecast.flows.map((f) => [f.date, f.source, f.amount])) }
}

beforeEach(() => {
  vi.clearAllMocks()
  books.rutor.mockReturnValue({ ruta10: 34100 })
})

describe('helårsmoms is declared per räkenskapsår', () => {
  it('has none for a year no räkenskapsår ends in: the first one starts mid-month, so none came before it', async () => {
    // By the settings' month one ended 30 June 2026, with its moms due 18 January 2027.
    const db = company({ moms_period: 'yearly', fiscal_year_start_month: 7 }, { fiscal_periods: [year('2026-10-19', '2027-06-30')] })

    const forecast = await forecastOf(db)
    expect(forecast.taxes).toEqual(byDay([...F_SKATT, ...AGI, ...SKATTEKONTO]))
    expect(forecast).toMatchObject({ complete: true, caveats: [] })

    // Hem's line of what is left: F-skatt through January and Skatteverket's debit.
    const left = await loadLeftAfterKnownPayments(db.supabase as never, C, TODAY)
    expect(left).toMatchObject({ left: 100000 - 5000 - 5000 - 900 })
  })

  it('says so when the deadline list shows a year that is not in the books', async () => {
    const before = { company_id: C, id: 'd1', tax_deadline_type: 'moms_yearly', tax_period: '2025/2026', due_date: '2027-01-26', dismissed_at: null }
    const settings = { moms_period: 'yearly', vat_has_eu_trade: true }
    const fiscal_periods = [year('2026-12-01', '2027-11-30')]

    const open = company(settings, { fiscal_periods, deadlines: [{ ...before, is_completed: false }] })

    const forecast = await forecastOf(open)
    expect(forecast.taxes).toEqual(byDay([...F_SKATT, ...AGI, ...SKATTEKONTO]))
    expect(forecast.complete).toBe(true)
    expect(forecast.caveats).toEqual([
      {
        code: 'VAT_YEAR_NOT_IN_BOOKS',
        message_sv: 'Momsen för 2025/2026 ingår inte i prognosen: räkenskapsåret finns inte i bokföringen.',
        message_en: 'VAT for 2025/2026 is not in the forecast: that fiscal year is not in the books.',
      },
    ])

    // Hem shows no figure with that payment missing.
    expect(await loadLeftAfterKnownPayments(open.supabase as never, C, TODAY)).toBeNull()

    // Filed, on a synced skattekonto: Skatteverket's own debits hold it.
    const filed = company(settings, { fiscal_periods, deadlines: [{ ...before, is_completed: true }] })
    expect((await forecastOf(filed)).caveats).toEqual([])
    expect(await loadLeftAfterKnownPayments(filed.supabase as never, C, TODAY)).not.toBeNull()
  })

  it('counts the räkenskapsår that has ended, whatever month the settings say', async () => {
    const forecast = await forecastOf(
      company({ moms_period: 'yearly' }, { fiscal_periods: [year('2025-07-01', '2026-06-30'), year('2026-07-01', '2027-06-30')] }),
    )
    expect(forecast.taxes).toEqual(byDay([...F_SKATT, ...AGI, ...SKATTEKONTO, ['2027-01-18', 'vat', 34100]]))
    expect(forecast.flows.find((f) => f.source === 'vat')).toMatchObject({ reference: '2025/2026', kind: 'known' })
  })
})

describe('a tax that cannot be read', () => {
  it('moms: the other taxes stand, and the forecast says it lacks the moms', async () => {
    books.rutor.mockImplementation(() => {
      throw new Error('canceling statement due to statement timeout')
    })

    const forecast = await forecastOf(company({ moms_period: 'monthly' }))
    expect(forecast.taxes).toEqual(byDay([...F_SKATT, ...AGI, ...SKATTEKONTO]))
    expect(forecast.complete).toBe(false)
    expect(forecast.caveats).toEqual([
      {
        code: 'SOURCE_UNAVAILABLE',
        message_sv: 'Momsen kunde inte läsas och ingår inte i prognosen. Försök igen.',
        message_en: 'VAT declarations could not be read and are not in the forecast. Try again.',
      },
    ])
  })

  it('an AGI: the other taxes stand, and the forecast says it lacks the AGIs', async () => {
    const db = company({ moms_period: 'monthly' })
    db.setTable('agi_declarations', { error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    const forecast = await forecastOf(db)
    // October's moms, November's, and December's so far.
    const moms: Tax[] = [['2026-12-14', 'vat', 34100], ['2027-01-18', 'vat', 34100], ['2027-02-12', 'vat', 34100]]
    expect(forecast.taxes).toEqual(byDay([...F_SKATT, ...SKATTEKONTO, ...moms]))
    expect(forecast.complete).toBe(false)
    expect(forecast.caveats.filter((c) => c.code === 'SOURCE_UNAVAILABLE')).toEqual([
      {
        code: 'SOURCE_UNAVAILABLE',
        message_sv: 'Arbetsgivardeklarationerna kunde inte läsas och ingår inte i prognosen. Försök igen.',
        message_en: 'Employer declarations could not be read and are not in the forecast. Try again.',
      },
    ])
  })
})
