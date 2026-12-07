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

  it('reads the year\'s paid and taken days when the balance has them', () => {
    const withTaken = { ...stored, paid_days_entitled: 25, paid_days_taken: 7, saved_days_taken: 2 }
    expect(payslipVacationBalance('booked', withTaken)).toEqual(withTaken)
  })

  it('reads a balance stored before the taken days were kept, without them', () => {
    const balance = payslipVacationBalance('booked', stored)
    expect(balance).not.toHaveProperty('paid_days_taken')
    expect(balance).not.toHaveProperty('paid_days_entitled')
    expect(balance).not.toHaveProperty('saved_days_taken')
  })

  it('reads none when a taken or year figure is there but not a number', () => {
    expect(payslipVacationBalance('booked', { ...stored, paid_days_taken: '7' })).toBeNull()
    expect(payslipVacationBalance('booked', { ...stored, paid_days_entitled: null })).toBeNull()
    expect(payslipVacationBalance('booked', { ...stored, saved_days_taken: Number.NaN })).toBeNull()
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

  it('prints the year\'s paid days and those taken before the days left, so the three add up', () => {
    expect(payslipVacationBalanceLines({ ...stored, paid_days_entitled: 25, paid_days_taken: 7 })).toEqual([
      { label: 'Semesterårets betalda dagar', value: '25' },
      { label: 'Uttagna betalda semesterdagar', value: '7' },
      { label: 'Betalda semesterdagar kvar', value: '18' },
    ])
  })

  it('keeps the three adding up when a cutover year holds fractions of a hundredth', () => {
    const values = (balance: Parameters<typeof payslipVacationBalanceLines>[0]) =>
      payslipVacationBalanceLines(balance).slice(0, 3).map((line) => line.value)
    // Days left as openBalanceDays stores them: roundOre(25 - 3.125) and roundOre(25.004 - 7.006).
    expect(values({ ...stored, paid_days: 21.88, paid_days_off: 21.88, paid_days_entitled: 25, paid_days_taken: 3.125 })).toEqual(['25', '3,12', '21,88'])
    expect(values({ ...stored, paid_days: 18, paid_days_off: 18, paid_days_entitled: 25.004, paid_days_taken: 7.006 })).toEqual(['25', '7', '18'])
  })

  it('prints no paid days taken yet as 0', () => {
    expect(
      payslipVacationBalanceLines({ ...stored, paid_days: 25, paid_days_off: 25, paid_days_entitled: 25, paid_days_taken: 0 })[1],
    ).toEqual({ label: 'Uttagna betalda semesterdagar', value: '0' })
  })

  it('adds the sparade dagar taken only when some were', () => {
    const withSaved = { ...stored, saved_days: 5, paid_days_entitled: 25, paid_days_taken: 7 }
    expect(payslipVacationBalanceLines({ ...withSaved, saved_days_taken: 3 }).slice(3)).toEqual([
      { label: 'Sparade semesterdagar', value: '5' },
      { label: 'Uttagna sparade semesterdagar', value: '3' },
    ])
    expect(payslipVacationBalanceLines({ ...withSaved, saved_days_taken: 0 }).map((line) => line.label)).not.toContain(
      'Uttagna sparade semesterdagar',
    )
  })

  it('prints the sparade dagar taken even when none are left', () => {
    expect(payslipVacationBalanceLines({ ...stored, saved_days_taken: 4 })).toEqual([
      { label: 'Betalda semesterdagar kvar', value: '18' },
      { label: 'Uttagna sparade semesterdagar', value: '4' },
    ])
  })

  it('prints days taken in advance as a negative balance', () => {
    expect(payslipVacationBalanceLines({ ...stored, paid_days: -2, paid_days_off: -2 })[0].value).toBe('−2')
  })
})
