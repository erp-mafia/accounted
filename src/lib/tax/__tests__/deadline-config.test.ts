import { describe, it, expect } from 'vitest'
import { TAX_DEADLINE_CONFIGS, answeredIncomeReturn, fSkattPaymentWindow, fyllnadsinbetalningDays, getAgiFilingDueDate, getAgiPaymentDueDate, getApplicableDeadlineConfigs, getKontrolluppgifterLastDay, getVatDeadlineForPeriod, groupedBeskattningsarEndMonth, helarsmomsDeadline, helarsmomsLaterDeadline } from '../deadline-config'
import type { CompanySettingsForDeadlines, DeadlineInstance } from '../deadline-config'
import { adjustDeadlineToNextBankingDay } from '../swedish-holidays'
import { formatDateISO } from '@/lib/calendar/utils'
import { ENTITY_TYPES } from '@/lib/company/entity-type'

function getConfig(type: string) {
  return TAX_DEADLINE_CONFIGS.find((c) => c.type === type)!
}

function makeSettings(overrides: Partial<CompanySettingsForDeadlines> = {}): CompanySettingsForDeadlines {
  return {
    entity_type: 'aktiebolag',
    moms_period: 'quarterly',
    f_skatt: true,
    preliminary_tax_monthly: 5000,
    vat_registered: true,
    pays_salaries: false,
    employer_registered: null,
    employer_seasonal: false,
    fiscal_year_start_month: 1,
    vat_taxable_base_over_40m: false,
    vat_has_eu_trade: false,
    vat_filing_method: 'electronic',
    periodisk_sammanstallning_enabled: false,
    periodisk_sammanstallning_period: 'monthly',
    periodisk_sammanstallning_filing_method: 'electronic',
    kontrolluppgifter_enabled: false,
    rot_rut_enabled: false,
    oss_enabled: false,
    ioss_enabled: false,
    intrastat_enabled: false,
    punktskatt_enabled: false,
    fyllnadsinbetalning_enabled: false,
    tax_assessment_notices: [],
    ...overrides,
  }
}

describe('VAT filing deadlines', () => {
  it('uses the second following month for monthly filers at or below SEK 40 million', () => {
    const dates = getConfig('moms_monthly').generateDates(2026, makeSettings({ moms_period: 'monthly' }))

    expect(dates[0]).toMatchObject({ day: 12, month: 2, year: 2026, period: '2026-01' })
    expect(dates[10]).toMatchObject({ day: 17, month: 0, year: 2027, period: '2026-11' })
  })

  it('uses the following month for monthly filers above SEK 40 million', () => {
    const dates = getConfig('moms_monthly').generateDates(2026, makeSettings({
      moms_period: 'monthly',
      vat_taxable_base_over_40m: true,
    }))

    expect(dates[0]).toMatchObject({ day: 26, month: 1, year: 2026, period: '2026-01' })
    // Raw date stays the 26th even in December; the banking-day adjustment
    // in the generator moves annandag jul to Skatteverket's published 27th.
    expect(dates[10]).toMatchObject({ day: 26, month: 11, year: 2026, period: '2026-11' })
  })

  it('uses May, August, November and February for quarterly VAT', () => {
    const dates = getConfig('moms_quarterly').generateDates(2026, makeSettings())

    expect(dates.map(({ day, month, year }) => ({ day, month, year }))).toEqual([
      { day: 12, month: 4, year: 2026 },
      { day: 17, month: 7, year: 2026 },
      { day: 12, month: 10, year: 2026 },
      { day: 12, month: 1, year: 2027 },
    ])
  })

  it('uses the entity, EU-trade and filing-method rules for yearly VAT', () => {
    const config = getConfig('moms_yearly')

    expect(config.generateDates(2027, makeSettings({
      entity_type: 'enskild_firma',
      moms_period: 'yearly',
    }))[0]).toMatchObject({ day: 12, month: 4, year: 2027, period: '2026' })
    expect(config.generateDates(2027, makeSettings({
      entity_type: 'enskild_firma',
      moms_period: 'yearly',
      vat_has_eu_trade: true,
    }))[0]).toMatchObject({ day: 26, month: 1, year: 2027, period: '2026' })
    expect(config.generateDates(2027, makeSettings({
      moms_period: 'yearly',
      vat_filing_method: 'paper',
    }))[0]).toMatchObject({ day: 12, month: 6, year: 2027, period: '2026' })
  })

  it('gives an ideell förening the juridisk person helårsmoms schedule, same as an AB', () => {
    const config = getConfig('moms_yearly')
    const ab = config.generateDates(2027, makeSettings({
      entity_type: 'aktiebolag',
      moms_period: 'yearly',
      vat_filing_method: 'paper',
    }))
    const forening = config.generateDates(2027, makeSettings({
      entity_type: 'ideell_forening',
      moms_period: 'yearly',
      vat_filing_method: 'paper',
    }))
    expect(forening).toHaveLength(ab.length)
    expect(forening[0]).toMatchObject({ day: 12, month: 6, year: 2027, period: '2026' })
    // A broken fiscal year is honoured (a förening is not calendar-locked).
    expect(config.generateDates(2027, makeSettings({
      entity_type: 'ideell_forening',
      moms_period: 'yearly',
      fiscal_year_start_month: 7,
      vat_filing_method: 'electronic',
    }))[0]).toMatchObject(config.generateDates(2027, makeSettings({
      entity_type: 'aktiebolag',
      moms_period: 'yearly',
      fiscal_year_start_month: 7,
      vat_filing_method: 'electronic',
    }))[0])
  })
})

