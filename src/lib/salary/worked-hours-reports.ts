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
import { listWorkedDays, upsertWorkedDays, type WorkedDayInput, type WorkedDayRow } from './worked-days'

export type WorkedHoursReportResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

/** approving: claimed by an approver while the day is written (decideWorkedHoursReport). */
export type WorkedHoursReportStatus = 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'

export interface WorkedHoursReportRow {
  id: string
  employee_id: string
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
  note: string | null
  status: WorkedHoursReportStatus
  decided_at: string | null
  decision_note: string | null
  created_at: string
}

/** A report as the employer's list shows it: with the employee's name. */
export interface CompanyWorkedHoursReportRow extends WorkedHoursReportRow {
  employee_name: string
}

export interface NewWorkedHoursReport {
  work_date: string
  hours: number
  start_time?: string | null
  end_time?: string | null
  note?: string | null
}

/** How many of a person's reports their page shows, newest day first. */
export const OWN_WORKED_HOURS_REPORTS_SHOWN = 100

// Literal select strings at each call site: tests/schema/no-phantom-columns
// reads them statically.

/** Postgres answers time columns as HH:MM:SS; the pages show HH:MM. */
function toMinutes(time: string | null): string | null {
  return time ? time.slice(0, 5) : null
}

function normalize<T extends WorkedHoursReportRow>(row: T): T {
  return { ...row, hours: Number(row.hours), start_time: toMinutes(row.start_time), end_time: toMinutes(row.end_time) }
}

