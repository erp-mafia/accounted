/**
 * The one step every write to a calculation input takes.
 *
 * A calculated roster row carries calculation_breakdown, the proof that the
 * engine ran against the current inputs (calculation-state.ts). Approval and
 * booking refuse a row without one, so clearing it is what stops figures the
 * engine did not produce for today's inputs: a 10 000 kr bonus added after the
 * calculation used to leave the run current, 7210 at 40 000 and the printed
 * bonus unpaid.
 *
 * Which runs a write reaches is decided here, not in a database trigger: the
 * rule needs the run's window and its calculation conventions.
 *
 * The write clears before it writes. If the clear fails nothing has changed;
 * if the write then fails the run only needs one calculation more. The other
 * order can leave a changed input under a run that still reads current, and a
 * retried insert would add its line twice.
 *
 * And it clears again after it writes (invalidateRunCalculationAgain). A
 * calculation saves a roster row only while its updated_at is still the one
 * it read before any input (run-calculation.ts, step 9e), and a clear's update
 * moves it (the sre_updated_at trigger). A calculation that read before the
 * first clear is refused by it; one that read between the clear and the write
 * saw the old input, and is refused by the clear after the write. A clear
 * that lands after the calculation saved leaves the run stale.
 *
 * The write itself clears too, in its own statement, for an input in a table
 * of its own (clearsOpenRuns, open-run.ts): a calculation that read the old
 * input and began its save just after the write used to find its roster
 * unmoved, save in full and be approved before the clear after the write.
 *
 * Only a run before approval is touched (PRE_APPROVAL_STATUSES). A review row
 * cleared here reads stale and "Beräkna om" takes it back through draft; an
 * approved or booked run keeps what it was calculated with. The runs are
 * chosen in one request and cleared in the next, so the clear also holds to
 * that in the database when it lands (onlyOpenRuns, open-run.ts): the rows
 * of a run approved in between are left as they are.
 *
 * Left out on purpose:
 *   - the review step's overrides (tax_withheld_override and the avgifter
 *     pair) sit on top of the engine's figures: refreshRunTotals carries them;
 *   - the company's calculation conventions and net rounding: "a draft
 *     recalculated after a change follows the new conventions and a calculated
 *     run does not" (v1 salary settings);
 *   - the payroll config and the tax tables, which no customer write changes.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { SalaryCalculationPolicySchema } from './calculation-policy'
import { PRE_APPROVAL_STATUSES } from './calculation-state'
import { onlyOpenRuns } from './open-run'
import { runDeviationWindow, type RunDeviationSource } from './deviation-period'

interface DateRange {
  from: string
  to: string
}

/** Which rows a write reaches. */
export type CalculationInputWrite =
  /** The run itself: its payment date or its roster. */
  | { salaryRunId: string }
  /** One payslip: a line, this month's salary or hours. */
  | { salaryRunEmployeeId: string }
  /** One employee on every run, or several: the card, a förmån, a recurring line, the opening balances. */
  | { employeeId: string | string[] }
  /** One employee's days in the absence or worked-hours register. */
  | { employeeId: string; absenceDays: DateRange }
  | { employeeId: string; workedDays: DateRange }
  /** One employee's rows in the pay-input register (lib/salary/pay-inputs.ts). */
  | { employeeId: string; payInputs: DateRange }
  /** One employee on the runs their late days are carried to (lib/salary/late-days.ts). */
  | { employeeId: string; salaryRunIds: string[] }
  /** Every run of the company: a shift premium rule. */
  | { everyRun: true }

export type InvalidationFailure = { ok: false; code: 'INTERNAL_ERROR'; details: { message: string } }

const log = createLogger('salary/invalidate-calculation')

/**
 * The cleared calculation of a roster row, for a payload to spread: a write
 * of the row's own input clears it in the same statement, so that no
 * approval can read the row between the write and a separate clear. The
 * schema guard (tests/schema) reads the spread as this one column.
 */
export function calculationClearedColumn(): { calculation_breakdown: null } {
  return { calculation_breakdown: null }
}

const failure = (error: { message: string }): InvalidationFailure => ({
  ok: false,
  code: 'INTERNAL_ERROR',
  details: { message: error.message },
})