describe('helårsmoms of a förening that files no inkomstdeklaration (SFL 26 kap. 33 and 33 b §§)', () => {
  // 33 b § dates only a juridisk person "som har beskattningsår som
  // redovisningsperiod och ska lämna inkomstdeklaration"; without that duty
  // 33 § applies: "senast den 26 i andra månaden efter
  // redovisningsperiodens utgång, med undantag för december då deklarationen
  // i stället ska ha kommit in senast den 27".
  const config = getConfig('moms_yearly')
  const forening = (startMonth: number, over: Partial<CompanySettingsForDeadlines> = {}) =>
    makeSettings({ entity_type: 'ideell_forening', moms_period: 'yearly', fiscal_year_start_month: startMonth, ...over })
  const due = (deadlineYear: number, settings: CompanySettingsForDeadlines) =>
    config.generateDates(deadlineYear, settings).map((d) => ({
      due: formatDateISO(adjustDeadlineToNextBankingDay(new Date(d.year, d.month, d.day))),
      period: d.period,
    }))

  it.each([
    // [räkenskapsår starts, deadline year, due date, period]
    [1, 2027, '2027-02-26', '2026'], // ends December 2026
    [10, 2026, '2026-11-26', '2025/2026'], // ends September 2026
    [11, 2026, '2026-12-28', '2025/2026'], // ends October 2026: 26 December, moved past the holidays
    [12, 2027, '2027-01-26', '2025/2026'], // ends November 2026
    [7, 2026, '2026-08-26', '2025/2026'], // ends June 2026
  ])('a räkenskapsår starting in month %i is due on the 26th of the second month (%s)', (startMonth, year, date, period) => {
    expect(due(year, forening(startMonth, { income_return_required: false }))).toEqual([{ due: date, period }])
  })

  it('takes the 33 § date whatever the filing method', () => {
    expect(due(2027, forening(1, { income_return_required: false, vat_filing_method: 'paper' }))).toEqual([
      { due: '2027-02-26', period: '2026' },
    ])
  })

  it('keeps the 33 b § table for a förening that files, or has not answered', () => {
    for (const answer of [true, null, undefined]) {
      expect(due(2027, forening(1, { income_return_required: answer })), String(answer)).toEqual([
        { due: '2027-08-17', period: '2026' },
      ])
    }
    expect(due(2027, forening(1, { income_return_required: null, vat_filing_method: 'paper' }))).toEqual([
      { due: '2027-07-12', period: '2026' },
    ])
  })

  it('reads the answer only for a form whose duty depends on its income', () => {
    // An aktiebolag files whatever its income (30 kap. 4 § 1): a stray answer moves nothing.
    expect(due(2027, makeSettings({ moms_period: 'yearly', income_return_required: false }))).toEqual([
      { due: '2027-08-17', period: '2026' },
    ])
    expect(due(2027, makeSettings({ entity_type: 'enskild_firma', moms_period: 'yearly', income_return_required: false }))).toEqual([
      { due: '2027-05-12', period: '2026' },
    ])
    expect(answeredIncomeReturn({ entity_type: 'aktiebolag', income_return_required: false })).toBeNull()
    expect(answeredIncomeReturn({ entity_type: 'ideell_forening', income_return_required: false })).toBe(false)
    expect(answeredIncomeReturn({ entity_type: 'ideell_forening', income_return_required: true })).toBe(true)
    expect(answeredIncomeReturn({ entity_type: 'ideell_forening' })).toBeNull()
  })

  it('gives the same date through getVatDeadlineForPeriod, which the filing record and the close check read', () => {
    const instance = getVatDeadlineForPeriod('yearly', 2026, 1, {
      vat_taxable_base_over_40m: false,
      entity_type: 'ideell_forening',
      fiscal_year_start_month: 1,
      vat_has_eu_trade: false,
      vat_filing_method: 'electronic',
      income_return_required: false,
    })
    expect(instance).toMatchObject({ day: 26, month: 1, year: 2027, period: '2026' })
  })

  it("dates the period's later date by the 33 b § table, whatever the answer", () => {
    const fy = { endYear: 2026, endMonth: 12, start: '2026-01-01' }
    const settings = forening(1, { income_return_required: false })
    expect(helarsmomsDeadline(fy, settings, false)).toMatchObject({ day: 26, month: 1, year: 2027 })
    expect(helarsmomsLaterDeadline(fy, settings)).toMatchObject({ day: 17, month: 7, year: 2027 })
  })
})

describe("byråanstånd for an enskild firma's helårsmoms (SFL 36 kap. 6 §)", () => {
  // "Anstånd enligt första stycket får beviljas längst till och med den 26
  // juni." Skatteverket's byråanstånd page for 2027: "senast 28 juni 2027"
  // (26 June is a Saturday) and "kostnadsränta ... beräknas från 13 maj 2027".
  const config = getConfig('moms_yearly')
  const ef = (over: Partial<CompanySettingsForDeadlines> = {}) =>
    makeSettings({ entity_type: 'enskild_firma', moms_period: 'yearly', ...over })
  const rows = (settings: CompanySettingsForDeadlines) =>
    config.generateDates(2027, settings).map((d) => ({
      due: formatDateISO(adjustDeadlineToNextBankingDay(new Date(d.year, d.month, d.day))),
      title: config.titleTemplate.replace('{periodLabel}', d.periodLabel),
      period: d.period,
    }))

  it('moves 12 May to 26 June, the next banking day, and says when the kostnadsränta starts', () => {
    expect(rows(ef({ vat_byraanstand: true }))).toEqual([
      { due: '2027-06-28', title: 'Momsdeklaration 2026 (byråanstånd, kostnadsränta från 13 maj)', period: '2026' },
    ])
  })

  it('keeps 12 May without byråanstånd', () => {
    for (const answer of [false, null, undefined]) {
      expect(rows(ef({ vat_byraanstand: answer })), String(answer)).toEqual([
        { due: '2027-05-12', title: 'Momsdeklaration 2026', period: '2026' },
      ])
    }
  })

  it('does not apply with EU trade: 26 February, as 33 a § then does not apply', () => {
    expect(rows(ef({ vat_byraanstand: true, vat_has_eu_trade: true }))).toEqual([
      { due: '2027-02-26', title: 'Momsdeklaration 2026', period: '2026' },
    ])
  })

  it('moves nothing for a juridisk person', () => {
    for (const entity of ['aktiebolag', 'ideell_forening'] as const) {
      expect(rows(makeSettings({ entity_type: entity, moms_period: 'yearly', vat_byraanstand: true })), entity).toEqual([
        { due: '2027-08-17', title: 'Momsdeklaration 2026', period: '2026' },
      ])
    }
  })

  it('gives the same date through getVatDeadlineForPeriod, which the filing record and the close check read', () => {
    expect(getVatDeadlineForPeriod('yearly', 2026, 1, {
      vat_taxable_base_over_40m: false,
      entity_type: 'enskild_firma',
      fiscal_year_start_month: 1,
      vat_has_eu_trade: false,
      vat_byraanstand: true,
    })).toMatchObject({ day: 26, month: 5, year: 2027, period: '2026' })
  })
})

describe('monthly tax and employer deadlines', () => {
  it('generates preliminary tax deadlines only when an amount is debited', () => {
    const config = getConfig('f_skatt')
    // F-skatt approval alone carries no payment obligation.
    expect(config.condition(makeSettings({ preliminary_tax_monthly: null }))).toBe(false)
    expect(config.condition(makeSettings({ preliminary_tax_monthly: 0 }))).toBe(false)
    expect(config.condition(makeSettings({ preliminary_tax_monthly: 2500 }))).toBe(true)
    // The debited amount governs even without F-skatt approval (SA-skatt).
    expect(config.condition(makeSettings({ f_skatt: false, preliminary_tax_monthly: 2500 }))).toBe(true)
  })

  it('uses the 12th for preliminary tax except January and August', () => {
    const dates = getConfig('f_skatt').generateDates(2026, makeSettings())
    expect(dates[0].day).toBe(17)
    expect(dates[1].day).toBe(12)
    expect(dates[7].day).toBe(17)
  })

  it('starts preliminary tax in the month of the first förfallodag, never before it', () => {
    const config = getConfig('f_skatt')
    const first = makeSettings({ preliminary_tax_monthly: 2500, preliminary_tax_first_due_date: '2026-09-14' })

    // The month of the date is the first row, whatever day was typed.
    expect(config.generateDates(2026, first).map((d) => d.period)).toEqual([
      '2026-09', '2026-10', '2026-11', '2026-12',
    ])
    expect(config.generateDates(2026, first)[0].day).toBe(12)
    // A later year is whole; an earlier year has nothing.
    expect(config.generateDates(2027, first)).toHaveLength(12)
    expect(config.generateDates(2025, first)).toEqual([])
    // No date: every month, as before.
    expect(config.generateDates(2026, makeSettings({ preliminary_tax_first_due_date: null }))).toHaveLength(12)
  })

  it('keeps the 12th in August for storföretag preliminary tax (January-only 17th)', () => {
    const dates = getConfig('f_skatt').generateDates(2026, makeSettings({
      moms_period: 'monthly',
      vat_taxable_base_over_40m: true,
    }))
    expect(dates[0].day).toBe(17)
    expect(dates[7].day).toBe(12)
  })

  it('gates AGI on employer registration with pays_salaries as legacy fallback', () => {
    const config = getConfig('arbetsgivardeklaration')
    // Never attested: fall back to pays_salaries.
    expect(config.condition(makeSettings({ pays_salaries: true }))).toBe(true)
    expect(config.condition(makeSettings({ pays_salaries: false }))).toBe(false)
    // Attested registration wins over pays_salaries in both directions: a
    // registered employer must file monthly even with zero salaries.
    expect(config.condition(makeSettings({ employer_registered: true }))).toBe(true)
    expect(config.condition(makeSettings({ employer_registered: false, pays_salaries: true }))).toBe(false)
  })

  it('counts an active salaried employee as an employer while neither flag is attested (crm#1790)', () => {
    const config = getConfig('arbetsgivardeklaration')
    expect(config.condition(makeSettings({ salaried_employee_since: '2026-03-01' }))).toBe(true)
    expect(config.condition(makeSettings({ salaried_employee_since: null }))).toBe(false)
    // Unresolved evidence is no evidence.
    expect(config.condition(makeSettings({ salaried_employee_since: undefined }))).toBe(false)
    // An explicit "not registered" stays the user's answer.
    expect(config.condition(makeSettings({
      employer_registered: false,
      salaried_employee_since: '2026-03-01',
    }))).toBe(false)
  })

  it('starts employee-derived AGI rows at the first employment month', () => {
    const config = getConfig('arbetsgivardeklaration')
    const derived = config.generateDates(2026, makeSettings({ salaried_employee_since: '2026-05-20' }))
    expect(derived.map((date) => date.period)).toEqual([
      '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12',
    ])
    // Not a year at all before the employment starts.
    expect(config.generateDates(2026, makeSettings({ salaried_employee_since: '2027-01-15' }))).toEqual([])
    // An attested flag files every month, whatever the employees say.
    expect(config.generateDates(2026, makeSettings({
      employer_registered: true,
      salaried_employee_since: '2026-05-20',
    }))).toHaveLength(12)
    expect(config.generateDates(2026, makeSettings({
      pays_salaries: true,
      salaried_employee_since: '2026-05-20',
    }))).toHaveLength(12)
  })

  it('generates only the December-period AGI row for seasonal employers', () => {
    const dates = getConfig('arbetsgivardeklaration').generateDates(2026, makeSettings({
      employer_registered: true,
      employer_seasonal: true,
    }))
    expect(dates).toHaveLength(1)
    // December period, declared 17 January the following year.
    expect(dates[0]).toMatchObject({ day: 17, month: 0, year: 2027, period: '2026-12' })
  })

  it('uses the 26th for AGI when the VAT taxable base is above SEK 40 million', () => {
    const dates = getConfig('arbetsgivardeklaration').generateDates(2026, makeSettings({
      pays_salaries: true,
      vat_taxable_base_over_40m: true,
    }))
    expect(dates.every((date) => date.day === 26)).toBe(true)
  })

  it('keeps the 12th for AGI when the employer does not report VAT', () => {
    const dates = getConfig('arbetsgivardeklaration').generateDates(2026, makeSettings({
      pays_salaries: true,
      vat_registered: false,
      vat_taxable_base_over_40m: true,
    }))

    expect(dates[1].day).toBe(12)
    expect(dates[11].day).toBe(17) // December salaries are declared 17 January
  })
})

