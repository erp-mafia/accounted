/**
 * The kontrolluppgifter-last-day guard catches 31 January glued onto a year
 * by hand, and leaves the call to the home and other dates.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/kontrolluppgifter-last-day.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('kontrolluppgifter-last-day', () => {
  it.each([
    'deadline: `${year + 1}-01-31`,',
    'dueOn: `${incomeYear + 1}-01-31`,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'deadline: getKontrolluppgifterLastDay(year),',
    'const end = `${year}-12-31`',
    "expect(incomeYearToFile('2027-01-31')).toBe(2026)",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
