import { afterEach, describe, expect, it, vi } from 'vitest'
import { CompanySetupSchema, planCompanySetup } from '../onboarding-input'

const base = {
  name: 'Testbolaget AB',
  entity_type: 'aktiebolag' as const,
  org_number: '5560000001',
  vat_registered: true,
  moms_period: 'quarterly' as const,
  accounting_method: 'accrual' as const,
  f_skatt: true,
}

describe('CompanySetupSchema', () => {
  it('accepts a complete aktiebolag setup', () => {
    expect(CompanySetupSchema.safeParse(base).success).toBe(true)
  })

  it('refuses a VAT-registered company without a moms_period (silent zero-deadline trap)', () => {
    const result = CompanySetupSchema.safeParse({ ...base, moms_period: undefined })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join('.') === 'moms_period')).toBe(true)
    }
  })

  it('refuses a moms_period on a company that is not VAT-registered', () => {
    const result = CompanySetupSchema.safeParse({ ...base, vat_registered: false })
    expect(result.success).toBe(false)
  })

  it('accepts a non-VAT company with no moms_period', () => {
    const result = CompanySetupSchema.safeParse({ ...base, vat_registered: false, moms_period: undefined })
    expect(result.success).toBe(true)
  })

  it('defaults an omitted accounting_method by form and flags it in the plan', () => {
    // Minimal-input decision 2026-08-26: orgnr + moms period is the whole ask.
    const ab = CompanySetupSchema.safeParse({ ...base, accounting_method: undefined })
    expect(ab.success).toBe(true)
    if (ab.success) {
      const plan = planCompanySetup(ab.data)
      expect(plan.ok).toBe(true)
      if (plan.ok) {
        expect(plan.resolved).toEqual({ accountingMethod: 'accrual', accountingMethodDefaulted: true })
        expect(plan.input.settings.accounting_method).toBe('accrual')
      }
    }

    const ef = CompanySetupSchema.safeParse({
      ...base,
      entity_type: 'enskild_firma',
      accounting_method: undefined,
    })
    expect(ef.success).toBe(true)
    if (ef.success) {
      const plan = planCompanySetup(ef.data)
      expect(plan.ok && plan.resolved.accountingMethod).toBe('cash')
    }
  })

  it('an explicit accounting_method always wins over the form default', () => {
    const parsed = CompanySetupSchema.safeParse({ ...base, accounting_method: 'cash' })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      const plan = planCompanySetup(parsed.data)
      expect(plan.ok && plan.resolved.accountingMethod).toBe('cash')
      expect(plan.ok && plan.resolved.accountingMethodDefaulted).toBe(false)
    }
  })

  it('refuses a VAT-registered company without an org number (invoice momsregistreringsnummer)', () => {
    const result = CompanySetupSchema.safeParse({ ...base, org_number: undefined })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join('.') === 'org_number')).toBe(true)
    }
  })

  it('accepts a non-VAT company without an org number', () => {
    const result = CompanySetupSchema.safeParse({
      ...base,
      org_number: undefined,
      vat_registered: false,
      moms_period: undefined,
    })
    expect(result.success).toBe(true)
  })

  it('refuses an omitted f_skatt: F-skatt approval is never assumed', () => {
    const result = CompanySetupSchema.safeParse({ ...base, f_skatt: undefined })
    expect(result.success).toBe(false)
  })

  it('refuses an enskild firma first fiscal year that does not end on 31 December', () => {
    const result = CompanySetupSchema.safeParse({
      ...base,
      entity_type: 'enskild_firma',
      first_fiscal_year: { start: '2026-03-15', end: '2027-06-30' },
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join('.') === 'first_fiscal_year.end')).toBe(true)
    }
  })

  it('refuses a malformed organisationsnummer', () => {
    const result = CompanySetupSchema.safeParse({ ...base, org_number: '1234' })
    expect(result.success).toBe(false)
  })
})

