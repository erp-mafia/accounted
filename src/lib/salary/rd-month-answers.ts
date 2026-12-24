import { rdDeductionCounted, rdDeductionForRun, type RdDeductionRunRow } from './rd-deduction'

/**
 * The answers to the month's FoU-avdrag question and who is asked it. Pure:
 * the run page imports it into a client bundle. The service that saves them
 * is rd-month.ts.
 */

/**
 * hours_met: at least half of the actual working time in the month, and at
 *   least 15 hours, was FoU (7 § first paragraph).
 * four_months_before: not this month, but hours_met was true in each of the
 *   four calendar months before, and the reason is not changed duties (7 §
 *   second and third paragraphs). Never two months in a row: a month that
 *   used this answer is not one of the four (rd-month.ts).
 * not_met: neither, so no avdrag.
 */
export const RD_MONTH_ANSWERS = ['hours_met', 'four_months_before', 'not_met'] as const
export type RdMonthAnswer = (typeof RD_MONTH_ANSWERS)[number]

/** Whether an answer gives the avdrag. */
export function rdMonthCounts(answer: string | null | undefined): boolean {
  return answer === 'hours_met' || answer === 'four_months_before'
}

/** A payslip as far as the question goes: the answer, the month it is about (YYYY-MM), and the tick. */
export interface RdMonthRow {
  rd_month?: string | null
  rd_month_period?: string | null
  employee?: { rd_deduction?: boolean | null } | null
}

/**
 * The payslip's answer for `month`, the run's payout month (YYYY-MM); null
 * when there is none. The answer is stored with the month it is about, and a
 * run can move to another: an answer about December then says nothing, also
 * when it was saved in the same moment as the payment date changed. Every
 * reader asks here, never the column.
 */
export function rdMonthAnswer(row: Pick<RdMonthRow, 'rd_month' | 'rd_month_period'>, month: string): RdMonthAnswer | null {
  return row.rd_month_period === month ? ((row.rd_month as RdMonthAnswer | null | undefined) ?? null) : null
}

/** Whether the run asks about this payslip: the employee is ticked, or the month is already answered. */
export function asksRdMonth(row: RdMonthRow, month: string): boolean {
  return row.employee?.rd_deduction === true || rdMonthAnswer(row, month) !== null
}

/** Whether the month still waits for an answer, so no avdrag is made. */
export function rdMonthUnanswered(row: RdMonthRow, month: string): boolean {
  return asksRdMonth(row, month) && rdMonthAnswer(row, month) === null
}

/**
 * The payslips whose month gives the avdrag but that get none. `adjusted` says
 * that only an avgift adjusted by hand stands in the way: the avdrag is made
 * once the adjustment is gone. Otherwise only the ålderspensionsavgift is paid
 * on the pay (67 or older at the start of the year), or there is no pay with
 * avgifter, and the avdrag is not made either way.
 *
 * A payslip calculated with a yes is always in the run's snapshot. One that is
 * not was calculated after `calculationParams` was read, so nothing is said
 * about it.
 */
export function rdMonthWithoutAvdrag<T extends RdMonthRow & RdDeductionRunRow>(
  rows: readonly T[],
  month: string,
  calculationParams: Record<string, unknown> | null | undefined,
): Array<{ row: T; adjusted: boolean }> {
  const counted = rdDeductionCounted(calculationParams)
  const made = rdDeductionForRun([...rows], calculationParams)
  const unadjusted = rdDeductionForRun(
    rows.map((row) => ({ ...row, avgifter_amount_override: null })),
    calculationParams,
  )
  return rows.flatMap((row) => {
    const id = row.employee_id
    if (id == null || !counted.has(id) || made?.byEmployee.has(id) || !rdMonthCounts(rdMonthAnswer(row, month))) return []
    return [{ row, adjusted: unadjusted?.byEmployee.has(id) === true }]
  })
}
