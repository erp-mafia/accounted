/**
 * Hours an employee reports through their own login, one day per report
 * (employee_worked_hours_reports), and the employer's decision on it.
 *
 * The worked-time twin of ./absence-requests.ts, with the same protocol: a
 * report is only a request, nothing reaches salary_worked_days, and so no
 * salary run, until a writer of the company approves it in the payroll
 * calendar. Approving writes the day through upsertWorkedDays
 * (./worked-days.ts), the same path the calendar and the API use, so the
 * register locks and run invalidation apply; a refusal there leaves the
 * report waiting (approving, when the claim took over a lapsed one).
 * Rejecting keeps the row, with the decision. The employee may withdraw a
 * report while it waits, and has one waiting report per day.
 *
 * The employee's side runs on the service client, pinned to the link
 * resolveEmploymentForUser found from the signed-in user id, and reads and
 * withdraws only what that same person reported for that employee. The
 * employer reads on their own session (RLS); a decision goes through
 * decide_employee_worked_hours_report (server only, under a row lock), and
 * the approved day is written on the employer's own session.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { PRE_APPROVAL_STATUSES } from './calculation-state'
import { runDeviationWindow, type RunDeviationSource } from './deviation-period'
import type { ResolvedEmployment } from './employee-logins'
import { withEmployeeNames } from './employee-names'
import {
  approvalWriteWindow,
  failedWriteOutcome,
  refusalCodeIn,
  reportDecisionParams,
  withdrawOwnReport,
  type ReportDecisionStep,
  type ReportResult,
} from './report-claim'
import { premiumPayBasis, priceRule, ruleAppliesToEmployee, type PremiumRule } from './shift-premium-engine'
import { listShiftPremiumRules } from './shift-premium-rules'
import { listWorkedDays, upsertWorkedDays, type WorkedDayInput } from './worked-days'
import { sameShifts, shiftColumns, shiftsOfDay, shiftsToTheMinute, type WorkedShift } from './worked-shifts'

export type WorkedHoursReportResult<T> = ReportResult<T>

/** approving: claimed by an approver while the day is written (decideWorkedHoursReport). */
export type WorkedHoursReportStatus = 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'

export interface WorkedHoursReportRow {
  id: string
  employee_id: string
  work_date: string
  hours: number
  /** The first start and the last end. */
  start_time: string | null
  end_time: string | null
  /** The shifts in the order worked; none when the times are not known. */
  shifts: WorkedShift[]
  note: string | null
  status: WorkedHoursReportStatus
  decided_at: string | null
  decision_note: string | null
  created_at: string
}

/** The row as it is stored: shifts only when the day had more than one. */
type StoredReport = Omit<WorkedHoursReportRow, 'shifts'> & { shifts: WorkedShift[] | null }

/**
 * A report as the employer's list shows it: with the employee's name, and
 * own when the person reading the list made it through an employee login of
 * their own, which they do not decide (decide_employee_worked_hours_report).
 */
export interface CompanyWorkedHoursReportRow extends WorkedHoursReportRow {
  employee_name: string
  own: boolean
}

export interface NewWorkedHoursReport {
  work_date: string
  hours: number
  start_time?: string | null
  end_time?: string | null
  /** The day's shifts in the order worked, instead of start_time and end_time. */
  shifts?: WorkedShift[] | null
  note?: string | null
}

/** How many of a person's reports their page shows, newest day first. */
export const OWN_WORKED_HOURS_REPORTS_SHOWN = 100

// Literal select strings at each call site: tests/schema/no-phantom-columns
// reads them statically.

/** Postgres answers time columns as HH:MM:SS; the pages show HH:MM. */
const toMinutes = (time: string): string => time.slice(0, 5)