describe('storföretag tax payment deadline', () => {
  const config = getConfig('skatteinbetalning')

  it('applies only to employers reporting VAT above SEK 40 million', () => {
    expect(config.condition(makeSettings({ pays_salaries: true }))).toBe(false)
    expect(config.condition(makeSettings({ vat_taxable_base_over_40m: true }))).toBe(false)
    expect(config.condition(makeSettings({
      pays_salaries: true,
      vat_taxable_base_over_40m: true,
      vat_registered: false,
    }))).toBe(false)
    expect(config.condition(makeSettings({
      pays_salaries: true,
      vat_taxable_base_over_40m: true,
    }))).toBe(true)
    // Same registration gate as AGI: attested registration wins.
    expect(config.condition(makeSettings({
      employer_registered: true,
      vat_taxable_base_over_40m: true,
    }))).toBe(true)
    expect(config.condition(makeSettings({
      employer_registered: false,
      pays_salaries: true,
      vat_taxable_base_over_40m: true,
    }))).toBe(false)
    // And the same employee evidence (crm#1790), from the same first month.
    const derived = makeSettings({ salaried_employee_since: '2026-11-03', vat_taxable_base_over_40m: true })
    expect(config.condition(derived)).toBe(true)
    expect(config.generateDates(2026, derived).map((date) => date.period)).toEqual(['2026-11', '2026-12'])
  })

  it('is due the 12th of the following month, the 17th in January', () => {
    const dates = config.generateDates(2026, makeSettings({
      pays_salaries: true,
      vat_taxable_base_over_40m: true,
    }))

    expect(dates).toHaveLength(12)
    expect(dates[0]).toMatchObject({ day: 12, month: 1, year: 2026, period: '2026-01' })
    expect(dates[6]).toMatchObject({ day: 12, month: 7, year: 2026, period: '2026-07' })
    expect(dates[11]).toMatchObject({ day: 17, month: 0, year: 2027, period: '2026-12' })
  })
})

describe('periodic EU sales list deadlines', () => {
  const config = getConfig('periodisk_sammanstallning')

  it('is only applicable when explicitly enabled', () => {
    expect(config.condition(makeSettings())).toBe(false)
    expect(config.condition(makeSettings({ periodisk_sammanstallning_enabled: true }))).toBe(true)
  })

  it('uses the 25th monthly for electronic filing', () => {
    const dates = config.generateDates(2026, makeSettings({
      periodisk_sammanstallning_enabled: true,
    }))
    expect(dates).toHaveLength(12)
    expect(dates[0]).toMatchObject({ day: 25, month: 1, year: 2026, period: '2026-01' })
  })

  it('uses the 20th quarterly for paper filing', () => {
    const dates = config.generateDates(2026, makeSettings({
      periodisk_sammanstallning_enabled: true,
      periodisk_sammanstallning_period: 'quarterly',
      periodisk_sammanstallning_filing_method: 'paper',
    }))
    expect(dates).toHaveLength(4)
    expect(dates[0]).toMatchObject({ day: 20, month: 3, year: 2026, period: '2026-Q1' })
  })
})

describe('kontrolluppgifter: 31 January (SFL 24 kap. 1 §)', () => {
  const config = getConfig('kontrolluppgifter')

  it('is only applicable when explicitly enabled', () => {
    expect(config.condition(makeSettings())).toBe(false)
    expect(config.condition(makeSettings({ kontrolluppgifter_enabled: true }))).toBe(true)
  })

  it('is due 31 January for the previous income year', () => {
    const dates = config.generateDates(2027, makeSettings({ kontrolluppgifter_enabled: true }))
    expect(dates).toHaveLength(1)
    expect(dates[0]).toMatchObject({
      day: 31, month: 0, year: 2027, period: '2026', periodLabel: '2026',
    })
  })

  it('follows the calendar income year even for broken fiscal years', () => {
    // KU reporting follows the income year (SFL 24 kap.), never the
    // räkenskapsår: a broken FY must not shift the period.
    const dates = config.generateDates(2027, makeSettings({
      kontrolluppgifter_enabled: true,
      fiscal_year_start_month: 7,
    }))
    expect(dates[0]).toMatchObject({ day: 31, month: 0, year: 2027, period: '2026' })
  })
})

describe('getKontrolluppgifterLastDay: the kontrolluppgifter row date on a banking day (lag 1930:173 2 §)', () => {
  it('moves a Saturday or Sunday to the Monday and keeps a weekday', () => {
    expect(getKontrolluppgifterLastDay(2026)).toBe('2027-02-01') // Sunday 31 January 2027
    expect(getKontrolluppgifterLastDay(2025)).toBe('2026-02-02') // Saturday 31 January 2026
    expect(getKontrolluppgifterLastDay(2023)).toBe('2024-01-31') // Wednesday
  })

  it('is the day the generator moves the kontrolluppgifter row to', () => {
    for (const incomeYear of [2023, 2024, 2025, 2026, 2027, 2028]) {
      const [row] = getConfig('kontrolluppgifter').generateDates(incomeYear + 1, makeSettings({ kontrolluppgifter_enabled: true }))
      const moved = adjustDeadlineToNextBankingDay(new Date(row.year, row.month, row.day))
      expect(getKontrolluppgifterLastDay(incomeYear), `${incomeYear}`).toBe(formatDateISO(moved))
    }
  })
})

