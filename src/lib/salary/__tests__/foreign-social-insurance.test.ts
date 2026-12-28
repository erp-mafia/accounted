import { describe, expect, it } from 'vitest'
import { payslipPaidDays } from '../deviation-period'
import {
  FOREIGN_SOCIAL_INSURANCE_CATEGORY,
  FOREIGN_SOCIAL_INSURANCE_FROM_REQUIRED,
  FOREIGN_SOCIAL_INSURANCE_ORDER,
  FOREIGN_SOCIAL_INSURANCE_TO_REQUIRED,
  certificateCoverage,
  foreignSocialInsuranceIssueFromDbError,
  foreignSocialInsurancePatch,
  validateForeignSocialInsurance,
} from '../foreign-social-insurance'
import { isNoUnderlagCategory, noUnderlagAvgiftError } from '../no-underlag-category'

const dates = (from: string | null, to: string | null) => ({ foreign_social_insurance_from: from, foreign_social_insurance_to: to })
const december = { start: '2026-12-01', end: '2026-12-31' }

describe('certificateCoverage', () => {
  const coverage = (
    from: string | null,
    to: string | null,
    employment: { employment_start?: string; employment_end?: string | null } = {},
    days = december,
  ) => certificateCoverage({ employment_start: '2026-01-01', ...employment, ...dates(from, to) }, days)

  it('covers a month only when it is valid on the first and the last day', () => {
    expect(coverage('2026-12-01', '2026-12-31')).toBe('whole')
    expect(coverage('2026-12-02', '2026-12-31')).toBe('part')
    expect(coverage('2026-12-01', '2026-12-30')).toBe('part')
    expect(coverage('2026-12-10', '2026-12-20')).toBe('part')
  })

  it('has run out from the month after its last day, and says nothing before its first', () => {
    expect(coverage('2026-01-01', '2026-11-30')).toBe('expired')
    expect(coverage('2026-01-01', '2026-12-01')).toBe('part')
    expect(coverage('2027-01-01', '2027-12-31')).toBe('none')
    expect(coverage(null, null)).toBe('none')
  })

  it('covers part of the pay when it begins or ends among the other days paid for', () => {
    const november = { start: '2026-11-01', end: '2026-11-30' }
    const withDecember = (from: string, to = '2027-12-31') =>
      certificateCoverage({ employment_start: '2026-01-01', ...dates(from, to) }, november, [december])
    expect(withDecember('2026-12-01')).toBe('part')
    expect(withDecember('2026-12-15')).toBe('part')
    expect(withDecember('2026-12-10', '2026-12-20')).toBe('part')
    expect(withDecember('2027-01-01')).toBe('none')
  })

  it('counts only the days in the employment', () => {
    expect(coverage('2026-12-25', '2027-12-24', { employment_start: '2026-12-25' })).toBe('whole')
    expect(coverage('2026-12-25', '2027-12-24', { employment_start: '2026-12-24' })).toBe('part')
    expect(coverage('2026-01-01', '2026-12-15', { employment_end: '2026-12-15' })).toBe('whole')
    // Final pay the month after the last day is for the last day.
    expect(coverage('2026-01-01', '2026-11-30', { employment_end: '2026-11-30' })).toBe('whole')
    expect(coverage('2026-01-01', '2026-11-29', { employment_end: '2026-11-30' })).toBe('expired')
  })

  it('reads the days the payslip pays for: the month of a fixed salary, the hours of hourly pay', () => {
    const run = { period_year: 2026, period_month: 12, deviation_period_start: '2026-11-01', deviation_period_end: '2026-11-30' }
    expect(coverage('2026-01-01', '2026-11-30', {}, payslipPaidDays('monthly', run))).toBe('expired')
    expect(coverage('2026-01-01', '2026-11-30', {}, payslipPaidDays('hourly', run))).toBe('whole')
  })
})

