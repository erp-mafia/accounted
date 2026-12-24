/**
 * Whether a salary run's calculation is current: the one rule the run page,
 * the review step and the approve step share.
 *
 * A calculation is recorded on two levels. salary_runs.calculation_params is
 * the run-level snapshot every calculation freezes (an empty roster, a
 * nolldeklaration, included), and it is never cleared again.
 * salary_run_employees.calculation_breakdown is the per-employee proof that
 * the engine ran against the current inputs: every write that changes an
 * input the engine reads clears it (invalidate-calculation.ts), and an
 * employee added after the calculation arrives without one. The approve and
 * book steps refuse a roster row without a breakdown. The last employee taken
 * off a run leaves no row to say so: the amounts still on it do
 * (hasAmountsWithoutEmployees).
 *
 * The run page used to read only the run-level snapshot, so after a payment
 * date change it kept the old figures on screen, offered "Till granskning",
 * the review step let the run through, and approval then refused it as
 * "Beräkning saknas" from a status where Beräkna is no longer offered
 * (crm#1001). Both levels together are the rule.
 *
 * Pure and dependency-free: the run page imports it into a client bundle.
 */

export type RunCalculationState = 'not_calculated' | 'stale' | 'current'

/** The totals a salary run carries (salary_runs). One the caller did not read counts as 0. */
export interface RunAmounts {
  total_gross?: unknown
  total_tax?: unknown
  total_net?: unknown
  total_avgifter?: unknown
  total_vacation_accrual?: unknown
}

/** A salary_runs row, as far as this rule reads it. */
export interface RunCalculationSource extends RunAmounts {
  status: string
  calculation_params?: unknown
}

/** A salary_run_employees row, as far as this rule reads it. */
export interface RosterCalculationSource {
  calculation_breakdown?: unknown
}

/**
 * The statuses before approval. Past them the calculation is frozen: approve
 * refused any roster row without a breakdown, and a booked run's figures are
 * what was posted, so they are current by definition.
 */
export const PRE_APPROVAL_STATUSES = ['draft', 'review'] as const

/** Roster rows the engine has no current calculation for. */
export function rosterRowsWithoutCalculation<T extends RosterCalculationSource>(
  roster: readonly T[],
): T[] {
  return roster.filter((row) => row.calculation_breakdown == null)
}

/**
 * Nollkörning: a run with no monetary effect (employees set to 0 kr, or no
 * roster at all) has nothing to post. The bookkeeping engine forbids
 * zero-amount vouchers (every entry must balance with debit & credit > 0),
 * so such a run is booked without journal entries; the AGI nolldeklaration
 * is then the only artefact for the period. The net is part of the test: a
 * run that only repays utlägg has gross 0 but a payout, and its 2820 D /
 * 1930 K must be posted.
 */
export function isNollkorning(run: RunAmounts): boolean {
  return (
    Math.round(((run.total_gross as number) ?? 0) * 100) === 0 &&
    Math.round(((run.total_tax as number) ?? 0) * 100) === 0 &&
    Math.round(((run.total_net as number) ?? 0) * 100) === 0 &&
    Math.round(((run.total_avgifter as number) ?? 0) * 100) === 0 &&
    Math.round(((run.total_vacation_accrual as number) ?? 0) * 100) === 0
  )
}

/**
 * Amounts of people no longer on the run: everyone was taken off it after the
 * calculation. There is nobody to approve, pay or book them for. Calculated
 * again it is a nollkörning, or a run of whoever is added to it.
 */
export function hasAmountsWithoutEmployees(run: RunAmounts, roster: readonly unknown[]): boolean {
  return roster.length === 0 && !isNollkorning(run)
}

/**
 * not_calculated: the run has never been calculated.
 * stale: it was, but an input changed since, so its figures are not the ones
 *   approval and booking would accept; it must be calculated again.
 * current: its figures are the calculation of its current inputs.
 */
export function runCalculationState(
  run: RunCalculationSource,
  roster: readonly RosterCalculationSource[],
): RunCalculationState {
  if (run.calculation_params == null) return 'not_calculated'
  if (
    (PRE_APPROVAL_STATUSES as readonly string[]).includes(run.status) &&
    (rosterRowsWithoutCalculation(roster).length > 0 || hasAmountsWithoutEmployees(run, roster))
  ) {
    return 'stale'
  }
  return 'current'
}
