/**
 * Freeze each payslip's semestersaldo on its run row
 * (salary_run_employees.vacation_balance, migration 20261130032000).
 *
 * The days are the vacation ledger's own (deriveOpenVacationLedgerRows, read
 * through openBalanceDays like the employee's vacation balance), with this
 * run counted as if it were booked: the payslip says what is left after the
 * leave it deducts. The vacation year is the one the run's payment date falls
 * in, its latest open year up to that date.
 *
 * Written when the run is approved, the first status from which payslips go
 * out, and refreshed when it is booked, the two moments the payslip's
 * "Ackumulerat" snapshot is refreshed too (lib/salary/ytd.ts): a run approved
 * while an earlier month was approved but not yet booked misses that month's
 * leave until then. Never written afterwards, so a payslip printed again
 * later keeps the balance it had.
 *
 * An employee without paid semesterdagar (vacation_rule none, or
 * semesterersattning paid with every salary) gets no balance. Callers treat
 * a failure as non-fatal: the balance is display only and must never stop an
 * approval or a booking.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { deriveOpenVacationLedgerRows, type OpenVacationLedgerRow } from '@/lib/salary/vacation-ledger'
import { openBalanceDays } from '@/lib/salary/vacation-balance'
import { sumDays } from '@/lib/salary/vacation-category'
import { cutoverFallsInVacationYear } from '@/lib/salary/vacation-year'
import { isAdvanceOnlyOpening } from '@/lib/salary/opening-row'
import type { PayslipVacationBalance } from './vacation-balance-lines'

interface SnapshotRosterRow {
  id: string
  employee_id: string
  vacation_balance: unknown
  employee: {
    vacation_rule: string | null
    vacation_days_per_year: number
    workdays_per_week: number | null
  } | null
}

export type SnapshotRunVacationBalancesResult =
  | { ok: true; updated: number }
  | { ok: false; message: string }

/** Whether the employee's vacation rule gives a pool of paid semesterdagar to draw from. */
export function hasPaidVacationDays(rule: string | null | undefined): boolean {
  return rule !== 'none' && rule !== 'semesterersattning'
}

/** The employee's cutover opening balance, as far as the payslip reads it. */
export interface SnapshotOpeningRow {
  employee_id: string
  cutover_date: string
  vacation_days_taken_this_year: number | null
}

/**
 * The balance one employee's payslip prints: the latest open vacation year
 * that has begun by the payment date, through openBalanceDays.
 *
 * The year the cutover opening balance falls in knows the days taken before
 * cutover only from that balance: paid days when it recorded some
 * (vacation_days_taken_this_year, 0 by default), sparade dagar never. Without
 * them the year's paid days would read as the days left at cutover and the
 * days taken as those taken since, so that year gives the days taken (and the
 * year's paid days) only when the paid ones were recorded, and never the
 * sparade dagar taken. The days left are whole either way.
 */
export function payslipBalanceFromLedger(
  rows: readonly OpenVacationLedgerRow[],
  employee: { vacation_days_per_year: number; workdays_per_week: number | null },
  paymentDate: string,
  opening: Pick<SnapshotOpeningRow, 'cutover_date' | 'vacation_days_taken_this_year'> | null = null,
): PayslipVacationBalance | null {
  const year = rows
    .filter((row) => row.vacation_year_start <= paymentDate)
    .sort((a, b) => b.vacation_year_start.localeCompare(a.vacation_year_start))[0]
  if (!year) return null
  const days = openBalanceDays(year, employee)
  const balance: PayslipVacationBalance = {
    vacation_year_start: year.vacation_year_start,
    paid_days: days.remaining_days,
    paid_days_off: days.remaining_days_off,
    saved_days: days.saved_days_total,
    unpaid_days: days.unpaid_days,
  }
  const cutoverYear = opening !== null && cutoverFallsInVacationYear(opening.cutover_date, year.vacation_year_start)
  if (!cutoverYear || (opening.vacation_days_taken_this_year ?? 0) > 0) {
    balance.paid_days_entitled = year.entitled_days
    balance.paid_days_taken = year.taken_days
  }
  if (!cutoverYear) {
    balance.saved_days_taken = sumDays(year.saved_days_taken)
  }
  return balance
}

