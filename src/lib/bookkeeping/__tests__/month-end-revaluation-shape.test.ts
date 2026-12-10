import { describe, expect, it } from 'vitest'
import { hasMonthEndRevaluationShape, isMonthEnd } from '../month-end-revaluation-shape'

const YEAR = { period_start: '2026-01-01', period_end: '2026-12-31' }
const BROKEN_YEAR = { period_start: '2026-07-01', period_end: '2027-06-30' }

describe('month-end revaluation shape', () => {
  it('knows the last day of a month', () => {
    expect(isMonthEnd('2026-02-28')).toBe(true)
    expect(isMonthEnd('2028-02-28')).toBe(false)
    expect(isMonthEnd('2028-02-29')).toBe(true)
    expect(isMonthEnd('2026-06-15')).toBe(false)
  })

  it('a revaluation on a month end before the balansdag, and its återföring the next day, are a month end\'s pair', () => {
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-06-30' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: 'june', entry_date: '2026-07-01' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-11-30' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: 'november', entry_date: '2026-12-01' }, YEAR)).toBe(true)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-12-31' }, BROKEN_YEAR)).toBe(true)
  })

  it("the year-end close's own pair is not: the balansdag, and the återföring on the year's first day", () => {
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-12-31' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'last-year', entry_date: '2026-01-01' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2027-06-30' }, BROKEN_YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'last-year', entry_date: '2026-07-01' }, BROKEN_YEAR)).toBe(false)
  })

  it('nor a day that is no month end, nor a date outside the year', () => {
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2026-06-15' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'june', entry_date: '2026-07-02' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: null, entry_date: '2025-12-31' }, YEAR)).toBe(false)
    expect(hasMonthEndRevaluationShape({ source_id: 'december', entry_date: '2027-01-01' }, YEAR)).toBe(false)
  })
})
