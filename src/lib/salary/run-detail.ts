/**
 * The salary run as the v1 API answers it (create, get, update): the run row
 * projected to the documented keys, missing ones as null.
 *
 * external_pay_lines is read from the row with isExternalPayLinesRun, so the
 * row is read with '*': a row read before the column's migration has no such
 * column and is an ordinary run, where naming the column would fail the read.
 */

import { isExternalPayLinesRun } from './external-pay-lines'

export const SALARY_RUN_DETAIL_KEYS = [
  'id', 'period_year', 'period_month', 'payment_date', 'deviation_period_start', 'deviation_period_end',
  'status', 'voucher_series', 'total_gross', 'total_tax', 'total_net', 'total_avgifter',
  'total_vacation_accrual', 'total_employer_cost', 'salary_entry_id', 'avgifter_entry_id',
  'vacation_entry_id', 'agi_generated_at', 'agi_submitted_at', 'calculation_params', 'approved_by',
  'approved_at', 'paid_at', 'booked_at', 'booked_by', 'notes', 'created_at', 'updated_at',
] as const

export function projectSalaryRunDetail(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...Object.fromEntries(SALARY_RUN_DETAIL_KEYS.map((key) => [key, row[key] ?? null])),
    external_pay_lines: isExternalPayLinesRun(row),
  }
}