describe('rot_rut_begaran: 31 January after the payment year (Lag 2009:194 8 §)', () => {
  const config = getConfig('rot_rut_begaran')

  it('is only applicable when explicitly enabled', () => {
    expect(config.condition(makeSettings())).toBe(false)
    expect(config.condition(makeSettings({ rot_rut_enabled: true }))).toBe(true)
  })

  it('generates a 31 January row only for years with ROT/RUT payments', () => {
    const settings = makeSettings({
      rot_rut_enabled: true,
      rot_rut_payment_years: [2026],
    })
    expect(config.generateDates(2027, settings)).toEqual([
      { day: 31, month: 0, year: 2027, period: '2026', periodLabel: '2026' },
    ])
    // No payments in 2027 → no row for the 2028 deadline year.
    expect(config.generateDates(2028, settings)).toEqual([])
  })

  it('generates nothing when payment years are unknown (pure-settings contexts)', () => {
    // Backfill detection passes settings without the derived field: the
    // deadline must never be "expected" there, or the nightly cron would
    // regenerate (and status-reset) the company every day.
    const settings = makeSettings({ rot_rut_enabled: true })
    expect(config.generateDates(2027, settings)).toEqual([])
  })
})

describe('long-tail opt-in deadlines', () => {
  it('kvarskatt copies the exact notice date and never applies a banking-day shift', () => {
    const config = getConfig('kvarskatt')
    const settings = makeSettings({
      tax_assessment_notices: [{
        id: 'notice-1',
        fiscalPeriodName: '2029',
        decisionType: 'final',
        paymentDueDate: '2030-03-31',
      }],
    })

    expect(config.condition(settings)).toBe(true)
    expect(config.skipBankingDayAdjustment).toBe(true)
    expect(config.generateDates(2030, settings)).toEqual([{
      day: 31,
      month: 2,
      year: 2030,
      period: 'notice:notice-1',
      periodLabel: 'slutskattebesked, 2029',
      taxAssessmentNoticeId: 'notice-1',
    }])
  })

  describe('from the synced skattekonto (DEADLINES-02)', () => {
    const kvarskatt = { kvarskatt: [{ dueDate: '2027-03-12', amount: 55130 }], fSkatt: [] }

    it('gives a kvarskatt nobody typed its row, on Skatteverket\'s förfallodag with the amount', () => {
      const config = getConfig('kvarskatt')
      const settings = makeSettings({ skattekonto_charges: kvarskatt })
      expect(config.condition(settings)).toBe(true)
      const [instance] = config.generateDates(2027, settings)
      expect(instance).toMatchObject({ day: 12, month: 2, year: 2027, period: 'skattekonto-2027-03-12' })
      expect(instance.periodLabel).toMatch(/^enligt skattekontot: 55\s130\skr$/)
      expect(instance.taxAssessmentNoticeId).toBeUndefined()
      expect(config.generateDates(2026, settings)).toEqual([])
    })

    it('says no amount when the skattekonto does not settle one', () => {
      const settings = makeSettings({ skattekonto_charges: { kvarskatt: [{ dueDate: '2027-03-12', amount: null }], fSkatt: [] } })
      expect(getConfig('kvarskatt').generateDates(2027, settings)[0].periodLabel).toBe('enligt skattekontot')
    })

    it('makes one row of a notice and the skattekonto on the same day: the notice\'s, with the amount', () => {
      const settings = makeSettings({
        tax_assessment_notices: [{ id: 'notice-1', fiscalPeriodName: '2025', decisionType: 'final', paymentDueDate: '2027-03-12' }],
        skattekonto_charges: kvarskatt,
      })
      const instances = getConfig('kvarskatt').generateDates(2027, settings)
      expect(instances).toHaveLength(1)
      expect(instances[0]).toMatchObject({ period: 'notice:notice-1', taxAssessmentNoticeId: 'notice-1' })
      expect(instances[0].periodLabel).toMatch(/^slutskattebesked, 2025: 55\s130\skr$/)
    })

    it('keeps both when the notice and the skattekonto name different days', () => {
      const settings = makeSettings({
        tax_assessment_notices: [{ id: 'notice-1', fiscalPeriodName: '2025', decisionType: 'final', paymentDueDate: '2027-03-26' }],
        skattekonto_charges: kvarskatt,
      })
      expect(getConfig('kvarskatt').generateDates(2027, settings).map((i) => i.period)).toEqual([
        'notice:notice-1',
        'skattekonto-2027-03-12',
      ])
    })

    it('gives F-skatt rows to a company that typed no amount, only for the months Skatteverket debits', () => {
      const config = getConfig('f_skatt')
      const settings = makeSettings({
        preliminary_tax_monthly: null,
        skattekonto_charges: { kvarskatt: [], fSkatt: [{ dueDate: '2027-01-18', amount: 9627 }, { dueDate: '2027-02-12', amount: 9627 }] },
      })
      expect(config.condition(settings)).toBe(true)
      const instances = config.generateDates(2027, settings)
      expect(instances.map(({ day, month, period }) => ({ day, month, period }))).toEqual([
        { day: 18, month: 0, period: '2027-01' },
        { day: 12, month: 1, period: '2027-02' },
      ])
      expect(instances[0].periodLabel).toMatch(/^januari 2027: 9\s627\skr$/)
    })

    it('states Skatteverket\'s amount and förfallodag on the month it debits, and keeps the stated months', () => {
      const settings = makeSettings({
        preliminary_tax_monthly: 5000,
        skattekonto_charges: { kvarskatt: [], fSkatt: [{ dueDate: '2027-02-12', amount: 9627 }] },
      })
      const instances = getConfig('f_skatt').generateDates(2027, settings)
      expect(instances).toHaveLength(12)
      expect(instances[1].periodLabel).toMatch(/^februari 2027: 9\s627\skr$/)
      expect(instances[2]).toMatchObject({ day: 12, month: 2, period: '2027-03', periodLabel: 'mars 2027' })
    })

    it('still needs a debit for F-skatt rows: no stated amount and no skattekonto debit gives none', () => {
      const settings = makeSettings({ preliminary_tax_monthly: null, skattekonto_charges: { kvarskatt: [], fSkatt: [] } })
      expect(getConfig('f_skatt').condition(settings)).toBe(false)
      expect(getConfig('kvarskatt').condition(settings)).toBe(false)
    })
  })

  it('OSS: quarterly, last day of the month after the quarter, opt-in, no banking-day shift', () => {
    const config = getConfig('oss_quarterly')
    expect(config.condition(makeSettings())).toBe(false)
    expect(config.condition(makeSettings({ oss_enabled: true }))).toBe(true)
    // Requires VAT registration.
    expect(config.condition(makeSettings({ oss_enabled: true, vat_registered: false }))).toBe(false)
    expect(config.skipBankingDayAdjustment).toBe(true)

    const dates = config.generateDates(2030, makeSettings({ oss_enabled: true }))
    expect(dates.map(({ day, month, year }) => ({ day, month, year }))).toEqual([
      { day: 30, month: 3, year: 2030 },
      { day: 31, month: 6, year: 2030 },
      { day: 31, month: 9, year: 2030 },
      { day: 31, month: 0, year: 2031 },
    ])
  })

  it('OSS: the reminder says the VAT is paid in euro by the same day (ML 22 kap. 44 §)', () => {
    expect(getConfig('oss_quarterly').description).toMatch(/betalning av momsen i euro senast samma dag/)
  })

  it('IOSS: opt-in alone controls the deadline (Art. 369s does not require Swedish VAT registration)', () => {
    const config = getConfig('ioss_monthly')
    expect(config.condition(makeSettings({ ioss_enabled: true, vat_registered: false }))).toBe(true)
    expect(config.condition(makeSettings({ ioss_enabled: false }))).toBe(false)
  })

  it('IOSS: monthly, last day of the following month, no banking-day shift', () => {
    const config = getConfig('ioss_monthly')
    expect(config.skipBankingDayAdjustment).toBe(true)
    const dates = config.generateDates(2030, makeSettings({ ioss_enabled: true }))
    expect(dates).toHaveLength(12)
    // February 2030 → due 31 March 2030 (a Sunday: the EU deadline stands).
    expect(dates[1]).toMatchObject({ day: 31, month: 2, year: 2030, period: '2030-02' })
    // December 2030 → due 31 January 2031.
    expect(dates[11]).toMatchObject({ day: 31, month: 0, year: 2031, period: '2030-12' })
  })

  it('Intrastat: 10th banking day of the month after the reference month', () => {
    const config = getConfig('intrastat_monthly')
    const dates = config.generateDates(2030, makeSettings({ intrastat_enabled: true }))
    // January 2030 → February 2030: banking days 1,4,5,6,7,8,11,12,13,14.
    expect(dates[0]).toMatchObject({ day: 14, month: 1, year: 2030, period: '2030-01' })
  })

  it('punktskatt, VAT-registered at or below 40 MSEK: the 12th of the second month, 17th in Jan/Aug (SFL 26 kap. 26 §)', () => {
    const config = getConfig('punktskatt_monthly')
    const dates = config.generateDates(2026, makeSettings({ punktskatt_enabled: true, vat_registered: true }))
    expect(dates).toHaveLength(12)
    // The 26 § column "Punktskattedeklaration för redovisningsperioden":
    // "januari ... 12 mars", "juni ... 17 augusti", "november ... 17 januari",
    // "december ... 12 februari".
    expect(dates[0]).toMatchObject({ day: 12, month: 2, year: 2026, period: '2026-01' })
    expect(dates[5]).toMatchObject({ day: 17, month: 7, year: 2026, period: '2026-06' })
    expect(dates[10]).toMatchObject({ day: 17, month: 0, year: 2027, period: '2026-11' })
    expect(dates[11]).toMatchObject({ day: 12, month: 1, year: 2027, period: '2026-12' })
    // The same column a monthly momsdeklaration follows (26 kap. 27 §).
    expect(dates).toEqual(getConfig('moms_monthly').generateDates(2026, makeSettings({ moms_period: 'monthly' })))
  })

  it('punktskatt, VAT-registered above 40 MSEK: the 26th of the following month (SFL 26 kap. 30 §)', () => {
    const config = getConfig('punktskatt_monthly')
    const dates = config.generateDates(2026, makeSettings({
      punktskatt_enabled: true,
      vat_registered: true,
      vat_taxable_base_over_40m: true,
    }))
    expect(dates[0]).toMatchObject({ day: 26, month: 1, year: 2026, period: '2026-01' })
    expect(dates[11]).toMatchObject({ day: 26, month: 0, year: 2027, period: '2026-12' })
  })

  it('punktskatt without VAT: the 12th of the following month, 17th in Jan/Aug (SFL 26 kap. 32 §)', () => {
    const config = getConfig('punktskatt_monthly')
    expect(config.condition(makeSettings({ punktskatt_enabled: true, vat_registered: false }))).toBe(true)
    const dates = config.generateDates(2030, makeSettings({ punktskatt_enabled: true, vat_registered: false }))
    expect(dates[0]).toMatchObject({ day: 12, month: 1, year: 2030, period: '2030-01' })
    expect(dates[6]).toMatchObject({ day: 17, month: 7, year: 2030, period: '2030-07' })
    expect(dates[11]).toMatchObject({ day: 17, month: 0, year: 2031, period: '2030-12' })
  })

  it('fyllnadsinbetalning: 12th of 2nd month over 30k, 3rd of 5th month for the rest (SFL 65 kap. 4 och 6 §§)', () => {
    const config = getConfig('fyllnadsinbetalning')
    // Calendar FY 2030: 12 Feb 2031 and 3 May 2031.
    const dates = config.generateDates(2031, makeSettings({ fyllnadsinbetalning_enabled: true }))
    expect(dates.map(({ day, month, year }) => ({ day, month, year }))).toEqual([
      { day: 12, month: 1, year: 2031 },
      { day: 3, month: 4, year: 2031 },
    ])
    expect(dates[0].period).toBe('2030-over30k')
    expect(dates[1].period).toBe('2030-rest')

    // Broken FY ending June 2030 (start July): 12 Aug 2030 and 3 Nov 2030.
    const broken = config.generateDates(2030, makeSettings({
      fyllnadsinbetalning_enabled: true,
      fiscal_year_start_month: 7,
    }))
    expect(broken.map(({ day, month, year }) => ({ day, month, year }))).toEqual([
      { day: 12, month: 7, year: 2030 },
      { day: 3, month: 10, year: 2030 },
    ])
  })
})