/** When a stored report's day was worked, as it is answered: the first start, the last end and always the list. */
export const reportTimes = (row: Pick<StoredReport, 'start_time' | 'end_time' | 'shifts'>) => ({
  start_time: row.start_time && toMinutes(row.start_time),
  end_time: row.end_time && toMinutes(row.end_time),
  shifts: shiftsToTheMinute(row),
})

const normalize = (row: StoredReport): WorkedHoursReportRow => ({ ...row, hours: Number(row.hours), ...reportTimes(row) })

/** What the signed-in person reported for this employment, newest day first. */
export async function listOwnWorkedHoursReports(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
): Promise<WorkedHoursReportResult<WorkedHoursReportRow[]>> {
  const { data, error } = await service
    .from('employee_worked_hours_reports')
    .select('id, employee_id, work_date, hours, start_time, end_time, shifts, note, status, decided_at, decision_note, created_at')
    .eq('company_id', employment.companyId)
    .eq('employee_id', employment.employeeId)
    .eq('requested_by', userId)
    .order('work_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(OWN_WORKED_HOURS_REPORTS_SHOWN)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: ((data ?? []) as StoredReport[]).map(normalize) }
}

/**
 * The OB and overtime rules that pay this employee, each as kronor per hour.
 * Their own page asks when a break was on the days where the pay depends on
 * it, and the engine that pays them says which those are (computePremiums).
 * None when they could not be read: the day is reported all the same, and the
 * salary run names it if it matters.
 */
export async function ownPremiumRules(service: SupabaseClient, employment: ResolvedEmployment): Promise<PremiumRule[]> {
  const rules = await listShiftPremiumRules(service, { companyId: employment.companyId })
  const own = rules.ok ? rules.data.filter((rule) => ruleAppliesToEmployee(rule, employment.employeeId)) : []
  if (own.length === 0) return []
  const { data: employee, error } = await service
    .from('employees')
    .select('salary_type, hourly_rate, monthly_salary, employment_degree, hours_per_week')
    .eq('company_id', employment.companyId)
    .eq('id', employment.employeeId)
    .maybeSingle()
  if (error || !employee) return []
  const pay = premiumPayBasis(employee as Parameters<typeof premiumPayBasis>[0])
  return own.flatMap((rule) => {
    const price = priceRule(rule, pay)
    if (!price) return []
    // Named one by one: the row also says who else it is for.
    return {
      id: rule.id,
      name: rule.name,
      item_type: rule.item_type,
      day_of_week: rule.day_of_week,
      start_time: rule.start_time,
      end_time: rule.end_time,
      valid_from: rule.valid_from,
      valid_to: rule.valid_to,
      priority: rule.priority,
      is_active: true,
      applies_to_all_employees: true,
      applies_to_employee_ids: [],
      amount_form: 'sek_per_hour' as const,
      sek_per_hour: price.ratePerHour,
      premium_percent: null,
      monthly_divisor: null,
      hourly_divisor: null,
    }
  })
}

/** Report one day's hours for the employer to approve. */
export async function createWorkedHoursReport(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
  input: NewWorkedHoursReport,
): Promise<WorkedHoursReportResult<WorkedHoursReportRow>> {
  // Payroll switched off for the company: nothing new starts there.
  const refusal = await packageStartRefusal(service, employment.companyId, 'payroll')
  if (refusal) return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_CLOSED' }

  const note = input.note?.trim() ? input.note.trim() : null
  const times = shiftColumns(input)
  const { data, error } = await service
    .from('employee_worked_hours_reports')
    .insert({
      company_id: employment.companyId,
      employee_id: employment.employeeId,
      login_id: employment.id,
      requested_by: userId,
      work_date: input.work_date,
      hours: input.hours,
      start_time: times.start_time,
      end_time: times.end_time,
      shifts: times.shifts,
      note,
    })
    .select('id, employee_id, work_date, hours, start_time, end_time, shifts, note, status, decided_at, decision_note, created_at')
    .single()
  if (error) {
    // employee_worked_hours_reports_one_open_per_day: a report for the day waits already.
    if (error.code === '23505') return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DUPLICATE' }
    // employee_worked_hours_reports_within_employment: before the start or after the end date.
    if (error.message?.includes('EMPLOYEE_WORKED_HOURS_REPORT_OUTSIDE_EMPLOYMENT')) {
      return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_OUTSIDE_EMPLOYMENT' }
    }
    return { ok: false, code: error.code === '23514' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR' }
  }
  return { ok: true, data: normalize(data as StoredReport) }
}

/** Withdraw a report the same person made, while it waits. */
export async function withdrawWorkedHoursReport(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
  reportId: string,
): Promise<WorkedHoursReportResult<{ id: string }>> {
  return withdrawOwnReport(
    () => service.from('employee_worked_hours_reports'),
    { reportId, companyId: employment.companyId, employeeId: employment.employeeId, userId },
    { decided: 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED', notFound: 'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND' },
  )
}

/**
 * The company's waiting reports (and any being approved), oldest day first,
 * optionally for one employee, each marked own when userId made it. Member's
 * session.
 */
export async function listPendingWorkedHoursReports(
  supabase: SupabaseClient,
  args: { companyId: string; employeeId?: string; userId: string },
): Promise<WorkedHoursReportResult<CompanyWorkedHoursReportRow[]>> {
  let rows: Array<StoredReport & { requested_by: string }>
  try {
    rows = await fetchAllRows<StoredReport & { requested_by: string }>(({ from, to }) => {
      let query = supabase
        .from('employee_worked_hours_reports')
        .select('id, employee_id, work_date, hours, start_time, end_time, shifts, note, status, decided_at, decision_note, created_at, requested_by')
        .eq('company_id', args.companyId)
        // An approving report is listed too: a claim whose server stopped
        // mid-way lapses and is approved again from here.
        .in('status', ['pending', 'approving'])
      if (args.employeeId) query = query.eq('employee_id', args.employeeId)
      return query
        .order('work_date', { ascending: true })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
    })
  } catch {
    return { ok: false, code: 'INTERNAL_ERROR' }
  }
  return withEmployeeNames(
    supabase,
    args.companyId,
    rows.map(({ requested_by, ...row }) => ({ ...normalize(row), own: requested_by === args.userId })),
  )
}

/** What decide_employee_worked_hours_report answers: the report after the step. */
interface DecidedReport {
  id: string
  employee_id: string
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
  shifts: WorkedShift[] | null
  note: string | null
  status: WorkedHoursReportStatus
  decided_at: string | null
  /** The claim took over a lapsed one, whose day may be registered: it is never released. */
  took_over?: boolean
}

/** The registry code a refusal of decide_employee_worked_hours_report names first in its message. */
export function workedHoursDecisionRefusalCode(error: { message?: string } | null): string {
  return refusalCodeIn(error, [
    'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND',
    'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS',
    'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED',
    'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED',
    'EMPLOYEE_WORKED_HOURS_REPORT_OWN',
    'EMPLOYEE_WORKED_HOURS_REPORT_DAY_NOT_EMPLOYED',
    'FORBIDDEN',
  ])
}

async function decisionStep(
  service: SupabaseClient,
  step: ReportDecisionStep,
): Promise<WorkedHoursReportResult<DecidedReport>> {
  const { data, error } = await service.rpc('decide_employee_worked_hours_report', reportDecisionParams(step))
  if (error || !data) return { ok: false, code: workedHoursDecisionRefusalCode(error) }
  return { ok: true, data: data as DecidedReport }
}

/**
 * Approve or reject a waiting report.
 *
 * The decision itself goes through decide_employee_worked_hours_report on
 * the service client, which locks the report and asks again that the person
 * writes in the company; the day is written on the member's own session, so
 * RLS and the register rules apply to it as in the calendar.
 *
 * Approving claims the report first (pending -> approving): from then on a
 * withdraw by the employee or a reject by a colleague cannot reach it. Then
 * the day is registered (upsertWorkedDays, an idempotent upsert of the day
 * merged with what the calendar holds on it in the same statement, see
 * dayFromReport), and only then is the report approved. A calendar refusal
 * (a run already read the date, or the day's worked and absence hours would
 * pass 24), or a total of hours set on an open run for the period
 * (periodTotalRefusal), releases the claim, so the report waits again and
 * keeps no day. A write that failed may all the same have registered the
 * day, its answer lost: the database releases no claim whose day is in the
 * calendar as reported, and the report is approved instead
 * (failedWriteOutcome).
 *
 * The day's write names the claim (upsertWorkedDays reportClaim), and the
 * database lets it through only while the claim is still the report's, in
 * the write's own transaction under a share lock on the report
 * (salary_worked_days_report_claim_held): a write that arrives after a
 * colleague took the claim over or rejected the report is refused
 * (WORKED_DAYS_CLAIM_LOST, answered as IN_PROGRESS) and writes nothing,
 * however long the request stalled. Before that, a request that has spent a
 * minute since asking for the claim stops on its own (approvalWriteWindow)
 * and answers EMPLOYEE_WORKED_HOURS_REPORT_APPROVAL_TIMED_OUT.
 *
 * A claim that took over a lapsed one is never released: the lapsed claim
 * may have registered the day before its server stopped. On a refusal it
 * approves when the day is in the calendar as reported, and otherwise leaves
 * the report approving and answers the refusal, or
 * EMPLOYEE_WORKED_HOURS_REPORT_DAY_KEPT when the day is there with other
 * hours or times. Such a report can be rejected once its claim has lapsed
 * too and the day is not in the calendar as reported; the database checks
 * both under the row lock.
 */
export async function decideWorkedHoursReport(
  supabase: SupabaseClient,
  service: SupabaseClient,
  args: {
    companyId: string
    reportId: string
    decision: 'approve' | 'reject'
    userId: string
    note?: string | null
  },
): Promise<WorkedHoursReportResult<{ id: string; status: 'approved' | 'rejected'; days_registered: number }>> {
  const step = { companyId: args.companyId, reportId: args.reportId, userId: args.userId }

  if (args.decision === 'reject') {
    const rejected = await decisionStep(service, { ...step, action: 'reject', note: args.note })
    if (!rejected.ok) return rejected
    return { ok: true, data: { id: rejected.data.id, status: 'rejected', days_registered: 0 } }
  }

  const stillOnTime = approvalWriteWindow()
  const claimed = await decisionStep(service, { ...step, action: 'claim' })
  if (!claimed.ok) return claimed
  const report = claimed.data

  const written = await writeReportedDay(supabase, args.companyId, report, {
    stillOnTime,
    reportClaim: { reportId: report.id, claimedAt: report.decided_at ?? '' },
  })
  if (!written.ok) {
    const outcome = await failedWriteOutcome({
      tookOver: report.took_over === true,
      claimLost: written.code === 'WORKED_DAYS_CLAIM_LOST',
      release: () => decisionStep(service, { ...step, action: 'release', claimedAt: report.decided_at }),
      registeredCode: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED',
      inCalendar: () => registeredReportDay(supabase, args.companyId, report),
    })
    if (outcome === 'kept') return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_KEPT' }
    if (outcome === 'refuse') return { ok: false, code: workedDaysRefusalCode(written.code), details: written.details }
  }

  const approved = await decisionStep(service, {
    ...step,
    action: 'approve',
    claimedAt: report.decided_at,
    note: args.note,
  })
  if (!approved.ok) return approved
  return { ok: true, data: { id: report.id, status: 'approved', days_registered: 1 } }
}

/** What an approval writes of a report. */
type ReportedDay = Pick<DecidedReport, 'employee_id' | 'work_date' | 'hours' | 'start_time' | 'end_time' | 'shifts' | 'note'>

/** An approval's write of the reported day, on the member's session; with dryRun, only what that write would be refused for. */
async function writeReportedDay(
  supabase: SupabaseClient,
  companyId: string,
  report: ReportedDay,
  how: Pick<Parameters<typeof upsertWorkedDays>[1], 'dryRun' | 'stillOnTime' | 'reportClaim'>,
) {
  const stored = await listWorkedDays(supabase, {
    companyId,
    employeeId: report.employee_id,
    from: report.work_date,
    to: report.work_date,
  })
  if (!stored.ok) return stored
  // A day already on the date means the calendar keeps the period: no total competes.
  const storedDay = stored.data.some((row) => row.work_date === report.work_date)
  const totalSet = storedDay ? null : await periodTotalRefusal(supabase, companyId, report)
  if (totalSet) return totalSet
  return upsertWorkedDays(supabase, {
    companyId,
    employeeId: report.employee_id,
    days: [dayFromReport(report)],
    keepOmitted: true,
    ...how,
  })
}

/**
 * What approving a waiting report meets in the payroll calendar, for the
 * preview the person approves from: what its write would be refused for, or
 * ok. kept: the calendar takes no write but holds the day as reported
 * already, so the report is approved and the day stays as it is
 * (failedWriteOutcome). A report whose approval has stalled is never refused
 * for that: approving it again is what takes its claim over, and until then
 * it cannot be rejected. A read that failed says nothing of the day, and is
 * answered as it is. Writes nothing. Member's session.
 */
export async function checkReportedDay(
  supabase: SupabaseClient,
  companyId: string,
  report: ReportedDay & Pick<DecidedReport, 'status'>,
): Promise<WorkedHoursReportResult<{ kept: boolean }>> {
  const asked = await writeReportedDay(supabase, companyId, report, { dryRun: true })
  if (asked.ok) return { ok: true, data: { kept: false } }
  if (asked.code === 'INTERNAL_ERROR') return asked
  const kept = (await registeredReportDay(supabase, companyId, report)) === 'registered'
  return kept || report.status === 'approving' ? { ok: true, data: { kept } } : asked
}

/**
 * The day an approval writes, merged with what the calendar holds on that
 * date as the calendar's own batch write does: the reported hours always
 * win, the reported shifts and note when there are any, and otherwise the day
 * keeps its stored times (the shift-premium window) and note. The run link
 * is the calendar's and is always kept. A field the report leaves out is not
 * named (upsertWorkedDays keepOmitted), so the merge happens inside the
 * upsert statement and a colleague's edit of the day just before it is kept.
 */
export function dayFromReport(
  report: Pick<DecidedReport, 'work_date' | 'hours' | 'start_time' | 'end_time' | 'shifts' | 'note'>,
): WorkedDayInput {
  return {
    work_date: report.work_date,
    hours: Number(report.hours),
    ...(shiftsOfDay(report).length > 0 ? shiftColumns(report) : {}),
    ...(report.note != null ? { notes: report.note } : {}),
  }
}

/**
 * A refusal when an open run (draft or review) whose avvikelseperiod holds
 * the day prices this hourly employee's period from a total set on the run
 * row (run-employees.ts, accounted#1) and the calendar has no day in that
 * period. Calendar days win at calculation, so one approved day would
 * replace the whole total; the calendar takes no worked hours while a total
 * is set (SalaryCalendar workedHoursFromTotal), and approval holds the same
 * line. The employer clears the total first, or rejects the report. Null
 * when nothing competes; a failed read refuses too. Member's session.
 */
async function periodTotalRefusal(
  supabase: SupabaseClient,
  companyId: string,
  report: Pick<ReportedDay, 'employee_id' | 'work_date'>,
): Promise<{ ok: false; code: string; details?: Record<string, unknown> } | null> {
  const failed = { ok: false as const, code: 'INTERNAL_ERROR' }
  const { data: runs, error: runError } = await supabase
    .from('salary_runs')
    .select('id, period_year, period_month, deviation_period_start, deviation_period_end')
    .eq('company_id', companyId)
    .in('status', [...PRE_APPROVAL_STATUSES])
  if (runError) return failed
  const windows = new Map<string, { start: string; end: string }>()
  for (const run of (runs ?? []) as Array<RunDeviationSource & { id: string }>) {
    const window = runDeviationWindow(run)
    if (window.start <= report.work_date && report.work_date <= window.end) windows.set(run.id, window)
  }
  if (windows.size === 0) return null

  const { data: rosterRows, error: rosterError } = await supabase
    .from('salary_run_employees')
    .select('salary_run_id, hours_worked, employee:employees(salary_type)')
    .eq('company_id', companyId)
    .eq('employee_id', report.employee_id)
    .in('salary_run_id', [...windows.keys()])
  if (rosterError) return failed
  // The live pay type, as run-employees.ts checks it: the row's is a snapshot.
  const totals = ((rosterRows ?? []) as Array<{
    salary_run_id: string
    hours_worked: number | string | null
    employee?: { salary_type?: string | null } | null
  }>).filter((row) => row.employee?.salary_type === 'hourly' && Number(row.hours_worked) > 0)

  for (const row of totals) {
    const window = windows.get(row.salary_run_id)
    if (!window) continue
    const days = await listWorkedDays(supabase, {
      companyId,
      employeeId: report.employee_id,
      from: window.start,
      to: window.end,
    })
    if (!days.ok) return failed
    if (days.data.length === 0) {
      return {
        ok: false,
        code: 'EMPLOYEE_WORKED_HOURS_REPORT_PERIOD_TOTAL',
        // Not the total itself: a key without payroll:read gets this refusal too.
        details: { salary_run_id: row.salary_run_id },
      }
    }
  }
  return null
}

/**
 * The registry code for a refusal of the worked-days write. The 24-hour cap
 * on one day's worked and absence hours comes back from ./worked-days.ts as
 * WORKED_HOURS_CONFLICT, a write stopped past the claim's deadline as
 * WORKED_DAYS_WRITE_TOO_LATE and a write whose claim is no longer the
 * report's as WORKED_DAYS_CLAIM_LOST, which the registry names for this
 * flow; the rest (register locks, late days, permissions) are registry codes
 * already.
 */
function workedDaysRefusalCode(code: string): string {
  if (code === 'WORKED_HOURS_CONFLICT') return 'EMPLOYEE_WORKED_HOURS_REPORT_OVER_24'
  if (code === 'WORKED_DAYS_WRITE_TOO_LATE') return 'EMPLOYEE_WORKED_HOURS_REPORT_APPROVAL_TIMED_OUT'
  // Someone else holds or decided the report now: this request wrote nothing.
  if (code === 'WORKED_DAYS_CLAIM_LOST') return 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS'
  return code
}

/**
 * Whether the report's day is in the calendar: registered when the day holds
 * the reported hours and shifts, other when the day is there with other
 * values, missing when there is no day or the read fails. Member's session.
 */
async function registeredReportDay(
  supabase: SupabaseClient,
  companyId: string,
  report: ReportedDay,
): Promise<'registered' | 'other' | 'missing'> {
  const listed = await listWorkedDays(supabase, {
    companyId,
    employeeId: report.employee_id,
    from: report.work_date,
    to: report.work_date,
  })
  if (!listed.ok) return 'missing'
  const day = listed.data.find((row) => row.work_date === report.work_date)
  if (!day) return 'missing'
  // A report without times keeps the day's stored ones (dayFromReport).
  // Compared to the second, as the database's reject guard compares them.
  const asReported = shiftsOfDay(report).length === 0 || sameShifts(day, report)
  return Number(day.hours) === Number(report.hours) && asReported ? 'registered' : 'other'
}