/** How far past the window the calendar convention reads absence (loadRunAbsence). */
const ABSENCE_CONTEXT_DAYS = 31

/** Whether the stored calculation conventions read absence past the window. */
function readsAhead(storedPolicy: unknown): boolean {
  const policy = SalaryCalculationPolicySchema.safeParse(storedPolicy ?? {}).data
  return policy?.long_leave === 'calendar_after_five_workdays' && policy.leave_context === 'all_registered'
}

type OpenRun = RunDeviationSource & { id: string; status: string; calculation_params: Record<string, unknown> | null }

/**
 * Whether the run reads the days, the way run-calculation.ts does. Worked days
 * and pay inputs come from the deviation window alone, and so do later absence days: a
 * company on the previous month's deviations registers this month's days while
 * the run that pays them out waits for approval, and those must leave it
 * current. Earlier absence reaches a run: sick days decide the sjuklöneperiod
 * and the karensavdrag, VAB and parental days the 120-date cap. So does the
 * month after the window under the convention that measures an episode there:
 * the run's own, recorded by its last calculation, or for a draft the
 * company's, which a calculation under way reads.
 * A late day carried to a run (lib/salary/late-days.ts) reaches it whatever
 * its date: the register names that run in a salaryRunIds write.
 */
function runReadsDays(run: OpenRun, write: CalculationInputWrite, companyReadsAhead: boolean): boolean {
  const window = runDeviationWindow(run)
  if ('workedDays' in write) return write.workedDays.from <= window.end && write.workedDays.to >= window.start
  if ('payInputs' in write) return write.payInputs.from <= window.end && write.payInputs.to >= window.start
  if ('absenceDays' in write) {
    const ahead = (run.status === 'draft' && companyReadsAhead) || readsAhead(run.calculation_params?.salary_calculation_policy)
    return write.absenceDays.from <= (ahead ? addDaysIso(window.end, ABSENCE_CONTEXT_DAYS) : window.end)
  }
  return true
}

/** The company's runs before approval, or those of them `only` names, and which of them read the write. */
async function loadOpenRuns(
  supabase: SupabaseClient,
  companyId: string,
  write: CalculationInputWrite,
  only: CalculationInputWrite | null = write,
): Promise<{ ok: true; runs: OpenRun[]; reads: (run: OpenRun) => boolean } | InvalidationFailure> {
  let runQuery = supabase
    .from('salary_runs')
    .select('id, status, period_year, period_month, deviation_period_start, deviation_period_end, calculation_params')
    .eq('company_id', companyId)
    .in('status', [...PRE_APPROVAL_STATUSES])
  if (only && 'salaryRunId' in only) runQuery = runQuery.eq('id', only.salaryRunId)
  if (only && 'salaryRunIds' in only) runQuery = runQuery.in('id', only.salaryRunIds)
  const { data, error } = await runQuery
  if (error) return failure(error)
  const runs = (data ?? []) as OpenRun[]

  let companyReadsAhead = false
  if (runs.length > 0 && 'absenceDays' in write) {
    const { data: settings, error: settingsError } = await supabase
      .from('company_settings')
      .select('salary_calculation_policy')
      .eq('company_id', companyId)
      .maybeSingle()
    if (settingsError) return failure(settingsError)
    companyReadsAhead = readsAhead((settings as { salary_calculation_policy?: unknown } | null)?.salary_calculation_policy)
  }
  return { ok: true, runs, reads: (run) => runReadsDays(run, write, companyReadsAhead) }
}

/** Clear the rows of the write on these runs, each only while it is before approval. */
async function clearRows(
  supabase: SupabaseClient,
  companyId: string,
  runIds: string[],
  write: CalculationInputWrite,
): Promise<InvalidationFailure | null> {
  if (runIds.length === 0) return null

  let clear = onlyOpenRuns(supabase.from('salary_run_employees').update({ calculation_breakdown: null }))
    .eq('company_id', companyId)
    .in('salary_run_id', runIds)
  if ('salaryRunEmployeeId' in write) clear = clear.eq('id', write.salaryRunEmployeeId)
  if ('employeeId' in write) clear = clear.in('employee_id', [write.employeeId].flat())
  const { error } = await clear
  return error ? failure(error) : null
}

