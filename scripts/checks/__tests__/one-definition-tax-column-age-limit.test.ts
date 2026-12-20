/**
 * The tax-column-age-limit guard catches the age of the tax tables' columns
 * written by hand, and leaves the definition, its callers and the separate age
 * limit for reduced arbetsgivaravgifter alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/tax-column-age-limit.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('tax-column-age-limit', () => {
  it.each([
    'return birthYear >= year - 66 ? 1 : null',
    'const column = birthYear >= incomeYear - 67 ? 1 : 3',
    'if (calculateAgeAtYearStart(personnummer, taxYear) >= 67) return 3',
    "{ value: 1, label: 'Anställd under 66 år', description: 'Standard: det vanligaste valet' },",
    "{ value: 3, label: 'Anställd 67+ år', description: 'Lön med förhöjt jobbskatteavdrag' },",
    "{ value: 4, label: 'Sjuk- eller aktivitetsersättning, under 67 år' },",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'return year >= 2027 ? 67 : 66',
    'return birthYear >= year - taxColumnAgeLimit(year) ? 1 : null',
    '{ value: 1, label: `Anställd under ${age} år` },',
    "if (calculateAgeAtYearStart(personnummer, year) >= reducedAge) return 'reduced'",
    'const tier = avgiftAgeTier(pnr, settlementYear, settlementYear >= 2026 ? 67 : 66)',
    'const previousYear = year - 1',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
