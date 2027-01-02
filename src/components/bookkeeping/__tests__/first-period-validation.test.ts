import { describe, expect, it } from 'vitest'
import { validateFirstPeriod } from '../FiscalPeriodDateFields'

// The settings editor of the first räkenskapsår. What is allowed is
// checkPeriodDuration's; this is how the editor words it.
describe('validateFirstPeriod', () => {
  it('takes a first year of one day, without a month count beside the dates', () => {
    for (const entityType of ['aktiebolag', 'enskild_firma'] as const) {
      expect(validateFirstPeriod('2026-12-31', '2026-12-31', entityType)).toEqual({ error: null, months: null, canSummarise: true })
      expect(validateFirstPeriod('2026-12-31', '2027-12-31', entityType)).toEqual({ error: null, months: 13, canSummarise: true })
    }
  })

  it('names each broken rule in its own words', () => {
    expect(validateFirstPeriod('2026-12-31', '2026-11-30', 'aktiebolag').error).toBe('period_error_end_before_start')
    expect(validateFirstPeriod('2026-12-15', '2026-12-15', 'aktiebolag').error).toBe('period_error_end_not_last')
    expect(validateFirstPeriod('2026-06-30', '2026-06-30', 'enskild_firma').error).toBe('period_error_ef_calendar')
    expect(validateFirstPeriod('2026-06-30', '2027-12-31', 'aktiebolag').error).toBe('period_error_too_long')
  })
})
