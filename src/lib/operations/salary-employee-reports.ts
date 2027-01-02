/**
 * What employees report through their own login (absence, vacation and
 * worked hours at /anstalld), for the employer's API and agents: the list of
 * reports waiting for a decision, and the decision.
 *
 *   salary.absence-requests.list            the waiting absence requests
 *   salary.absence-requests.decide          approve or reject one (staged on MCP)
 *   salary.worked-hours-reports.list        the waiting hours reports
 *   salary.worked-hours-reports.decide      approve or reject one (staged on MCP)
 *
 * The decisions run the dashboard's own services (lib/salary/absence-
 * requests.ts, worked-hours-reports.ts): the request is claimed, the days are
 * written through the calendar's register path (locks, late days), and only
 * then approved; decide_employee_* checks again that the person deciding
 * writes in the company and did not make the report. On MCP an agent only
 * proposes the decision: the person who approves the proposal is the one
 * who decides, and is checked as such.
 */
import { z } from 'zod'
import { readsPayroll } from '@/lib/auth/scope-catalog'
import { dbError } from '@/lib/errors/db-error'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { createServiceClient } from '@/lib/supabase/server'
import { ABSENCE_TYPES, type AbsenceType } from '@/lib/salary/absence-types'
import { assertEmployee, expandDateRange, listAbsenceDays } from '@/lib/salary/absence'
import {
  checkRequestedDays,
  decideAbsenceRequest,
  listPendingAbsenceRequests,
  type AbsenceRequestStatus,
} from '@/lib/salary/absence-requests'
import {
  checkReportedDay,
  dayFromReport,
  decideWorkedHoursReport,
  listPendingWorkedHoursReports,
  reportTimes,
  type WorkedHoursReportStatus,
} from '@/lib/salary/worked-hours-reports'
import { overwrittenAbsenceFor, overwrittenDates } from '@/lib/salary/overwritten-days'
import { registerRefusalMessageSv } from '@/lib/salary/register-locks'
import { listWorkedDays, withReplacedDay } from '@/lib/salary/worked-days'
import { defaultDayHours } from '@/lib/salary/work-schedule'
import { shiftColumns } from '@/lib/salary/worked-shifts'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

type OperationFailure = Extract<OperationOutcome<unknown>, { ok: false }>

/**
 * A refused decision as an operation outcome: a register refusal names the
 * run and dates that hold them (details and the sentence), anything else is
 * its registry code alone, as on the dashboard's decision routes.
 */
function refused(result: { code: string; details?: Record<string, unknown> }): OperationFailure {
  if (result.code === 'INTERNAL_ERROR') return { ok: false, code: 'INTERNAL_ERROR', error: dbError(result.details) }
  const messageSv = result.details ? registerRefusalMessageSv(result.code, result.details, 'api') : null
  return {
    ok: false,
    code: result.code,
    ...(result.details ? { details: result.details } : {}),
    ...(messageSv ? { messageSv } : {}),
  }
}

const DecisionSchema = z.enum(['approve', 'reject']).describe('approve registers the reported days in the payroll calendar; reject writes nothing.')
const DecisionNoteSchema = z
  .string()
  .trim()
  .max(500)
  .nullable()
  .optional()
  .describe('A note the employee sees on their page with the decision.')

const REGISTER_PITFALL =
  'Approving writes the days through the payroll calendar: a date a calculated, approved, paid or booked salary run has read is refused (SALARY_REGISTER_DATES_LOCKED_BY_RUN, or SALARY_REGISTER_LATE_DAY_REFUSED for a late day), nothing is written and the report waits again. Draft runs never lock.'
const STALLED_PITFALL =
  'A report left in status approving by an approval that stalled has to be approved again before it can be rejected, so its dry run is not refused for what a salary run has read.'
const OWN_PITFALL =
  'The person who made the report never decides it, also when they write in the company (own: true in the list). On MCP the person who approves the proposal is the one who decides.'

// ---------------------------------------------------------------------------
// Absence requests
// ---------------------------------------------------------------------------

const AbsenceRequestResource = z.object({
  absence_request_id: z.string().uuid(),
  employee_id: z.string().uuid(),
  employee_name: z.string(),
  date_from: z.string(),
  date_to: z.string(),
  absence_type: z.enum(ABSENCE_TYPES),
  hours_per_day: z.number().nullable().describe('null: one scheduled day of the employee per weekday.'),
  note: z.string().nullable(),
  status: z.enum(['pending', 'approving']).describe('approving: being approved right now, or a claim that stalled and is approved again from here.'),
  created_at: z.string(),
  own: z.boolean().describe('The caller made this request through an employee login of their own: they cannot decide it.'),
})

