/**
 * A momsperiod named in a staged title (./staged-title.ts): the text is
 * exactly formatPeriodLabel's ("Oktober 2026", "Kvartal 3 2026", "Helår
 * 2026"), and the queue says it in the approver's language.
 * __tests__/period-title.test.ts holds the two to the same text.
 */
import type { PeriodType } from '@/lib/reports/period-dates'
import { stagedTitle, type StagedTitle } from './staged-title'

const MONTHS = [
  stagedTitle('month_1')`Januari`,
  stagedTitle('month_2')`Februari`,
  stagedTitle('month_3')`Mars`,
  stagedTitle('month_4')`April`,
  stagedTitle('month_5')`Maj`,
  stagedTitle('month_6')`Juni`,
  stagedTitle('month_7')`Juli`,
  stagedTitle('month_8')`Augusti`,
  stagedTitle('month_9')`September`,
  stagedTitle('month_10')`Oktober`,
  stagedTitle('month_11')`November`,
  stagedTitle('month_12')`December`,
] as const

export function periodTitle(periodType: PeriodType, year: number, period: number): StagedTitle {
  switch (periodType) {
    case 'monthly':
      return stagedTitle('period_month')`${MONTHS[period - 1]} ${year}`
    case 'quarterly':
      return stagedTitle('period_quarter')`Kvartal ${period} ${year}`
    case 'yearly':
      return stagedTitle('period_year')`Helår ${year}`
    default:
      return stagedTitle('period_other')`${year}`
  }
}