/** What the signed-in person reported for this employment, newest day first. */
export async function listOwnWorkedHoursReports(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
): Promise<WorkedHoursReportResult<WorkedHoursReportRow[]>> {
  const { data, error } = await service
    .from('employee_worked_hours_reports')
    .select('id, employee_id, work_date, hours, start_time, end_time, note, status, decided_at, decision_note, created_at')
    .eq('company_id', employment.companyId)
    .eq('employee_id', employment.employeeId)
    .eq('requested_by', userId)
    .order('work_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(OWN_WORKED_HOURS_REPORTS_SHOWN)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: ((data ?? []) as WorkedHoursReportRow[]).map(normalize) }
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
  const { data, error } = await service
    .from('employee_worked_hours_reports')
    .insert({
      company_id: employment.companyId,
      employee_id: employment.employeeId,
      login_id: employment.id,
      requested_by: userId,
      work_date: input.work_date,
      hours: input.hours,
      start_time: input.start_time ?? null,
      end_time: input.end_time ?? null,
      note,
    })
    .select('id, employee_id, work_date, hours, start_time, end_time, note, status, decided_at, decision_note, created_at')
    .single()
  if (error) {
    // employee_worked_hours_reports_one_open_per_day: a report for the day waits already.
    if (error.code === '23505') return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DUPLICATE' }
    return { ok: false, code: error.code === '23514' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR' }
  }
  return { ok: true, data: normalize(data as WorkedHoursReportRow) }
}

/** Withdraw a report the same person made, while it waits. */
export async function withdrawWorkedHoursReport(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
  reportId: string,
): Promise<WorkedHoursReportResult<{ id: string }>> {
  const { data, error } = await service
    .from('employee_worked_hours_reports')
    .update({ status: 'withdrawn' })
    .eq('id', reportId)
    .eq('company_id', employment.companyId)
    .eq('employee_id', employment.employeeId)
    .eq('requested_by', userId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (data) return { ok: true, data: { id: (data as { id: string }).id } }

  const { data: existing, error: readError } = await service
    .from('employee_worked_hours_reports')
    .select('id')
    .eq('id', reportId)
    .eq('company_id', employment.companyId)
    .eq('employee_id', employment.employeeId)
    .eq('requested_by', userId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'INTERNAL_ERROR' }
  return {
    ok: false,
    code: existing ? 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED' : 'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND',
  }
}

/** The company's waiting reports (and any being approved), oldest day first, optionally for one employee. Member's session. */
export async function listPendingWorkedHoursReports(
  supabase: SupabaseClient,
  args: { companyId: string; employeeId?: string },
): Promise<WorkedHoursReportResult<CompanyWorkedHoursReportRow[]>> {
  let rows: WorkedHoursReportRow[]
  try {
    rows = await fetchAllRows<WorkedHoursReportRow>(({ from, to }) => {
      let query = supabase
        .from('employee_worked_hours_reports')
        .select('id, employee_id, work_date, hours, start_time, end_time, note, status, decided_at, decision_note, created_at')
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
  return withEmployeeNames(supabase, args.companyId, rows.map(normalize))
}

/** What decide_employee_worked_hours_report answers: the report after the step. */
interface DecidedReport {
  id: string
  employee_id: string
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
  note: string | null
  status: WorkedHoursReportStatus
  decided_at: string | null
  /** The claim took over a lapsed one, whose day may be registered: it is never released. */
  took_over?: boolean
}

/** The registry code a refusal of decide_employee_worked_hours_report names first in its message. */
export function workedHoursDecisionRefusalCode(error: { message?: string } | null): string {
  const message = error?.message ?? ''
  for (const code of [
    'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND',
    'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS',
    'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED',
    'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED',
    'FORBIDDEN',
  ]) {
    if (message.includes(code)) return code
  }
  return 'INTERNAL_ERROR'
}

async function decisionStep(
  service: SupabaseClient,
  args: {
    companyId: string
    reportId: string
    userId: string
    action: 'claim' | 'approve' | 'release' | 'reject'
    claimedAt?: string | null
    note?: string | null
  },
): Promise<WorkedHoursReportResult<DecidedReport>> {
  const { data, error } = await service.rpc('decide_employee_worked_hours_report', {
    p_company_id: args.companyId,
    p_report_id: args.reportId,
    p_actor: args.userId,
    p_action: args.action,
    p_claimed_at: args.claimedAt ?? null,
    p_note: args.note?.trim() ? args.note.trim() : null,
  })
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
 * merged with what the calendar held on it, see dayFromReport), and only
 * then is the report approved. A calendar refusal (a run already read the date, or the day's
 * worked and absence hours would pass 24), or a total of hours set on an open
 * run for the period (periodTotalRefusal), releases the claim, so the report
 * waits again and keeps no day.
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

  const claimed = await decisionStep(service, { ...step, action: 'claim' })
  if (!claimed.ok) return claimed
  const report = claimed.data

  const stored = await listWorkedDays(supabase, {
    companyId: args.companyId,
    employeeId: report.employee_id,
    from: report.work_date,
    to: report.work_date,
  })
  const storedDay = stored.ok ? stored.data.find((row) => row.work_date === report.work_date) : undefined
  // A day already on the date means the calendar keeps the period: no total competes.
  const totalSet = stored.ok && !storedDay ? await periodTotalRefusal(supabase, args.companyId, report) : null
  const written = !stored.ok
    ? stored
    : (totalSet ??
      (await upsertWorkedDays(supabase, {
        companyId: args.companyId,
        employeeId: report.employee_id,
        days: [dayFromReport(report, storedDay)],
      })))
  if (!written.ok) {
    const refusal = { ok: false as const, code: workedDaysRefusalCode(written.code), details: written.details }
    if (!report.took_over) {
      // This claim wrote no day (the upsert is one statement): the report
      // waits again. Should the release itself fail, the claim lapses on its own.
      await decisionStep(service, { ...step, action: 'release', claimedAt: report.decided_at })
      return refusal
    }
    // A takeover: the lapsed claim's day may be in the calendar, so the
    // report is never released. Approved when the day is there as reported;
    // otherwise it stays approving and the person sees the refusal, or that
    // the day already there has other hours and was kept.
    const present = await registeredReportDay(supabase, args.companyId, report)
    if (present === 'other') return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_KEPT' }
    if (present === 'missing') return refusal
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

/**
 * The day an approval writes, merged with what the calendar already holds on
 * that date as the calendar's own batch write does: the reported hours
 * always win, the reported shift and note when there is one, and otherwise
 * the day keeps its stored times (the shift-premium window) and note. The
 * run link is the calendar's and is always kept.
 */
function dayFromReport(report: DecidedReport, stored: WorkedDayRow | undefined): WorkedDayInput {
  const reportedShift = report.start_time != null && report.end_time != null
  return {
    work_date: report.work_date,
    hours: Number(report.hours),
    start_time: reportedShift ? report.start_time : (stored?.start_time ?? null),
    end_time: reportedShift ? report.end_time : (stored?.end_time ?? null),
    notes: report.note ?? stored?.notes ?? null,
    salary_run_employee_id: stored?.salary_run_employee_id ?? null,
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
  report: DecidedReport,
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
        details: { salary_run_id: row.salary_run_id, hours_worked: Number(row.hours_worked) },
      }
    }
  }
  return null
}

/**
 * The registry code for a refusal of the worked-days write. The 24-hour cap
 * on one day's worked and absence hours comes back from ./worked-days.ts as
 * WORKED_HOURS_CONFLICT, which the registry names for this flow; the rest
 * (register locks, late days, permissions) are registry codes already.
 */
function workedDaysRefusalCode(code: string): string {
  return code === 'WORKED_HOURS_CONFLICT' ? 'EMPLOYEE_WORKED_HOURS_REPORT_OVER_24' : code
}

/**
 * Whether the report's day is in the calendar: registered when the day holds
 * the reported hours and shift, other when the day is there with other
 * values, missing when there is no day or the read fails. Member's session.
 */
async function registeredReportDay(
  supabase: SupabaseClient,
  companyId: string,
  report: DecidedReport,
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
  const sameShift =
    report.start_time == null ||
    (toSeconds(day.start_time) === toSeconds(report.start_time) && toSeconds(day.end_time) === toSeconds(report.end_time))
  return Number(day.hours) === Number(report.hours) && sameShift ? 'registered' : 'other'
}

/** A time as HH:MM:SS, whether it came as HH:MM or HH:MM:SS. */
function toSeconds(time: string | null): string | null {
  return time ? (time.length === 5 ? `${time}:00` : time.slice(0, 8)) : null
}