export const ABSENCE_REQUEST_EXAMPLE = {
  absence_request_id: '5d2c…',
  employee_id: 'a8f1…',
  employee_name: 'Anna Andersson',
  date_from: '2026-12-21',
  date_to: '2026-12-23',
  absence_type: 'vacation',
  hours_per_day: null,
  note: 'Jul',
  status: 'pending',
  created_at: '2026-12-10T08:12:00Z',
  own: false,
}

export const salaryAbsenceRequestsList = defineOperation({
  id: 'salary.absence-requests.list',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the absence employees reported that waits for a decision.',
    description:
      'Returns the absence and vacation employees reported through their own login and that nobody has approved or rejected yet, oldest first: who, which dates, which type, hours per day and their note. Narrow with employee_id.',
    useWhen:
      'Before a salary run is calculated, to see what the employees have reported and still waits for the employer; or when the person asks what is waiting for them.',
    doNotUseFor:
      'Absence already in the payroll calendar (approved or registered by the employer): gnubok_list_absence. Registering absence yourself: gnubok_register_absence.',
    pitfalls: [
      'Only waiting requests are listed: an approved one is in the calendar, a rejected or withdrawn one is gone.',
      OWN_PITFALL,
    ],
    example: {
      request: {},
      response: { data: { absence_requests: [ABSENCE_REQUEST_EXAMPLE] }, meta: META },
    },
  },
  input: z.object({
    employee_id: z.string().uuid().optional().describe("Only this employee's requests. Default: every employee's."),
  }),
  output: z.object({ absence_requests: z.array(AbsenceRequestResource) }),
  errorCodes: ['VALIDATION_ERROR'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/salary/absence-requests',
  },
  mcp: {
    name: 'gnubok_list_absence_requests',
    title: 'List Absence Requests',
    description:
      'Absence and vacation employees reported through their own login that waits for the employer to approve or reject: who, dates, type, their note.',
    keywords: ['frånvaroanmälan', 'semesteransökan', 'ledighetsansökan', 'att godkänna', 'anställd rapporterat', 'sjukanmälan', 'vab'],
  },
  run: async (ctx, { employee_id }) => {
    const result = await listPendingAbsenceRequests(ctx.supabase, {
      companyId: ctx.companyId,
      employeeId: employee_id,
      userId: ctx.userId,
    })
    if (!result.ok) return { ok: false, code: 'INTERNAL_ERROR', error: dbError(undefined) }
    return {
      ok: true,
      data: {
        absence_requests: result.data.map((row) => ({
          absence_request_id: row.id,
          employee_id: row.employee_id,
          employee_name: row.employee_name,
          date_from: row.date_from,
          date_to: row.date_to,
          absence_type: row.absence_type,
          hours_per_day: row.hours_per_day === null ? null : Number(row.hours_per_day),
          note: row.note,
          status: row.status as 'pending' | 'approving',
          created_at: row.created_at,
          own: row.own,
        })),
      },
    }
  },
})