describe('planCompanySetup', () => {
  it('produces the wizard-shaped settings and a calendar-year period by default', () => {
    const plan = planCompanySetup(CompanySetupSchema.parse(base))
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    const year = new Date().getFullYear()
    expect(plan.fiscalPeriod.startDate).toBe(`${year}-01-01`)
    expect(plan.fiscalPeriod.endDate).toBe(`${year}-12-31`)
    expect(plan.input.settings).toMatchObject({
      entity_type: 'aktiebolag',
      company_name: 'Testbolaget AB',
      org_number: '5560000001',
      vat_registered: true,
      vat_number: 'SE556000000101',
      moms_period: 'quarterly',
      accounting_method: 'accrual',
      f_skatt: true,
      fiscal_year_start_month: 1,
      is_first_fiscal_year: false,
    })
  })

  it('forces enskild firma onto the calendar year regardless of the requested start month', () => {
    const plan = planCompanySetup(
      CompanySetupSchema.parse({ ...base, entity_type: 'enskild_firma', fiscal_year_start_month: 7 })
    )
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.input.settings.fiscal_year_start_month).toBe(1)
    expect(plan.fiscalPeriod.startDate.endsWith('-01-01')).toBe(true)
  })

  it('uses the first fiscal year dates and derives the start month from its end', () => {
    const plan = planCompanySetup(
      CompanySetupSchema.parse({
        ...base,
        first_fiscal_year: { start: '2026-03-15', end: '2027-06-30' },
      })
    )
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.fiscalPeriod).toMatchObject({ startDate: '2026-03-15', endDate: '2027-06-30' })
    expect(plan.fiscalPeriod.name).toContain('Första räkenskapsåret')
    expect(plan.input.settings.fiscal_year_start_month).toBe(7)
    expect(plan.input.settings.is_first_fiscal_year).toBe(true)
  })

  it('keeps an enskild firma on the calendar year through a first fiscal year ending 31 December', () => {
    const plan = planCompanySetup(
      CompanySetupSchema.parse({
        ...base,
        entity_type: 'enskild_firma',
        first_fiscal_year: { start: '2026-03-15', end: '2026-12-31' },
      })
    )
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.fiscalPeriod).toMatchObject({ startDate: '2026-03-15', endDate: '2026-12-31' })
    expect(plan.input.settings.fiscal_year_start_month).toBe(1)
  })

  it('carries f_skatt=false through instead of defaulting to approved', () => {
    const plan = planCompanySetup(CompanySetupSchema.parse({ ...base, f_skatt: false }))
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.input.settings.f_skatt).toBe(false)
  })

  it('rejects a first fiscal year longer than 18 months', () => {
    const plan = planCompanySetup(
      CompanySetupSchema.parse({
        ...base,
        first_fiscal_year: { start: '2026-01-01', end: '2027-12-31' },
      })
    )
    expect(plan.ok).toBe(false)
  })

  it.each(['aktiebolag', 'enskild_firma'] as const)(
    'takes the first year of an %s registered on 31 December, that one day or extended',
    (entity_type) => {
      for (const end of ['2026-12-31', '2027-12-31']) {
        const plan = planCompanySetup(
          CompanySetupSchema.parse({ ...base, entity_type, first_fiscal_year: { start: '2026-12-31', end } }),
        )
        expect(plan.ok && plan.input.fiscalPeriod, end).toMatchObject({ startDate: '2026-12-31', endDate: end })
      }
    },
  )

  it('gives a broken-year company the year running today, not the next one', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2027-01-15T12:00:00'))
      const plan = planCompanySetup(CompanySetupSchema.parse({ ...base, fiscal_year_start_month: 7 }))
      expect(plan.ok).toBe(true)
      if (!plan.ok) return
      expect(plan.fiscalPeriod).toMatchObject({
        startDate: '2026-07-01',
        endDate: '2027-06-30',
        name: 'Räkenskapsår 2026/2027',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves vat_number null and moms_period null for a non-VAT company', () => {
    const plan = planCompanySetup(
      CompanySetupSchema.parse({ ...base, vat_registered: false, moms_period: undefined })
    )
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.input.settings.vat_number).toBeNull()
    expect(plan.input.settings.moms_period).toBeNull()
  })
})

describe('CompanySetupSchema: ideell_forening', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is refused while the creation flag is off', () => {
    vi.stubEnv('NEXT_PUBLIC_IDEELL_FORENING_ENABLED', '')
    const result = CompanySetupSchema.safeParse({
      name: 'SS Testklubb',
      entity_type: 'ideell_forening',
      org_number: '8144334458',
      vat_registered: false,
      f_skatt: false,
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.map((i) => i.path.join('.'))).toContain('entity_type')
    }
  })

  it('defaults to accrual and keeps a broken fiscal year once enabled', () => {
    vi.stubEnv('NEXT_PUBLIC_IDEELL_FORENING_ENABLED', 'true')
    const setup = CompanySetupSchema.parse({
      name: 'SS Testklubb',
      entity_type: 'ideell_forening',
      org_number: '8144334458',
      vat_registered: false,
      f_skatt: false,
      fiscal_year_start_month: 7,
    })
    const plan = planCompanySetup(setup)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.resolved).toEqual({ accountingMethod: 'accrual', accountingMethodDefaulted: true })
    expect(plan.input.settings.fiscal_year_start_month).toBe(7)
    expect(plan.input.entityType).toBe('ideell_forening')
  })
})
