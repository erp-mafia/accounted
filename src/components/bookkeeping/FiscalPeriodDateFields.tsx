'use client'

import { monthsBetween, validatePeriodDuration } from '@/lib/bookkeeping/validate-period-duration'
import { fiscalYearLockedToCalendar, isEntityType } from '@/lib/company/entity-type'
import type { EntityType } from '@/types'

/**
 * What is wrong with a first fiscal period, as a settings_company message key:
 * validatePeriodDuration's English reasons mapped to the user's words.
 */
export type FiscalPeriodErrorKey =
  | 'period_error_end_before_start'
  | 'period_error_start_not_first'
  | 'period_error_end_not_last'
  | 'period_error_too_long'
  | 'period_error_ef_calendar'
  | 'period_error_invalid'

function errorKey(msg: string): FiscalPeriodErrorKey {
  if (msg.includes('before period start')) return 'period_error_end_before_start'
  if (msg.includes('1st of a month')) return 'period_error_start_not_first'
  if (msg.includes('last day of a month')) return 'period_error_end_not_last'
  if (msg.includes('exceeds maximum 18 months')) return 'period_error_too_long'
  if (msg.includes('31 December')) return 'period_error_ef_calendar'
  return 'period_error_invalid'
}

export interface FiscalPeriodValidation {
  /** What is wrong (a settings_company message key), or null if valid */
  error: FiscalPeriodErrorKey | null
  /** Integer month count, or null if inputs are incomplete/invalid */
  months: number | null
  /** True if inputs are complete enough to render the summary */
  canSummarise: boolean
}

/**
 * Validation for the first fiscal period, used by the settings
 * FiscalPeriodEditor. The error is a message key the editor words.
 */
export function validateFirstPeriod(
  startDate: string,
  endDate: string,
  entityType: EntityType | undefined
): FiscalPeriodValidation {
  if (!startDate || !endDate) {
    return { error: null, months: null, canSummarise: false }
  }
  if (endDate < startDate) {
    return {
      error: 'period_error_end_before_start',
      months: null,
      canSummarise: false,
    }
  }

  const baseError = validatePeriodDuration(startDate, endDate, {
    isFirstPeriod: true,
    calendarYearOnly: isEntityType(entityType) && fiscalYearLockedToCalendar(entityType),
  })
  return {
    error: baseError ? errorKey(baseError) : null,
    // A year of one day has no month count to show: the dates say it.
    months: endDate === startDate ? null : monthsBetween(startDate, endDate),
    canSummarise: true,
  }
}
