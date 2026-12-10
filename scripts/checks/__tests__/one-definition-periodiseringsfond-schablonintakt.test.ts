/**
 * The schablonintäkt guard catches the rule written again outside its home
 * (the month count, a fond or the fonder multiplied by the rate by hand), and
 * leaves the calls to the home, the rate's plumbing and a rate shown in percent.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/periodiseringsfond-schablonintakt.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('periodiseringsfond-schablonintakt', () => {
  it.each([
    'schablonintaktAmount += Math.max(0, fond.opening_balance) * options.schablonintaktRate',
    'const months = wholeMonthsInTaxYear(input.periodStart, input.periodEnd)',
    'const amount = fonder.reduce((sum, f) => sum + f.opening_balance * rate, 0)',
    'const amount = Math.round(base * schablonintaktRate)',
    'return Math.floor(schablonintaktRate * openingFonder)',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const year = schablonintaktForTaxYear(base, state.periodStart, state.periodEnd, () => rate)',
    'const rate = resolveSchablonintaktRate(state.fiscalYear, state.existingFonder, rateOverride)',
    'schablonintaktRate: z.number().min(0).max(0.2).optional(),',
    'schablonintaktPeriodiseringsfond +',
    'const percent = schablonintaktRate * 100',
    'const percent = 100 * schablonintaktRate',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