function sameBalance(stored: unknown, next: PayslipVacationBalance | null): boolean {
  if (next === null) return stored === null || stored === undefined
  if (typeof stored !== 'object' || stored === null) return false
  const row = stored as Record<string, unknown>
  return (
    row.vacation_year_start === next.vacation_year_start &&
    row.paid_days === next.paid_days &&
    row.paid_days_off === next.paid_days_off &&
    row.saved_days === next.saved_days &&
    row.unpaid_days === next.unpaid_days &&
    row.paid_days_entitled === next.paid_days_entitled &&
    row.paid_days_taken === next.paid_days_taken &&
    row.saved_days_taken === next.saved_days_taken
  )
}

/**
 * Write the semestersaldo of every payslip on the run. Rows whose stored
 * balance is already right are left alone, so a refresh that changes nothing
 * writes nothing.
 */
export async function snapshotRunVacationBalances(
  supabase: SupabaseClient,
  { companyId, salaryRunId }: { companyId: string; salaryRunId: string },
): Promise<SnapshotRunVacationBalancesResult> {
  try {
    const { data: run, error: runError } = await supabase
      .from('salary_runs')
      .select('id, payment_date')
      .eq('id', salaryRunId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (runError) return { ok: false, message: runError.message }
    if (!run) return { ok: false, message: 'salary run not found' }
    const paymentDate = (run as { payment_date: string }).payment_date

    const { data: rosterData, error: rosterError } = await supabase
      .from('salary_run_employees')
      .select('id, employee_id, vacation_balance, employee:employees(vacation_rule, vacation_days_per_year, workdays_per_week)')
      .eq('salary_run_id', salaryRunId)
      .eq('company_id', companyId)
    if (rosterError) return { ok: false, message: rosterError.message }
    const roster = (rosterData ?? []) as unknown as SnapshotRosterRow[]
    if (roster.length === 0) return { ok: true, updated: 0 }

    const withPaidDays = roster.filter((row) => row.employee && hasPaidVacationDays(row.employee.vacation_rule))
    const derived = await deriveOpenVacationLedgerRows(
      supabase,
      companyId,
      withPaidDays.map((row) => row.employee_id),
      { asOf: paymentDate, inFlightRunId: salaryRunId },
    )
    if (!derived.ok) return derived

    const openingByEmployee = new Map<string, SnapshotOpeningRow>()
    if (withPaidDays.length > 0) {
      const { data: openings, error: openingError } = await supabase
        .from('employee_opening_balances')
        // Every column: advance_only may not exist yet (lib/salary/opening-row.ts).
        .select('*')
        .eq('company_id', companyId)
        .in('employee_id', withPaidDays.map((row) => row.employee_id))
      if (openingError) return { ok: false, message: openingError.message }
      for (const opening of (openings ?? []) as Array<SnapshotOpeningRow & { advance_only?: boolean | null }>) {
        // An advance_only row holds only the förskott: the year is no cutover year.
        if (isAdvanceOnlyOpening(opening)) continue
        openingByEmployee.set(opening.employee_id, opening)
      }
    }

    let updated = 0
    for (const row of roster) {
      const next =
        row.employee && hasPaidVacationDays(row.employee.vacation_rule)
          ? payslipBalanceFromLedger(
              derived.rows.filter((ledgerRow) => ledgerRow.employee_id === row.employee_id),
              row.employee,
              paymentDate,
              openingByEmployee.get(row.employee_id) ?? null,
            )
          : null
      if (sameBalance(row.vacation_balance, next)) continue
      const { error: updateError } = await supabase
        .from('salary_run_employees')
        .update({ vacation_balance: next })
        .eq('id', row.id)
        .eq('company_id', companyId)
      if (updateError) return { ok: false, message: updateError.message }
      updated += 1
    }
    return { ok: true, updated }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'vacation balance snapshot failed' }
  }
}