/** A waiting request as the staging preview reads it, or the refusal a decision would meet first. */
async function waitingAbsenceRequest(ctx: OperationContext, requestId: string) {
  const { data, error } = await ctx.supabase
    .from('employee_absence_requests')
    .select('id, employee_id, date_from, date_to, absence_type, hours_per_day, note, status')
    .eq('company_id', ctx.companyId)
    .eq('id', requestId)
    .maybeSingle()
  if (error) return { ok: false as const, failure: { ok: false, code: 'INTERNAL_ERROR', error: dbError(error) } as OperationFailure }
  if (!data) return { ok: false as const, failure: { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND' } as OperationFailure }
  const row = data as {
    id: string
    employee_id: string
    date_from: string
    date_to: string
    absence_type: AbsenceType
    hours_per_day: number | string | null
    note: string | null
    status: AbsenceRequestStatus
  }
  if (row.status !== 'pending' && row.status !== 'approving') {
    return { ok: false as const, failure: { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED', details: { status: row.status } } as OperationFailure }
  }
  return { ok: true as const, row: { ...row, hours_per_day: row.hours_per_day == null ? null : Number(row.hours_per_day) } }
}

/** Whose days a proposal is about, for the person who approves it. */
export async function employeeName(ctx: OperationContext, employeeId: string): Promise<string | null> {
  // read-error-ignored: only the name in the staging preview; the write reads the employee itself
  const { data } = await ctx.supabase
    .from('employees')
    .select('first_name, last_name')
    .eq('company_id', ctx.companyId)
    .eq('id', employeeId)
    .maybeSingle()
  const row = data as { first_name: string; last_name: string } | null
  return row ? `${row.first_name} ${row.last_name}`.trim() : null
}

/** The employee a staged preview names (employeeName), for the title of the proposal. */
export function namedEmployee(preview?: Record<string, unknown>): string | null {
  return typeof preview?.employee_name === 'string' && preview.employee_name ? preview.employee_name : null
}

const DecidedSchema = z.object({
  status: z.enum(['approved', 'rejected']),
  days_registered: z.number().int().describe('The days approving wrote into the payroll calendar; 0 when rejected.'),
})

export const salaryAbsenceRequestsDecide = defineOperation({
  id: 'salary.absence-requests.decide',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Approve or reject absence an employee reported.',
    description:
      "Approve writes the request's weekdays into the payroll calendar as the reported type (vacation, sick, VAB...), with the reported hours or one scheduled day each, and marks the request approved; the salary run reads them like absence the employer registered. Reject writes nothing and marks it rejected. The employee sees the decision and the note on their page. The dry run (the staging preview) checks that the request still waits, and is refused at once when a salary run has read any of the days (SALARY_REGISTER_DATES_LOCKED_BY_RUN), unless they all hold the reported hours already and stay as they are. It counts the days of an approval (days_to_register) and lists the registered days it writes over (overwritten_days). A key without payroll:read gets only their dates, also of a day that stays the same (overwritten_dates), and not what the employee wrote.",
    useWhen:
      'The person decides on what an employee reported ("approve Anna\'s vacation"), or before a salary run so the reported absence is in it.',
    doNotUseFor:
      'Absence nobody reported: gnubok_register_absence. Changing the dates: reject, and the employee reports again, or register the right days yourself.',
    pitfalls: [
      REGISTER_PITFALL,
      OWN_PITFALL,
      'A request someone is approving right now answers EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS; one already decided or withdrawn answers EMPLOYEE_ABSENCE_REQUEST_DECIDED.',
      STALLED_PITFALL,
      'Vacation is whole days: a vacation request with hours under the scheduled day is refused (ABSENCE_VACATION_WHOLE_DAYS).',
      'Approving does not recalculate a draft salary run: call gnubok_calculate_salary_run afterwards.',
    ],
    example: {
      request: { absence_request_id: '5d2c…', decision: 'approve' },
      response: { data: { absence_request_id: '5d2c…', status: 'approved', days_registered: 3 }, meta: META },
    },
  },
  input: z.object({
    absence_request_id: z.string().uuid(),
    decision: DecisionSchema,
    note: DecisionNoteSchema,
  }),
  output: DecidedSchema.extend({ absence_request_id: z.string().uuid() }),
  errorCodes: [
    'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND',
    'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS',
    'EMPLOYEE_ABSENCE_REQUEST_DECIDED',
    'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED',
    'EMPLOYEE_ABSENCE_REQUEST_DAYS_KEPT',
    'EMPLOYEE_ABSENCE_REQUEST_APPROVAL_TIMED_OUT',
    'EMPLOYEE_ABSENCE_REQUEST_OWN',
    'ABSENCE_VACATION_WHOLE_DAYS',
    'ABSENCE_HOURS_CONFLICT',
    'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
    'SALARY_REGISTER_LATE_DAY_REFUSED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/salary/absence-requests/:id/decision',
    pathParams: { id: 'absence_request_id' },
  },
  mcp: {
    name: 'gnubok_decide_absence_request',
    title: 'Decide Absence Request',
    description:
      "Stage approving or rejecting absence an employee reported (gnubok_list_absence_requests). Approving writes the days into the payroll calendar; the person who approves the proposal decides.",
    keywords: ['godkänn frånvaro', 'godkänn semester', 'avslå ledighet', 'frånvaroanmälan', 'semesteransökan', 'att godkänna'],
    stage: {
      pendingType: 'decide_absence_request',
      title: (input, preview) => {
        const name = namedEmployee(preview)
        if (input.decision === 'reject') {
          return name
            ? stagedTitle('reject_absence_request_for')`Avslå rapporterad frånvaro för ${name}`
            : stagedTitle('reject_absence_request')`Avslå rapporterad frånvaro`
        }
        return name
          ? stagedTitle('approve_absence_request_for')`Godkänn rapporterad frånvaro för ${name}`
          : stagedTitle('approve_absence_request')`Godkänn rapporterad frånvaro`
      },
    },
  },
  run: async (ctx, { absence_request_id, decision, note }, { dryRun }) => {
    if (dryRun) {
      const waiting = await waitingAbsenceRequest(ctx, absence_request_id)
      if (!waiting.ok) return waiting.failure
      const { row } = waiting
      const checked = decision === 'approve' ? await checkRequestedDays(ctx.supabase, ctx.companyId, row) : null
      if (checked && !checked.ok) return refused(checked)
      const dates = decision === 'approve' ? (expandDateRange(row.date_from, row.date_to) ?? []) : []
      const employee = await assertEmployee(ctx.supabase, ctx.companyId, row.employee_id)
      if (!employee.ok) return refused(employee)
      const hours = row.hours_per_day ?? defaultDayHours(employee.data.hours_per_week, employee.data.workdays_per_week)
      const registered = await listAbsenceDays(ctx.supabase, {
        companyId: ctx.companyId,
        employeeId: row.employee_id,
        from: row.date_from,
        to: row.date_to,
        absenceType: row.absence_type,
      })
      if (!registered.ok) return refused(registered)
      const written = { dates: checked?.data.kept ? [] : dates, hours, notes: row.note }
      return {
        ok: true,
        dryRun: true,
        preview: {
          absence_request_id,
          decision,
          employee_id: row.employee_id,
          employee_name: await employeeName(ctx, row.employee_id),
          absence_type: row.absence_type,
          date_from: row.date_from,
          date_to: row.date_to,
          hours_per_day: hours,
          days_to_register: dates.length,
          ...overwrittenAbsenceFor(ctx.keyScopes, registered.data, written),
          ...(readsPayroll(ctx.keyScopes) ? { employee_note: row.note } : {}),
          decision_note: note ?? null,
        },
      }
    }
    const result = await decideAbsenceRequest(ctx.supabase, createServiceClient(), {
      companyId: ctx.companyId,
      requestId: absence_request_id,
      decision,
      userId: ctx.userId,
      note: note ?? null,
    })
    if (!result.ok) return refused(result)
    return {
      ok: true,
      data: { absence_request_id: result.data.id, status: result.data.status, days_registered: result.data.days_registered },
    }
  },
})

// ---------------------------------------------------------------------------
// Worked-hours reports
// ---------------------------------------------------------------------------

const WorkedHoursReportResource = z.object({
  worked_hours_report_id: z.string().uuid(),
  employee_id: z.string().uuid(),
  employee_name: z.string(),
  work_date: z.string(),
  hours: z.number(),
  start_time: z.string().nullable().describe('The first start. null: the employee gave the hours alone.'),
  end_time: z.string().nullable().describe('The last end.'),
  shifts: z
    .array(z.object({ start_time: z.string(), end_time: z.string() }))
    .describe('The shifts in the order worked: the time between two is a break and gets no OB. Empty without times.'),
  note: z.string().nullable(),
  status: z.enum(['pending', 'approving']),
  created_at: z.string(),
  own: z.boolean().describe('The caller made this report through an employee login of their own: they cannot decide it.'),
})

export const WORKED_HOURS_REPORT_EXAMPLE = {
  worked_hours_report_id: '0e7b…',
  employee_id: 'a8f1…',
  employee_name: 'Omar Haddad',
  work_date: '2026-12-12',
  hours: 7,
  start_time: '16:00',
  end_time: '23:30',
  shifts: [
    { start_time: '16:00', end_time: '19:00' },
    { start_time: '19:30', end_time: '23:30' },
  ],
  note: null,
  status: 'pending',
  created_at: '2026-12-12T23:41:00Z',
  own: false,
}

export const salaryWorkedHoursReportsList = defineOperation({
  id: 'salary.worked-hours-reports.list',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the hours employees reported that wait for a decision.',
    description:
      'Returns the worked hours employees reported through their own login and that nobody has approved or rejected yet, oldest day first: who, which day, hours, shift times and their note. Narrow with employee_id.',
    useWhen:
      'Before a salary run is calculated for employees paid by the hour or with OB and overtime rules, to see what waits for the employer.',
    doNotUseFor:
      'Hours already in the calendar: gnubok_list_worked_days. Registering hours yourself: gnubok_set_worked_days.',
    pitfalls: ['Only waiting reports are listed.', OWN_PITFALL],
    example: {
      request: {},
      response: { data: { worked_hours_reports: [WORKED_HOURS_REPORT_EXAMPLE] }, meta: META },
    },
  },
  input: z.object({
    employee_id: z.string().uuid().optional().describe("Only this employee's reports. Default: every employee's."),
  }),
  output: z.object({ worked_hours_reports: z.array(WorkedHoursReportResource) }),
  errorCodes: ['VALIDATION_ERROR'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/salary/worked-hours-reports',
  },
  mcp: {
    name: 'gnubok_list_worked_hours_reports',
    title: 'List Worked Hours Reports',
    description:
      'Worked hours employees reported through their own login that wait for the employer to approve or reject: who, day, hours, shift times.',
    keywords: ['tidrapport', 'rapporterade timmar', 'att godkänna', 'arbetade timmar', 'anställd rapporterat', 'timlön'],
  },
  run: async (ctx, { employee_id }) => {
    const result = await listPendingWorkedHoursReports(ctx.supabase, {
      companyId: ctx.companyId,
      employeeId: employee_id,
      userId: ctx.userId,
    })
    if (!result.ok) return { ok: false, code: 'INTERNAL_ERROR', error: dbError(undefined) }
    return {
      ok: true,
      data: {
        worked_hours_reports: result.data.map((row) => ({
          worked_hours_report_id: row.id,
          employee_id: row.employee_id,
          employee_name: row.employee_name,
          work_date: row.work_date,
          hours: Number(row.hours),
          start_time: row.start_time,
          end_time: row.end_time,
          shifts: row.shifts,
          note: row.note,
          status: row.status as 'pending' | 'approving',
          created_at: row.created_at,
          own: row.own,
        })),
      },
    }
  },
})

export const salaryWorkedHoursReportsDecide = defineOperation({
  id: 'salary.worked-hours-reports.decide',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Approve or reject hours an employee reported.',
    description:
      "Approve writes the reported day into the payroll calendar (the worked-days register: hours and shift times, which hourly pay and the OB and overtime rules read) and marks the report approved. Reject writes nothing and marks it rejected. The employee sees the decision and the note. The dry run (the staging preview) checks that the report still waits, and is refused at once when an open salary run holds the period's hours as a total (EMPLOYEE_WORKED_HOURS_REPORT_PERIOD_TOTAL) or a run has read the day (SALARY_REGISTER_DATES_LOCKED_BY_RUN), unless the day holds the reported hours already and stays as it is. It shows the day as an approval leaves it, with the registered day it writes over (replaces). A key without payroll:read gets the day as it was reported, without what the employee wrote, and only the date of a registered day it writes over, also one that stays the same (overwritten_dates).",
    useWhen: 'The person decides on hours an employee reported, or before a salary run so the reported hours are in it.',
    doNotUseFor: 'Hours nobody reported: gnubok_set_worked_days. Other hours than reported: reject, then register the right ones.',
    pitfalls: [
      REGISTER_PITFALL,
      OWN_PITFALL,
      'A report someone is approving right now answers EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS; one already decided or withdrawn answers EMPLOYEE_WORKED_HOURS_REPORT_DECIDED.',
      STALLED_PITFALL,
      'Approving does not recalculate a draft salary run: call gnubok_calculate_salary_run afterwards.',
    ],
    example: {
      request: { worked_hours_report_id: '0e7b…', decision: 'approve' },
      response: { data: { worked_hours_report_id: '0e7b…', status: 'approved', days_registered: 1 }, meta: META },
    },
  },
  input: z.object({
    worked_hours_report_id: z.string().uuid(),
    decision: DecisionSchema,
    note: DecisionNoteSchema,
  }),
  output: DecidedSchema.extend({ worked_hours_report_id: z.string().uuid() }),
  errorCodes: [
    'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND',
    'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS',
    'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED',
    'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED',
    'EMPLOYEE_WORKED_HOURS_REPORT_DAY_KEPT',
    'EMPLOYEE_WORKED_HOURS_REPORT_DAY_NOT_EMPLOYED',
    'EMPLOYEE_WORKED_HOURS_REPORT_OVER_24',
    'EMPLOYEE_WORKED_HOURS_REPORT_PERIOD_TOTAL',
    'EMPLOYEE_WORKED_HOURS_REPORT_APPROVAL_TIMED_OUT',
    'EMPLOYEE_WORKED_HOURS_REPORT_OWN',
    'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
    'SALARY_REGISTER_LATE_DAY_REFUSED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/salary/worked-hours-reports/:id/decision',
    pathParams: { id: 'worked_hours_report_id' },
  },
  mcp: {
    name: 'gnubok_decide_worked_hours_report',
    title: 'Decide Worked Hours Report',
    description:
      'Stage approving or rejecting hours an employee reported (gnubok_list_worked_hours_reports). Approving writes the day into the payroll calendar; the person who approves the proposal decides.',
    keywords: ['godkänn tidrapport', 'godkänn timmar', 'avslå timmar', 'tidrapport', 'att godkänna'],
    stage: {
      pendingType: 'decide_worked_hours_report',
      title: (input, preview) => {
        const name = namedEmployee(preview)
        if (input.decision === 'reject') {
          return name
            ? stagedTitle('reject_worked_hours_report_for')`Avslå rapporterade timmar för ${name}`
            : stagedTitle('reject_worked_hours_report')`Avslå rapporterade timmar`
        }
        return name
          ? stagedTitle('approve_worked_hours_report_for')`Godkänn rapporterade timmar för ${name}`
          : stagedTitle('approve_worked_hours_report')`Godkänn rapporterade timmar`
      },
    },
  },
  run: async (ctx, { worked_hours_report_id, decision, note }, { dryRun }) => {
    if (dryRun) {
      const { data, error } = await ctx.supabase
        .from('employee_worked_hours_reports')
        .select('id, employee_id, work_date, hours, start_time, end_time, shifts, note, status')
        .eq('company_id', ctx.companyId)
        .eq('id', worked_hours_report_id)
        .maybeSingle()
      if (error) return { ok: false, code: 'INTERNAL_ERROR', error: dbError(error) }
      if (!data) return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND' }
      const row = data as { employee_id: string; work_date: string; hours: number; note: string | null; status: WorkedHoursReportStatus } & Parameters<typeof reportTimes>[0]
      if (row.status !== 'pending' && row.status !== 'approving') {
        return { ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED', details: { status: row.status } }
      }
      const checked = decision === 'approve' ? await checkReportedDay(ctx.supabase, ctx.companyId, row) : null
      if (checked && !checked.ok) return refused(checked)
      const registered = await listWorkedDays(ctx.supabase, {
        companyId: ctx.companyId,
        employeeId: row.employee_id,
        from: row.work_date,
        to: row.work_date,
      })
      if (!registered.ok) return refused(registered)
      // The day as an approval leaves it: what the report says, over what is registered. A day the calendar keeps gets no new note either.
      const before = decision === 'approve' ? registered.data : []
      const written = checked?.data.kept ? { ...row, note: null } : row
      const day = withReplacedDay({ ...before[0], ...dayFromReport(written) }, before)
      return {
        ok: true,
        dryRun: true,
        preview: {
          worked_hours_report_id,
          decision,
          employee_id: row.employee_id,
          employee_name: await employeeName(ctx, row.employee_id),
          work_date: day.work_date,
          hours: day.hours,
          ...(readsPayroll(ctx.keyScopes)
            ? {
                ...reportTimes(shiftColumns(day)),
                notes: day.notes ?? null,
                carried_to_run_id: before[0]?.carried_to_run_id ?? null,
                ...(day.replaces ? { replaces: day.replaces } : {}),
                employee_note: row.note,
              }
            : { ...reportTimes(row), ...overwrittenDates(before.length > 0 && !checked?.data.kept ? [day.work_date] : []) }),
          days_to_register: decision === 'approve' ? 1 : 0,
          decision_note: note ?? null,
        },
      }
    }
    const result = await decideWorkedHoursReport(ctx.supabase, createServiceClient(), {
      companyId: ctx.companyId,
      reportId: worked_hours_report_id,
      decision,
      userId: ctx.userId,
      note: note ?? null,
    })
    if (!result.ok) return refused(result)
    return {
      ok: true,
      data: { worked_hours_report_id: result.data.id, status: result.data.status, days_registered: result.data.days_registered },
    }
  },
})
