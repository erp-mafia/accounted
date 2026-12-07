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
  /**
   * The paid days of the semesterår (entitled, so paid_days_entitled less
   * paid_days_taken is paid_days). Absent on balances stored before it was
   * added: the payslip then prints no line for it.
   */
  paid_days_entitled?: number
  /**
   * Paid days taken in the semesterår the balance is for (the latest begun by
   * the payment date), in paid days. A run that deducts the leave of the year
   * before (a January run for December) counts it there, not here. Absent on
   * older balances.
   */
  paid_days_taken?: number
  /** Sparade dagar taken in the semesterår, all origin years together. Absent on older balances. */
  saved_days_taken?: number
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const OPTIONAL_DAY_FIELDS = ['paid_days_entitled', 'paid_days_taken', 'saved_days_taken'] as const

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
  const balance: PayslipVacationBalance = {
    vacation_year_start: row.vacation_year_start,
    paid_days: paid,
    paid_days_off: paidOff,
    saved_days: saved,
    unpaid_days: unpaid,
  }
  // Added later: absent on older balances, but a present value of another
  // shape is a malformed balance like any other.
  for (const field of OPTIONAL_DAY_FIELDS) {
    if (row[field] === undefined) continue
    const days = finiteNumber(row[field])
    if (days === null) return null
    balance[field] = days
  }
  return balance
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
 * The lines of the balance, only the kinds that apply: the semesterår's paid
 * days and those taken in it, then paid days left (with the days off they
 * come to when the schedule is under five days a week), so the three add up;
 * sparade dagar only when the employee holds or has taken some, obetalda
 * dagar only while some are left to take. A balance stored before the year's
 * and taken days were kept prints only what it has.
 */
export function payslipVacationBalanceLines(balance: PayslipVacationBalance): PayslipVacationBalanceLine[] {
  const paidValue =
    roundOre(balance.paid_days_off) === roundOre(balance.paid_days)
      ? formatDays(balance.paid_days)
      : `${formatDays(balance.paid_days)} (${formatDays(balance.paid_days_off)} lediga dagar)`
  const lines: PayslipVacationBalanceLine[] = []
  if (balance.paid_days_entitled !== undefined) {
    lines.push({ label: 'Semesterårets betalda dagar', value: formatDays(balance.paid_days_entitled) })
  }
  if (balance.paid_days_taken !== undefined) {
    // The year less the days left, both as printed: rounding the stored
    // figure on its own can miss by 0.01 where a fraction ends in a half
    // hundredth (25 - 3.125 left 21.88 next to 3.13 taken), and the three
    // lines must add up. It is within 0.01 of the stored figure.
    const taken =
      balance.paid_days_entitled === undefined
        ? balance.paid_days_taken
        : roundOre(balance.paid_days_entitled) - roundOre(balance.paid_days)
    lines.push({ label: 'Uttagna betalda semesterdagar', value: formatDays(taken) })
  }
  lines.push({ label: 'Betalda semesterdagar kvar', value: paidValue })
  if (roundOre(balance.saved_days) !== 0) {
    lines.push({ label: 'Sparade semesterdagar', value: formatDays(balance.saved_days) })
  }
  if (balance.saved_days_taken !== undefined && roundOre(balance.saved_days_taken) !== 0) {
    lines.push({ label: 'Uttagna sparade semesterdagar', value: formatDays(balance.saved_days_taken) })
  }
  if (roundOre(balance.unpaid_days) > 0) {
    lines.push({ label: 'Obetalda semesterdagar kvar', value: formatDays(balance.unpaid_days) })
  }
  return lines
}