describe('fyllnadsinbetalning for a broken räkenskapsår: the grouped beskattningsår (SFL 3 kap. 5 §)', () => {
  const config = getConfig('fyllnadsinbetalning')

  /** The dates one räkenskapsår gets, moved to a banking day as the generator does. */
  function datesFor(endMonth: number, endYear: number, entity: CompanySettingsForDeadlines['entity_type'] = 'aktiebolag') {
    const settings = makeSettings({
      entity_type: entity,
      fyllnadsinbetalning_enabled: true,
      fiscal_year_start_month: endMonth === 12 ? 1 : endMonth + 1,
    })
    const label = endMonth === 12 ? `${endYear}` : `${endYear - 1}/${endYear}`
    return [endYear, endYear + 1]
      .flatMap((year) => config.generateDates(year, settings))
      .filter((instance: DeadlineInstance) => instance.period.startsWith(`${label}-`))
      .map((instance) => ({
        period: instance.period,
        due: formatDateISO(adjustDeadlineToNextBankingDay(new Date(instance.year, instance.month, instance.day))),
      }))
  }

  it('matches Skatteverket\'s published table for every räkenskapsår ending outside April, June, August and December', () => {
    // "Datum då skatten ska vara betald för att undvika kostnadsränta"
    // (skatteverket.se, Deklarera åt ett aktiebolag eller en ekonomisk
    // förening, and Ränta på skattekontot: "För företag med brutet
    // räkenskapsår gäller datumen i tabellerna"):
    //   Maj-juni 2026            12 augusti 2026   3 november 2026
    //   Juli-augusti 2026        12 oktober 2026   4 januari 2027
    //   September-december 2026  12 februari 2027  3 maj 2027
    //   Januari-april 2027       14 juni 2027      3 september 2027
    const published: Array<[endMonth: number, endYear: number, over30k: string, rest: string]> = [
      [5, 2026, '2026-08-12', '2026-11-03'],
      [7, 2026, '2026-10-12', '2027-01-04'],
      [9, 2026, '2027-02-12', '2027-05-03'],
      [10, 2026, '2027-02-12', '2027-05-03'],
      [11, 2026, '2027-02-12', '2027-05-03'],
      [1, 2027, '2027-06-14', '2027-09-03'],
      [2, 2027, '2027-06-14', '2027-09-03'],
      [3, 2027, '2027-06-14', '2027-09-03'],
    ]
    for (const [endMonth, endYear, over30k, rest] of published) {
      const label = `${endYear - 1}/${endYear}`
      expect(datesFor(endMonth, endYear), `räkenskapsår ending ${endYear}-${endMonth}`).toEqual([
        { period: `${label}-over30k`, due: over30k },
        { period: `${label}-rest`, due: rest },
      ])
    }
  })

  it('keeps the dates of a räkenskapsår that already ends in April, June, August or December', () => {
    expect(datesFor(4, 2027).map(({ due }) => due)).toEqual(['2027-06-14', '2027-09-03'])
    expect(datesFor(6, 2026).map(({ due }) => due)).toEqual(['2026-08-12', '2026-11-03'])
    expect(datesFor(8, 2026).map(({ due }) => due)).toEqual(['2026-10-12', '2027-01-04'])
    expect(datesFor(12, 2026).map(({ due }) => due)).toEqual(['2027-02-12', '2027-05-03'])
  })

  it('groups every juridisk person alike (the ideell förening page publishes the same table)', () => {
    for (const entity of ['ekonomisk_forening', 'ideell_forening', 'bostadsrattsforening'] as const) {
      expect(datesFor(9, 2026, entity), entity).toEqual(datesFor(9, 2026, 'aktiebolag'))
    }
    expect(datesFor(9, 2026, 'ideell_forening').map(({ due }) => due)).toEqual(['2027-02-12', '2027-05-03'])
  })
})

