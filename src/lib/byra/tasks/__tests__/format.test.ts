import { describe, expect, it } from 'vitest'
import { capitalize, dayHeading, monthName, shortDate, shortMonthName, tickedAt, weekNumber, weekRange, weekdayName } from '../format'

describe('the dates of the Uppgifter page', () => {
  it('names ISO weekdays in both languages', () => {
    expect([1, 4, 7].map((d) => weekdayName(d, 'sv'))).toEqual(['måndag', 'torsdag', 'söndag'])
    expect([1, 4, 7].map((d) => weekdayName(d, 'en'))).toEqual(['Monday', 'Thursday', 'Sunday'])
    expect(capitalize('torsdag')).toBe('Torsdag')
  })

  it('names months in both languages, the short ones without a full stop', () => {
    expect([1, 2, 12].map((m) => monthName(m, 'sv'))).toEqual(['januari', 'februari', 'december'])
    expect([1, 2, 12].map((m) => monthName(m, 'en'))).toEqual(['January', 'February', 'December'])
    expect([2, 5, 8, 11].map((m) => shortMonthName(m, 'sv'))).toEqual(['feb', 'maj', 'aug', 'nov'])
    expect([2, 5, 8, 11].map((m) => shortMonthName(m, 'en'))).toEqual(['Feb', 'May', 'Aug', 'Nov'])
  })

  it('reads a calendar date as the day it is, in any zone', () => {
    expect(dayHeading('2026-11-26', 'sv')).toBe('Torsdag 26 nov.')
    expect(dayHeading('2026-11-26', 'en')).toBe('Thursday 26 Nov')
    expect(shortDate('2027-01-01', 'sv')).toBe('1 jan.')
    expect(weekRange('2026-11-30', '2026-12-06', 'en')).toBe('30 Nov - 6 Dec')
  })

  it('names the year of a date in another year than today, so last year\'s late task is not read as this year\'s', () => {
    expect(shortDate('2026-12-31', 'sv', '2027-12-22')).toBe('31 dec. 2026')
    expect(shortDate('2026-12-31', 'en', '2027-12-22')).toBe('31 Dec 2026')
    expect(shortDate('2027-12-31', 'sv', '2027-12-22')).toBe('31 dec.')
    expect(dayHeading('2026-12-31', 'sv', '2027-12-22')).toBe('Torsdag 31 dec. 2026')
    expect(dayHeading('2026-12-31', 'en', '2027-12-22')).toContain('31 Dec 2026')
    expect(dayHeading('2027-12-31', 'sv', '2027-12-22')).toBe('Fredag 31 dec.')
  })

  it('shows when a task was ticked on the Swedish clock, summer and winter', () => {
    expect(tickedAt('2026-11-26T13:02:00Z', 'sv')).toBe('26 nov. 14:02')
    expect(tickedAt('2026-07-01T22:30:00Z', 'en')).toBe('2 Jul, 00:30')
  })

  it('reads the week number of an ISO week label', () => {
    expect(weekNumber('2026-W48')).toBe(48)
    expect(weekNumber('2027-W01')).toBe(1)
  })
})
