/**
 * The capitalization-limit-year guard catches a caller that picks the year of
 * the limit itself, and leaves the one that hands over the purchase's dates.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/capitalization-limit-year.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('capitalization-limit-year', () => {
  it.each([
    'const limit = getCapitalizationThreshold(Number(plan.entryDate?.slice(0, 4)))',
    'if (total > getCapitalizationThreshold(year)) return false',
    'const limit = config.prisbasbelopp / 2',
    'return PRISBASBELOPP[year] / 2',
    'const half = rates.prisbasbelopp * 0.5',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const limit = capitalizationLimit([invoiceDate, bank?.date], fiscalYears)',
    "import { capitalizationLimit } from '@/lib/bookkeeping/capitalization-limit'",
    '// getCapitalizationThreshold(year) is a figure, not an answer about a purchase.',
    'const ceiling = prisbasbelopp * 7.5',
    'const monthly = prisbasbelopp / 24',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