describe('groupedBeskattningsarEndMonth (SFL 3 kap. 5 §)', () => {
  it('maps each räkenskapsår end month to the end of its beskattningsår, as SKV 408 page 20 lists them', () => {
    // SKV 408 utgåva 13, "Ränteberäkning vid brutet räkenskapsår": 1 februari-31
    // januari to 1 april-31 mars count as 1 maj-30 april, 1 juni-31 maj as
    // 1 juli-30 juni, 1 augusti-31 juli as 1 september-31 augusti, and
    // 1 oktober-30 september to 1 december-30 november as 1 januari-31 december.
    expect(Array.from({ length: 12 }, (_, i) => groupedBeskattningsarEndMonth(i + 1))).toEqual([
      4, 4, 4, 4, 6, 6, 8, 8, 12, 12, 12, 12,
    ])
  })
})

describe('inkomstdeklaration_ab: digital filing deadlines', () => {
  const config = getConfig('inkomstdeklaration_ab')

  it('FY end Dec (calendar year) → Aug 1 next year', () => {
    // FY ends Dec 2024, deadline Aug 1, 2025
    const settings = makeSettings({ fiscal_year_start_month: 1 }) // end month = 12
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 1, month: 7, year: 2025 }) // Aug (0-indexed)
  })

  it('FY end Sep → Aug 1 next year', () => {
    // FY start Oct, end Sep. FY ending Sep 2024 → deadline Aug 1, 2025
    const settings = makeSettings({ fiscal_year_start_month: 10 }) // end month = 9
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 1, month: 7, year: 2025 }) // Aug
  })

  it('FY end Oct → Aug 1 next year', () => {
    const settings = makeSettings({ fiscal_year_start_month: 11 }) // end month = 10
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 1, month: 7, year: 2025 }) // Aug
  })

  it('FY end Jan → Dec 1 same year', () => {
    // FY start Feb, end Jan. FY ending Jan 2025 → deadline Dec 1, 2025
    const settings = makeSettings({ fiscal_year_start_month: 2 }) // end month = 1
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 1, month: 11, year: 2025 }) // Dec
  })

  it('FY end Apr → Dec 1 same year', () => {
    const settings = makeSettings({ fiscal_year_start_month: 5 }) // end month = 4
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 1, month: 11, year: 2025 }) // Dec
  })

  it('FY end May → Jan 15 next year', () => {
    // FY ending May 2025 → deadline Jan 15, 2026. So for year=2026:
    const settings = makeSettings({ fiscal_year_start_month: 6 }) // end month = 5
    const dates = config.generateDates(2026, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 15, month: 0, year: 2026 }) // Jan
  })

  it('FY end Jun → Jan 15 next year', () => {
    const settings = makeSettings({ fiscal_year_start_month: 7 }) // end month = 6
    const dates = config.generateDates(2026, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 15, month: 0, year: 2026 }) // Jan
  })

  it('FY end Jul → Apr 1 next year', () => {
    // FY ending Jul 2025 → deadline Apr 1, 2026. So for year=2026:
    const settings = makeSettings({ fiscal_year_start_month: 8 }) // end month = 7
    const dates = config.generateDates(2026, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 1, month: 3, year: 2026 }) // Apr
  })

  it('FY end Aug → Apr 1 next year', () => {
    const settings = makeSettings({ fiscal_year_start_month: 9 }) // end month = 8
    const dates = config.generateDates(2026, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 1, month: 3, year: 2026 }) // Apr
  })

  it('period labels are correct for calendar year', () => {
    const settings = makeSettings({ fiscal_year_start_month: 1 })
    const dates = config.generateDates(2025, settings)
    expect(dates[0].periodLabel).toBe('2024')
  })

  it('period labels are correct for broken fiscal year', () => {
    const settings = makeSettings({ fiscal_year_start_month: 5 }) // end month = 4
    const dates = config.generateDates(2025, settings)
    expect(dates[0].periodLabel).toMatch(/2024\/2025|2025/)
  })
})

describe('arsstamma: 6 months after FY end (ABL 7:10)', () => {
  const config = getConfig('arsstamma')

  it('applies only to aktiebolag', () => {
    expect(config.condition(makeSettings())).toBe(true)
    expect(config.condition(makeSettings({ entity_type: 'enskild_firma' }))).toBe(false)
  })

  it('FY end Dec (calendar year) → Jun 30 next year', () => {
    const dates = config.generateDates(2026, makeSettings({ fiscal_year_start_month: 1 }))
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 30, month: 5, year: 2026, period: '2025' })
  })

  it('FY end Apr → Oct 31 same year, broken-FY period label', () => {
    const dates = config.generateDates(2026, makeSettings({ fiscal_year_start_month: 5 }))
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 31, month: 9, year: 2026, period: '2025/2026' })
  })

  it('uses the last day of the deadline month (handles Feb)', () => {
    // FY end Aug 2026 → +6 months = Feb 2027
    const dates = config.generateDates(2027, makeSettings({ fiscal_year_start_month: 9 }))
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 28, month: 1, year: 2027 })
  })

  it('no bokslut deadline type exists anymore', () => {
    expect(TAX_DEADLINE_CONFIGS.find((c) => (c.type as string) === 'bokslut')).toBeUndefined()
  })
})

describe('arsredovisning: 7 months after FY end (ÅRL 8 kap. 6 §)', () => {
  const config = getConfig('arsredovisning')

  it('FY end Dec (calendar year) → Jul 31 next year', () => {
    const settings = makeSettings({ fiscal_year_start_month: 1 })
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    // Dec + 7 months = July (month index 6)
    expect(dates[0]).toMatchObject({ day: 31, month: 6, year: 2025 })
  })

  it('FY end Jun → Jan 31 next year', () => {
    // FY end Jun 2024 → +7 months = Jan 2025
    const settings = makeSettings({ fiscal_year_start_month: 7 }) // end month = 6
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 31, month: 0, year: 2025 }) // Jan 31
  })

  it('FY end Apr → Nov 30 same year', () => {
    // FY end Apr 2025 → +7 months = Nov 2025
    const settings = makeSettings({ fiscal_year_start_month: 5 }) // end month = 4
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 30, month: 10, year: 2025 }) // Nov 30
  })

  it('FY end Mar → Oct 31 same year', () => {
    // FY end Mar 2025 → +7 months = Oct 2025
    const settings = makeSettings({ fiscal_year_start_month: 4 }) // end month = 3
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 31, month: 9, year: 2025 }) // Oct 31
  })

  it('FY end Aug → Mar 31 next year', () => {
    // FY end Aug 2024 → +7 months = Mar 2025
    const settings = makeSettings({ fiscal_year_start_month: 9 }) // end month = 8
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0]).toMatchObject({ day: 31, month: 2, year: 2025 }) // Mar 31
  })

  it('uses last day of deadline month (handles Feb)', () => {
    // FY end Jul 2024 → +7 months = Feb 2025
    const settings = makeSettings({ fiscal_year_start_month: 8 }) // end month = 7
    const dates = config.generateDates(2025, settings)
    expect(dates.length).toBe(1)
    expect(dates[0].month).toBe(1) // Feb
    expect(dates[0].day).toBe(28) // 2025 is not a leap year
  })
})

