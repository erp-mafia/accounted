import { describe, expect, it } from 'vitest'
import { bankDayOnOrBeforeIso, earliestExecutionDateIso, executionDateFor, executionDateTooFarAhead, latestExecutionDateIso, nextBankDayIso, previousBankDayIso } from '../bank-days'

describe('nextBankDayIso', () => {
  it('keeps a banking day and moves a weekend to Monday', () => {
    expect(nextBankDayIso('2026-10-09')).toBe('2026-10-09') // Friday
    expect(nextBankDayIso('2026-10-10')).toBe('2026-10-12') // Saturday
    expect(nextBankDayIso('2026-10-11')).toBe('2026-10-12') // Sunday
  })

  it('skips a Swedish holiday', () => {
    expect(nextBankDayIso('2027-01-01')).toBe('2027-01-04') // Nyårsdagen is a Friday
    expect(nextBankDayIso('2026-12-25')).toBe('2026-12-28') // Juldagen, then annandag jul and a weekend
  })
})

describe('bankDayOnOrBeforeIso', () => {
  it('keeps a banking day and moves a weekend or holiday back to the banking day before', () => {
    expect(bankDayOnOrBeforeIso('2026-11-06')).toBe('2026-11-06') // Friday
    expect(bankDayOnOrBeforeIso('2026-11-07')).toBe('2026-11-06') // Saturday
    expect(bankDayOnOrBeforeIso('2026-11-08')).toBe('2026-11-06') // Sunday
    expect(bankDayOnOrBeforeIso('2027-01-01')).toBe('2026-12-30') // Nyårsdagen, after nyårsafton
  })
})

describe('earliestExecutionDateIso', () => {
  it('is the first banking day strictly after today: the provider never takes today', () => {
    expect(earliestExecutionDateIso('2026-10-12')).toBe('2026-10-13') // Monday: Tuesday
    expect(earliestExecutionDateIso('2026-10-09')).toBe('2026-10-12') // Friday: Monday
    expect(earliestExecutionDateIso('2026-10-11')).toBe('2026-10-12') // Sunday: Monday
  })

  it('skips Swedish holidays', () => {
    // Thursday before Easter 2026: långfredagen, the weekend and annandag påsk.
    expect(earliestExecutionDateIso('2026-04-02')).toBe('2026-04-07')
    expect(earliestExecutionDateIso('2026-12-23')).toBe('2026-12-28') // julafton through the weekend
  })
})

describe('executionDateFor', () => {
  it('keeps a banking day that is far enough ahead', () => {
    expect(executionDateFor('2026-10-20', '2026-10-12')).toBe('2026-10-20')
    expect(executionDateFor('2026-10-13', '2026-10-12')).toBe('2026-10-13')
  })

  it('moves today, a passed day and a non-banking day to the earliest day the bank takes', () => {
    expect(executionDateFor('2026-10-12', '2026-10-12')).toBe('2026-10-13') // due today
    expect(executionDateFor('2026-10-01', '2026-10-12')).toBe('2026-10-13') // overdue
    expect(executionDateFor('2026-10-10', '2026-10-09')).toBe('2026-10-12') // Saturday, asked on Friday
    expect(executionDateFor('2026-10-17', '2026-10-12')).toBe('2026-10-19') // a Saturday ahead
  })
})

describe('latestExecutionDateIso and executionDateTooFarAhead', () => {
  it('is the last banking day within twelve months', () => {
    expect(latestExecutionDateIso('2026-12-17')).toBe('2027-12-17') // Friday
    expect(latestExecutionDateIso('2026-12-18')).toBe('2027-12-17') // the 18th is a Saturday
    expect(latestExecutionDateIso('2028-02-29')).toBe('2029-02-28') // a leap day
  })

  it('takes the last day and refuses the one after, naming both', () => {
    expect(executionDateTooFarAhead('2027-12-17', '2026-12-17')).toBeNull()
    expect(executionDateTooFarAhead('2027-12-20', '2026-12-17')).toEqual({
      ok: false,
      code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
      details: { execution_date: '2027-12-20', latest_execution_date: '2027-12-17' },
    })
  })

  it('never refuses a day executionDateFor lifts to the earliest one', () => {
    expect(executionDateTooFarAhead(executionDateFor('2026-01-01', '2026-12-30'), '2026-12-30')).toBeNull()
  })
})

describe('previousBankDayIso', () => {
  it('is the banking day strictly before, across a weekend', () => {
    expect(previousBankDayIso('2026-10-14')).toBe('2026-10-13') // Wednesday: Tuesday
    expect(previousBankDayIso('2026-10-12')).toBe('2026-10-09') // Monday: Friday
    expect(previousBankDayIso('2026-10-11')).toBe('2026-10-09') // Sunday: Friday
  })

  it('skips Swedish holidays', () => {
    // Tuesday after Easter 2026: annandag påsk, the weekend and långfredagen.
    expect(previousBankDayIso('2026-04-07')).toBe('2026-04-02')
    // Monday 28 December 2026: the weekend, annandag jul, juldagen and julafton.
    expect(previousBankDayIso('2026-12-28')).toBe('2026-12-23')
    // Across the year boundary: nyårsdagen is not a banking day, nyårsafton neither.
    expect(previousBankDayIso('2027-01-04')).toBe('2026-12-30')
  })

  it('refuses a date it cannot read instead of searching forever', () => {
    expect(() => previousBankDayIso('24/4 2026')).toThrow('Ogiltigt datum')
  })
})
