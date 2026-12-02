import { describe, it, expect } from 'vitest'
import { payslipVacationBalance, payslipVacationBalanceLines } from '../vacation-balance-lines'

const stored = { vacation_year_start: '2026-01-01', paid_days: 18, paid_days_off: 18, saved_days: 0, unpaid_days: 0 }

describe('payslipVacationBalance', () => {
  it('reads the stored balance of an approved, paid, booked or corrected run', () => {
    for (const status of ['approved', 'paid', 'booked', 'corrected']) {
      expect(payslipVacationBalance(status, stored)).toEqual(stored)
    }
  })

  it('reads none for a draft or a run in review, whatever the row carries', () => {
    expect(payslipVacationBalance('draft', stored)).toBeNull()
    expect(payslipVacationBalance('review', stored)).toBeNull()
  })

  it('reads none for a missing or malformed value rather than print a wrong figure', () => {
    expect(payslipVacationBalance('booked', null)).toBeNull()
    expect(payslipVacationBalance('booked', undefined)).toBeNull()
    expect(payslipVacationBalance('booked', [])).toBeNull()
    expect(payslipVacationBalance('booked', { ...stored, paid_days: '18' })).toBeNull()
    expect(payslipVacationBalance('booked', { ...stored, vacation_year_start: null })).toBeNull()
  })
})

describe('payslipVacationBalanceLines', () => {
  it('prints only the paid days when the employee has no saved or unpaid days', () => {
    expect(payslipVacationBalanceLines(stored)).toEqual([{ label: 'Betalda semesterdagar kvar', value: '18' }])
  })

  it('adds the saved days when the employee holds some', () => {
    expect(payslipVacationBalanceLines({ ...stored, saved_days: 7 })).toEqual([
      { label: 'Betalda semesterdagar kvar', value: '18' },
      { label: 'Sparade semesterdagar', value: '7' },
    ])
  })

  it('adds the unpaid days while some are left to take', () => {
    expect(payslipVacationBalanceLines({ ...stored, unpaid_days: 3 })).toEqual([
      { label: 'Betalda semesterdagar kvar', value: '18' },
      { label: 'Obetalda semesterdagar kvar', value: '3' },
    ])
  })

  it('names the days off a short week takes the paid days as (Semesterlagen 12 a §)', () => {
    // Four days a week: 25 paid days are 20 days off.
    expect(payslipVacationBalanceLines({ ...stored, paid_days: 25, paid_days_off: 20 })[0]).toEqual({
      label: 'Betalda semesterdagar kvar',
      value: '25 (20 lediga dagar)',
    })
  })

  it('prints fractions with a decimal comma and at most two decimals', () => {
    expect(payslipVacationBalanceLines({ ...stored, paid_days: 23.75, paid_days_off: 23.75 })[0].value).toBe('23,75')
    expect(payslipVacationBalanceLines({ ...stored, paid_days: 1.3889, paid_days_off: 1.3889 })[0].value).toBe('1,39')
  })

  it('prints days taken in advance as a negative balance', () => {
    expect(payslipVacationBalanceLines({ ...stored, paid_days: -2, paid_days_off: -2 })[0].value).toBe('−2')
  })
})
