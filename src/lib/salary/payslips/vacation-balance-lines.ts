/**
 * The semestersaldo a payslip prints, read from its run row.
 *
 * The balance is frozen on salary_run_employees.vacation_balance when the run
 * is approved and refreshed when it is booked
 * (lib/salary/payslips/vacation-balance-snapshot.ts), so a payslip printed
 * again later shows the days as they stood at that run. The PDF and the
 * payslip link page print the same lines from here. Swedish in every locale:
 * the payslip is the employee's document.
 */
import { roundOre } from '@/lib/money'

/** salary_run_employees.vacation_balance, in days. */
export interface PayslipVacationBalance {
  /** First day of the vacation year the days belong to. */
  vacation_year_start: string
  /** Paid semesterdagar left: entitled less taken, below zero when taken in advance. */
  paid_days: number
  /** The same days as days off at the employee's schedule (Semesterlagen 12 a §); paid_days at five days a week. */
  paid_days_off: number
  /** Sparade dagar still held, all origin years together. */
  saved_days: number
  /** Obetalda dagar still available (the cutover pool; 0 where none was brought over). */
  unpaid_days: number
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * The balance a payslip prints: the one stored on its row, once the run is
 * approved. A draft or a run in review prints none: its figures can still
 * change, and its row may carry a balance from before (an approval that was
 * recalled, or the original run a correction was copied from). A stored
 * value of another shape prints none rather than a wrong figure.
 */
export function payslipVacationBalance(
  runStatus: string | undefined,
  stored: unknown,
): PayslipVacationBalance | null {
  if (runStatus === 'draft' || runStatus === 'review') return null
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return null
  const row = stored as Record<string, unknown>
  const paid = finiteNumber(row.paid_days)
  const paidOff = finiteNumber(row.paid_days_off)
  const saved = finiteNumber(row.saved_days)
  const unpaid = finiteNumber(row.unpaid_days)
  if (paid === null || paidOff === null || saved === null || unpaid === null) return null
  if (typeof row.vacation_year_start !== 'string') return null
  return {
    vacation_year_start: row.vacation_year_start,
    paid_days: paid,
    paid_days_off: paidOff,
    saved_days: saved,
    unpaid_days: unpaid,
  }
}

const DAYS_FORMAT = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 })

/** "25", "23,75", "−2": days with at most two decimals. */
function formatDays(days: number): string {
  return DAYS_FORMAT.format(roundOre(days))
}

export interface PayslipVacationBalanceLine {
  label: string
  value: string
}

/**
 * The lines of the balance, only the kinds that apply: paid days always
 * (with the days off they come to when the schedule is under five days a
 * week), sparade dagar only when the employee holds some, obetalda dagar
 * only while some are left to take.
 */
export function payslipVacationBalanceLines(balance: PayslipVacationBalance): PayslipVacationBalanceLine[] {
  const paidValue =
    roundOre(balance.paid_days_off) === roundOre(balance.paid_days)
      ? formatDays(balance.paid_days)
      : `${formatDays(balance.paid_days)} (${formatDays(balance.paid_days_off)} lediga dagar)`
  const lines: PayslipVacationBalanceLine[] = [{ label: 'Betalda semesterdagar kvar', value: paidValue }]
  if (roundOre(balance.saved_days) !== 0) {
    lines.push({ label: 'Sparade semesterdagar', value: formatDays(balance.saved_days) })
  }
  if (roundOre(balance.unpaid_days) > 0) {
    lines.push({ label: 'Obetalda semesterdagar kvar', value: formatDays(balance.unpaid_days) })
  }
  return lines
}