describe('ekonomisk förening: juridisk person deadlines with the association wording', () => {
  const ekf = (over: Partial<Parameters<typeof makeSettings>[0]> = {}) =>
    makeSettings({ entity_type: 'ekonomisk_forening', ...over })

  it('files INK2 on the same digital schedule as an aktiebolag, under its own rule', () => {
    const ab = getConfig('inkomstdeklaration_ab')
    const forening = getConfig('inkomstdeklaration_ekonomisk_forening')
    expect(ab.condition(ekf())).toBe(false)
    expect(forening.condition(ekf())).toBe(true)
    expect(forening.condition(makeSettings({ entity_type: 'aktiebolag' }))).toBe(false)
    expect(forening.condition(makeSettings({ entity_type: 'ideell_forening' }))).toBe(false)
    for (const month of [1, 5, 7, 9]) {
      expect(forening.generateDates(2027, ekf({ fiscal_year_start_month: month }))).toEqual(
        ab.generateDates(2027, makeSettings({ entity_type: 'aktiebolag', fiscal_year_start_month: month })),
      )
    }
    expect(forening.titleTemplate).toContain('Inkomstdeklaration 2')
  })

  it('sends årsredovisning and revisionsberättelse to Bolagsverket seven months after year end (ÅRL 8 kap. 3 and 6 §§)', () => {
    const ab = getConfig('arsredovisning')
    const forening = getConfig('arsredovisning_ekonomisk_forening')
    expect(ab.condition(ekf())).toBe(false)
    expect(forening.condition(ekf())).toBe(true)
    expect(forening.generateDates(2027, ekf())[0]).toMatchObject({ day: 31, month: 6, year: 2027, period: '2026' })
    expect(forening.generateDates(2027, ekf({ fiscal_year_start_month: 7 }))).toEqual(
      ab.generateDates(2027, makeSettings({ entity_type: 'aktiebolag', fiscal_year_start_month: 7 })),
    )
    expect(forening.titleTemplate).toContain('revisionsberättelse')
    // The month after the stämma is 8 kap. 3 §; the seven months is the förseningsavgift of 8 kap. 6 §.
    expect(forening.description).toContain('senast en månad efter att föreningsstämman fastställt balans- och resultaträkningen')
    expect(forening.description).toContain('(ÅRL 8 kap. 3 och 6 §§)')
  })

  it('starts the Bolagsverket filing duty with fiscal years beginning 1 January 2025', () => {
    const forening = getConfig('arsredovisning_ekonomisk_forening')
    const ab = getConfig('arsredovisning')
    // Calendar year 2024 (deadline July 2025) predates the general duty.
    expect(forening.generateDates(2025, ekf())).toEqual([])
    expect(ab.generateDates(2025, makeSettings({ entity_type: 'aktiebolag' }))).toHaveLength(1)
    // Calendar year 2025 (deadline July 2026) is the first one filed.
    expect(forening.generateDates(2026, ekf())[0]).toMatchObject({ day: 31, month: 6, year: 2026, period: '2025' })
    // Brutet räkenskapsår 2024-07-01..2025-06-30 (deadline January 2026)
    // started before the cut-off; 2025-07-01..2026-06-30 (January 2027) did not.
    expect(forening.generateDates(2026, ekf({ fiscal_year_start_month: 7 }))).toEqual([])
    expect(forening.generateDates(2027, ekf({ fiscal_year_start_month: 7 }))).toHaveLength(1)
  })

  it('holds the ordinarie föreningsstämma within six months of year end (EFL 6 kap. 9 §)', () => {
    const ab = getConfig('arsstamma')
    const forening = getConfig('foreningsstamma')
    expect(ab.condition(ekf())).toBe(false)
    expect(forening.condition(ekf())).toBe(true)
    expect(forening.generateDates(2027, ekf())[0]).toMatchObject({ day: 30, month: 5, year: 2027, period: '2026' })
    expect(forening.generateDates(2027, ekf({ fiscal_year_start_month: 5 }))).toEqual(
      ab.generateDates(2027, makeSettings({ entity_type: 'aktiebolag', fiscal_year_start_month: 5 })),
    )
    expect(forening.description).toContain('EFL 6 kap. 9 §')
  })

  it('gives an ekonomisk förening one INK2 row, the one the product prepares', () => {
    const ink2 = getApplicableDeadlineConfigs(ekf()).filter((c) => c.type === 'inkomstdeklaration_ekonomisk_forening')
    expect(ink2).toHaveLength(1)
    expect(ink2[0].titleTemplate).toBe('Inkomstdeklaration 2 {periodLabel}')
  })

  it('never offers the enskild firma or ideell förening rules to an ekonomisk förening', () => {
    expect(getConfig('inkomstdeklaration_ef').condition(ekf())).toBe(false)
    // Helårsmoms follows the juridisk person schedule (SFL 26 kap. 33 §).
    const yearly = getConfig('moms_yearly')
    expect(yearly.generateDates(2027, ekf({ moms_period: 'yearly', vat_filing_method: 'paper' }))[0]).toMatchObject(
      yearly.generateDates(2027, makeSettings({ entity_type: 'aktiebolag', moms_period: 'yearly', vat_filing_method: 'paper' }))[0],
    )
  })
})

