/**
 * The voucher-date-notice guard catches a form holding a verifikat's date
 * against the sidebar's year or the previous verifikat's month by hand, and
 * leaves other comparisons of periods and months.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/voucher-date-notice.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('voucher-date-notice', () => {
  it.each([
    'const monthChanged = lastPostedMonth != null && entryMonth !== lastPostedMonth',
    'if (previousMonth && previousMonth !== month) return warn()',
    'const otherYear = periodForDate?.id !== workingPeriod?.id',
    'const otherYear = selectedPeriodObj.id !== scope.periodId',
    'if (scope.period?.id !== periodForDate.id) return warn()',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (scope.periodId !== urlPeriod.id) scope.followPeriodId(urlPeriod.id)',
    'if (selectedPeriod !== rangeYear) {',
    'const previousMonth = addMonthsIso(month, -1)',
    'if (entry.fiscal_period_id !== periodForDate.id) continue',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