describe('validateForeignSocialInsurance', () => {
  it('takes both dates in order, one day included, or neither', () => {
    expect(validateForeignSocialInsurance(dates('2026-12-01', '2027-11-30'))).toEqual([])
    expect(validateForeignSocialInsurance(dates('2026-12-01', '2026-12-01'))).toEqual([])
    expect(validateForeignSocialInsurance(dates(null, null))).toEqual([])
    expect(validateForeignSocialInsurance({})).toEqual([])
  })

  it('names the date that is missing or wrong', () => {
    expect(validateForeignSocialInsurance(dates('2026-12-01', null))).toEqual([
      { field: 'foreign_social_insurance_to', message: FOREIGN_SOCIAL_INSURANCE_TO_REQUIRED },
    ])
    expect(validateForeignSocialInsurance(dates(null, '2026-12-01'))).toEqual([
      { field: 'foreign_social_insurance_from', message: FOREIGN_SOCIAL_INSURANCE_FROM_REQUIRED },
    ])
    expect(validateForeignSocialInsurance(dates('2026-12-02', '2026-12-01'))).toEqual([
      { field: 'foreign_social_insurance_to', message: FOREIGN_SOCIAL_INSURANCE_ORDER },
    ])
  })

  it('reads the refusal of the database, and no other', () => {
    const refused = (constraint: string, code = '23514') => ({
      code,
      message: `new row for relation "employees" violates check constraint "${constraint}"`,
    })
    expect(foreignSocialInsuranceIssueFromDbError(refused('employees_foreign_social_insurance_dates_check'))?.field).toBe(
      'foreign_social_insurance_to',
    )
    expect(foreignSocialInsuranceIssueFromDbError(refused('employees_jamkning_dates_check'))).toBeNull()
    expect(foreignSocialInsuranceIssueFromDbError(refused('employees_foreign_social_insurance_dates_check', '23505'))).toBeNull()
    expect(foreignSocialInsuranceIssueFromDbError(null)).toBeNull()
  })
})

describe('foreignSocialInsurancePatch', () => {
  const form = (from: string | null, to: string | null, over: { f_skatt_status?: string; sports_compensation?: boolean } = {}) => ({
    f_skatt_status: 'a_skatt',
    sports_compensation: false,
    ...dates(from, to),
    ...over,
  })
  const stored = dates('2026-01-01', '2026-12-31')

  it('sends both dates when one changed, and nulls when the certificate is gone', () => {
    expect(foreignSocialInsurancePatch(form('2026-01-01', '2027-12-31'), stored)).toEqual(dates('2026-01-01', '2027-12-31'))
    expect(foreignSocialInsurancePatch(form(null, null), stored)).toEqual(dates(null, null))
  })

  it('sends nothing when nothing changed, or when the form did not ask', () => {
    expect(foreignSocialInsurancePatch(form('2026-01-01', '2026-12-31'), stored)).toEqual({})
    expect(foreignSocialInsurancePatch(form(null, null), {})).toEqual({})
    expect(foreignSocialInsurancePatch(form(null, null, { f_skatt_status: 'f_skatt' }), stored)).toEqual({})
    expect(foreignSocialInsurancePatch(form(null, null, { sports_compensation: true }), stored)).toEqual({})
  })
})

describe('the categories without underlag', () => {
  it('are idrottsersättning and the certificate, each with its own way out', () => {
    expect(isNoUnderlagCategory(FOREIGN_SOCIAL_INSURANCE_CATEGORY)).toBe(true)
    expect(noUnderlagAvgiftError(FOREIGN_SOCIAL_INSURANCE_CATEGORY)).toContain('A1-intyg')
    expect(noUnderlagAvgiftError('sports_compensation')).toContain('Idrottsersättning')
    for (const category of ['standard', 'reduced_65plus', 'youth', 'vaxa_stod', 'exempt', null, undefined]) {
      expect(isNoUnderlagCategory(category)).toBe(false)
      expect(noUnderlagAvgiftError(category)).toBeNull()
    }
  })
})