describe('bostadsrättsförening: an ekonomisk förening (BRL 1 kap. 1 §) with the same statutory deadlines', () => {
  const brf = (over: Partial<Parameters<typeof makeSettings>[0]> = {}) =>
    makeSettings({ entity_type: 'bostadsrattsforening', ...over })
  const typesFor = (settings: CompanySettingsForDeadlines) =>
    getApplicableDeadlineConfigs(settings).map((c) => c.type)

  it('files INK2 on the ekonomisk förening schedule, prepared outside Accounted', () => {
    // "Alla bostadsrättsföreningar ska lämna in Inkomstdeklaration 2."
    // (skatteverket.se, Deklarera åt en bostadsrättsförening)
    const ink2 = getApplicableDeadlineConfigs(brf()).filter((c) => c.type === 'inkomstdeklaration_ekonomisk_forening')
    expect(ink2).toHaveLength(1)
    expect(ink2[0].titleTemplate).toBe('Inkomstdeklaration 2 {periodLabel} (upprättas utanför Accounted)')
    expect(ink2[0].description).toContain('upprättas utanför Accounted')
    expect(ink2[0].linkedReportType).toBeNull()
    expect(ink2[0].priority).toBe('critical')
    const forening = getConfig('inkomstdeklaration_ekonomisk_forening')
    for (const month of [1, 5, 7, 9]) {
      expect(ink2[0].generateDates(2027, brf({ fiscal_year_start_month: month }))).toEqual(
        forening.generateDates(2027, makeSettings({ entity_type: 'ekonomisk_forening', fiscal_year_start_month: month })),
      )
    }
    // Calendar year 2026: 1 August 2027 (moved to Monday 2 August by the generator).
    expect(ink2[0].generateDates(2027, brf())).toEqual([
      expect.objectContaining({ day: 1, month: 7, year: 2027, period: '2026' }),
    ])
  })

  it('files årsredovisning and revisionsberättelse with Bolagsverket and holds the föreningsstämma like an ekonomisk förening', () => {
    const types = typesFor(brf())
    expect(types).toEqual(expect.arrayContaining(['arsredovisning_ekonomisk_forening', 'foreningsstamma']))
    for (const type of ['arsredovisning_ekonomisk_forening', 'foreningsstamma'] as const) {
      const config = getConfig(type)
      for (const year of [2026, 2027]) {
        expect(config.generateDates(year, brf({ fiscal_year_start_month: 7 })), `${type} ${year}`).toEqual(
          config.generateDates(year, makeSettings({ entity_type: 'ekonomisk_forening', fiscal_year_start_month: 7 })),
        )
      }
    }
    expect(getConfig('foreningsstamma').generateDates(2027, brf())[0]).toMatchObject({ day: 30, month: 5, year: 2027, period: '2026' })
    expect(getConfig('arsredovisning_ekonomisk_forening').generateDates(2027, brf())[0]).toMatchObject({ day: 31, month: 6, year: 2027, period: '2026' })
  })

  it('gets none of the aktiebolag, enskild firma or ideell förening rows', () => {
    const types = typesFor(brf())
    for (const type of ['inkomstdeklaration_ab', 'arsredovisning', 'arsstamma', 'inkomstdeklaration_ef', 'inkomstdeklaration_ideell_forening']) {
      expect(types, type).not.toContain(type)
    }
  })

  // The BRF INK2 row shares its type with the ekonomisk förening row on
  // purpose: redate_fiscal_period, delete_empty_fiscal_period, the
  // årsredovisning flow's INK2 lookup and the calendar export name the type,
  // so a row of another type would fall out of all of them. Two configs of
  // one type are safe only while no company gets both.
  it('shares its type with the ekonomisk förening INK2 row, and no form gets both', () => {
    const counts = new Map<string, number>()
    for (const config of TAX_DEADLINE_CONFIGS) counts.set(config.type, (counts.get(config.type) ?? 0) + 1)
    // The ideell förening's INK3 row and its särskild uppgift row share a
    // type too (deadline-config-ink3.test.ts).
    expect([...counts].filter(([, n]) => n > 1).map(([type]) => type)).toEqual([
      'inkomstdeklaration_ekonomisk_forening',
      'inkomstdeklaration_ideell_forening',
    ])

    for (const entity of ENTITY_TYPES) {
      for (const answer of [null, true, false]) {
        const types = typesFor(
          makeSettings({
            entity_type: entity,
            moms_period: 'monthly',
            pays_salaries: true,
            employer_registered: true,
            vat_has_eu_trade: true,
            periodisk_sammanstallning_enabled: true,
            kontrolluppgifter_enabled: true,
            rot_rut_enabled: true,
            oss_enabled: true,
            ioss_enabled: true,
            intrastat_enabled: true,
            punktskatt_enabled: true,
            fyllnadsinbetalning_enabled: true,
            income_return_required: answer,
          }),
        )
        expect(types.length, `${entity} ${answer}`).toBe(new Set(types).size)
      }
    }
  })

  it('leaves the aktiebolag, enskild firma and ideell förening without the förening rows', () => {
    for (const entity of ['aktiebolag', 'enskild_firma', 'ideell_forening'] as const) {
      const types = typesFor(makeSettings({ entity_type: entity }))
      for (const type of ['inkomstdeklaration_ekonomisk_forening', 'arsredovisning_ekonomisk_forening', 'foreningsstamma']) {
        expect(types, `${entity}: ${type}`).not.toContain(type)
      }
    }
  })
})

describe('getAgiFilingDueDate (a month the deadline list has no row for)', () => {
  const SMALL = { vat_registered: true, vat_taxable_base_over_40m: false }
  const LARGE = { vat_registered: true, vat_taxable_base_over_40m: true }

  it('is the 12th of the following month, the 17th in January and August, on a banking day', () => {
    expect(getAgiFilingDueDate(2026, 9, SMALL)).toBe('2026-10-12')
    expect(getAgiFilingDueDate(2026, 7, SMALL)).toBe('2026-08-17')
    // 12 December 2026 is a Saturday, 17 January 2027 a Sunday.
    expect(getAgiFilingDueDate(2026, 11, SMALL)).toBe('2026-12-14')
    expect(getAgiFilingDueDate(2026, 12, SMALL)).toBe('2027-01-18')
  })

  it('is the 26th above the SEK 40M VAT taxable base, later than the tax is paid', () => {
    expect(getAgiFilingDueDate(2026, 10, LARGE)).toBe('2026-11-26')
    expect(getAgiPaymentDueDate(2026, 10, LARGE)).toBe('2026-11-12')
  })

  it('has no answer for a month that does not exist', () => {
    expect(getAgiFilingDueDate(2026, 13, SMALL)).toBeNull()
  })
})

describe('getAgiPaymentDueDate (the tax payment panel and Betala via banken)', () => {
  const SMALL = { vat_registered: true, vat_taxable_base_over_40m: false }
  const LARGE = { vat_registered: true, vat_taxable_base_over_40m: true }

  it('is the 12th of the following month on a banking day', () => {
    expect(getAgiPaymentDueDate(2026, 9, SMALL)).toBe('2026-10-12')
  })

  it('moves a 12th on a Saturday to the Monday', () => {
    // 12 September 2026 is a Saturday.
    expect(getAgiPaymentDueDate(2026, 8, SMALL)).toBe('2026-09-14')
  })

  it('is the 17th in August up to the SEK 40M VAT taxable base, the 12th above it', () => {
    expect(getAgiPaymentDueDate(2026, 7, SMALL)).toBe('2026-08-17')
    expect(getAgiPaymentDueDate(2026, 7, LARGE)).toBe('2026-08-12')
  })

  it('is the 17th in January for everyone, moved off a Sunday', () => {
    // 17 January 2027 is a Sunday.
    expect(getAgiPaymentDueDate(2026, 12, SMALL)).toBe('2027-01-18')
    expect(getAgiPaymentDueDate(2026, 12, LARGE)).toBe('2027-01-18')
  })

  it('has no answer for a month that does not exist', () => {
    expect(getAgiPaymentDueDate(2026, 13, SMALL)).toBeNull()
  })
})

describe('fyllnadsinbetalningDays and fSkattPaymentWindow (SFL 3 kap. 5 §, 62 kap. 4 §, 65 kap. 4 och 6 §§)', () => {
  const AB = { entity_type: 'aktiebolag' as const }

  it('gives a calendar year 12 February and 3 May, and F-skatt paid February to January', () => {
    expect(fyllnadsinbetalningDays(12, 2026, AB)).toEqual({
      over30k: { day: 12, month: 1, year: 2027 },
      rest: { day: 3, month: 4, year: 2027 },
    })
    expect(fSkattPaymentWindow(12, 2026, AB)).toEqual({ from: '2026-02-01', to: '2027-01-31' })
  })

  it('counts a räkenskapsår ending in October from the calendar year it is grouped into', () => {
    expect(fyllnadsinbetalningDays(10, 2026, AB)).toEqual(fyllnadsinbetalningDays(12, 2026, AB))
    expect(fSkattPaymentWindow(10, 2026, AB)).toEqual({ from: '2026-02-01', to: '2027-01-31' })
  })

  it('pays the F-skatt of a year ending in April from June to May', () => {
    expect(fSkattPaymentWindow(4, 2027, AB)).toEqual({ from: '2026-06-01', to: '2027-05-31' })
    expect(fyllnadsinbetalningDays(4, 2027, AB)).toEqual({
      over30k: { day: 12, month: 5, year: 2027 },
      rest: { day: 3, month: 8, year: 2027 },
    })
  })
})
