/**
 * The grouped-beskattningsår guard catches the four SFL 3 kap. 5 § groups
 * written by hand, and leaves the calls to the home and other month checks.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/grouped-beskattningsar.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('grouped-beskattningsar', () => {
  it.each([
    'if (fiscalYearEndMonth <= 4) {',
    'if (fyEndMonth >= 1 && fyEndMonth <= 4) {',
    'const groupEnd = endMonth <= 4 ? 4 : endMonth <= 6 ? 6 : endMonth <= 8 ? 8 : 12',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'switch (groupedBeskattningsarEndMonth(fyEndMonth)) {',
    'const taxYearEndMonth = groupedBeskattningsarEndMonth(fyEndMonth)',
    'if (quarter <= 4) return quarter',
    'if (month < 1 || month > 12) return null',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