/**
 * Clear the calculation of every roster row the write reaches. Null when done;
 * otherwise the failure, shaped for the caller's own result, which stops the
 * write. Call it after the validation and the dry-run branch, before the write.
 */
export async function invalidateRunCalculation(
  supabase: SupabaseClient,
  companyId: string,
  write: CalculationInputWrite,
): Promise<InvalidationFailure | null> {
  if ('salaryRunIds' in write && write.salaryRunIds.length === 0) return null
  const open = await loadOpenRuns(supabase, companyId, write)
  if (!open.ok) return open
  return clearRows(
    supabase,
    companyId,
    open.runs.filter(open.reads).map((run) => run.id),
    write,
  )
}

/** One employee's days in a register, and the late days among them by the runs they are carried to. */
export type RegisterInputWrite = { employeeId: string; salaryRunIds: string[] } & (
  | { absenceDays: DateRange }
  | { workedDays: DateRange }
  | { payInputs: DateRange }
)

/**
 * The same clear for a register write: the runs whose window reads the days
 * and those the late days are carried to (salaryRunIds). Answers the runs
 * before approval that read none of it, which the write then names to be
 * left as they are (clearsOpenRuns, open-run.ts).
 */
export async function invalidateRegisterReaders(
  supabase: SupabaseClient,
  companyId: string,
  write: RegisterInputWrite,
): Promise<{ ok: true; spared: string[] } | InvalidationFailure> {
  const open = await loadOpenRuns(supabase, companyId, write, null)
  if (!open.ok) return open
  const reads = (run: OpenRun) => write.salaryRunIds.includes(run.id) || open.reads(run)
  const failed = await clearRows(
    supabase,
    companyId,
    open.runs.filter(reads).map((run) => run.id),
    { employeeId: write.employeeId },
  )
  if (failed) return failed
  return { ok: true, spared: open.runs.filter((run) => !reads(run)).map((run) => run.id) }
}

/**
 * The same clears again, after the write: a calculation that read the inputs
 * between the first clear and the write saw the input as it was, and this
 * clear refuses its save (or, after the save, leaves the run stale). Call it
 * once the write has succeeded, with the writes the first clears named.
 *
 * Its failure is not the caller's: the write has happened, and a refusal now
 * would be retried, adding an inserted line twice. The write's own statement
 * has cleared what the first clears reached; this one also catches a run
 * whose window came to hold the days in between.
 */
export async function invalidateRunCalculationAgain(
  supabase: SupabaseClient,
  companyId: string,
  ...writes: CalculationInputWrite[]
): Promise<void> {
  for (const write of writes) {
    const failed = await invalidateRunCalculation(supabase, companyId, write)
    if (failed) log.warn('the clear after an input write failed', { companyId, message: failed.details.message })
  }
}

/**
 * The employees columns the calculation reads (run-calculation.ts, `emp.`). A
 * test reads that file against this list. Everything else on the card, a bank
 * account or an address, leaves the figures as they are.
 */
const CALCULATION_EMPLOYEE_COLUMNS = [
  'employment_type',
  'salary_type',
  'monthly_salary',
  'hourly_rate',
  'employment_degree',
  'employment_start',
  'employment_end',
  'hours_per_week',
  'workdays_per_week',
  'personnummer',
  'f_skatt_status',
  'is_sidoinkomst',
  'tax_table_number',
  'tax_column',
  'jamkning_percentage',
  'jamkning_valid_from',
  'jamkning_valid_to',
  'extra_tax_amount',
  'extra_tax_percentage',
  'vacation_rule',
  'vacation_days_per_year',
  'vacation_pay_rate',
  'semestertillagg_rate',
  'vaxa_stod_eligible',
  'vaxa_stod_start',
  'vaxa_stod_end',
  'regional_support',
  'sports_compensation',
  'foreign_social_insurance_from',
  'foreign_social_insurance_to',
] as const

/** True when the write changes a column the calculation reads: a form saves every field, changed or not. */
export function changesCalculationInput(stored: Record<string, unknown>, writes: Record<string, unknown>): boolean {
  return CALCULATION_EMPLOYEE_COLUMNS.some((column) => column in writes && writes[column] !== stored[column])
}
