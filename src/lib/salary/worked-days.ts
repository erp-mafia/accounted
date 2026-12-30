/**
 * Shared worked-hours (tidrapport) commands.
 *
 * Single source of truth for reading and writing salary_worked_days rows:
 * the per-day register that drives base salary for hourly employees
 * (hourly_rate x sum(hours)) and feeds the shift-premium engine (OB) through
 * the day's shifts (worked-shifts.ts). Consumed by the internal dashboard routes
 * (app/api/salary/employees/[id]/worked-hours), the v1 REST route
 * (app/api/v1/companies/[companyId]/employees/[id]/worked-days) and the MCP
 * operations (lib/operations/salary-employee-setup.ts).
 *
 * One row per (employee, work_date): the unique index
 * idx_salary_worked_days_unique (migration 20260512120000). Re-marking a day
 * overwrites it. The 24h cap across worked + absence hours on one date is a
 * DB trigger shared with salary_absence_days (20260512120100); it raises
 * check_violation with a 'Total tid' message.
 *
 * The calculation engine (lib/salary/run-calculation.ts) reads these rows by
 * the run's deviation window (deviation_period_start..end), not the pay
 * month, so hours must be registered on the dates they were worked.
 *
 * Every write first checks the register lock (lib/salary/register-locks.ts):
 * days a run in review, approved, paid or booked has already read are refused
 * with SALARY_REGISTER_DATES_LOCKED_BY_RUN, dry runs included. Draft runs and
 * corrected originals never lock. Hours on a date a paid or declared run read
 * are late days: they are written only with carriedToRunId, the next run that
 * is neither paid nor declared, which pays them (lib/salary/late-days.ts). A
 * write a draft run reads clears its calculation (invalidate-calculation.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { applyListPage } from '@/lib/api/v1/pagination'
import { invalidateRegisterReaders, invalidateRunCalculationAgain } from './invalidate-calculation'
import { clearsOpenRuns, runNoLongerOpen } from './open-run'
import { CarriedToRunIdSchema, registerRowReadByRun } from './late-days'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { checkRegisterRangeDelete, planRegisterUpsert } from './register-locks'
import { namingReportClaim, type ReportClaim } from './report-claim'
import { defaultDayHours, sameHours } from './work-schedule'
import { sameClockTime, sentHours, shiftColumns, shiftHours, shiftsOfDay, shiftsText, shiftsToTheMinute, type WorkedShift } from './worked-shifts'
import { dayShiftsProblem, ShiftTimesSchema } from './worked-shifts-schema'
import { isSaneDateString, SANE_DATE_MESSAGE } from '@/lib/invariants/iso-date'
import { clockTimeSchema, isoDateSchema } from '@/lib/invariants/zod'

export type WorkedDaysResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

export interface WorkedDayRow {
  id: string
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
  /** Set when the day was worked in more than one shift. Read with shiftsOfDay. */
  shifts: WorkedShift[] | null
  notes: string | null
  salary_run_employee_id: string | null
  /** The later run that pays these hours (a late day), or null: the run whose window holds the date. */
  carried_to_run_id: string | null
  created_at: string
  updated_at: string
}

export interface WorkedDayInput {
  work_date: string
  hours: number
  start_time?: string | null
  end_time?: string | null
  /** The day's shifts in the order worked, instead of start_time and end_time. */
  shifts?: WorkedShift[] | null
  notes?: string | null
  salary_run_employee_id?: string | null
}

/**
 * A stored row as the API doors answer it (v1 and MCP): a qualified id, hours
 * as a number (numeric columns can arrive as strings from PostgREST), no run
 * link of the dashboard's.
 */
export function toWorkedDayResource(row: WorkedDayRow) {
  return {
    salary_worked_day_id: row.id,
    work_date: row.work_date,
    hours: Number(row.hours),
    start_time: row.start_time,
    end_time: row.end_time,
    shifts: shiftsOfDay(row),
    notes: row.notes,
    carried_to_run_id: row.carried_to_run_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/** The would-be row a dry-run echoes: the input shape, no ids or timestamps. */
export interface WorkedDayPreview {
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
  shifts: WorkedShift[]
  notes: string | null
  carried_to_run_id: string | null
}

/**
 * A day as it would be registered, with the registered day it writes over
 * under `replaces`: the person who approves it reads the one against the
 * other. Without one when the date is free, or when nothing they can read
 * goes: the hours are the same, the times to the minute too, and no note is
 * lost.
 */
export function withReplacedDay<Day extends WorkedDayInput>(
  day: Day,
  registered: readonly WorkedDayRow[],
): Day & { replaces?: { hours: number; shifts: WorkedShift[]; notes: string | null } } {
  const before = registered.find((row) => row.work_date === day.work_date)
  if (!before) return day
  const hours = Number(before.hours)
  const losesNote = before.notes && before.notes !== day.notes
  if (sameHours(hours, day.hours) && shiftsText(before) === shiftsText(day) && !losesNote) return day
  return { ...day, replaces: { hours, shifts: shiftsToTheMinute(before), notes: before.notes } }
}

/**
 * Hard cap on a range (list) and on the number of days in one upsert: one
 * quarter + buffer, same semantics as ABSENCE_RANGE_MAX_DAYS. Keeps payloads
 * bounded and makes the range the pagination (no cursor on the GET).
 */
export const WORKED_DAYS_RANGE_MAX_DAYS = 92

// Select projections and the on-conflict target are literal strings at each
// call site on purpose: tests/schema/no-phantom-columns.test.ts can only check
// column names it can read statically.

/**
 * Number of inclusive days in [from, to], or null when either date does not
 * parse or the range is inverted.
 */
export function workedDaysRangeSpan(from: string, to: string): number | null {
  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null
  return Math.round((end - start) / 86_400_000) + 1
}

// ──────────────────────────────────────────────────────────────────
// API request contract. The v1 route and the MCP operations
// (lib/operations/salary-employee-setup.ts) validate with these, so the two
// doors accept exactly the same days. The dashboard forms keep their own
// Swedish-worded schemas in lib/api/schemas.ts (UpsertWorkedDaySchema,
// BatchUpsertWorkedDaysSchema, WorkedHoursRangeQuerySchema).
// ──────────────────────────────────────────────────────────────────

/** An inclusive date range: the list, and the range delete. */
export const ApiWorkedDaysRangeSchema = z
  .object({
    from: isoDateSchema.describe('YYYY-MM-DD. First day of the range (inclusive). Required.'),
    to: isoDateSchema.describe('YYYY-MM-DD. Last day of the range (inclusive), not before from. Required.'),
  })
  .refine((v) => v.from <= v.to, { message: 'from must be <= to', path: ['from'] })

/**
 * One day of an API upsert. Same validators as UpsertWorkedDaySchema minus
 * salary_run_employee_id: the run link is set by the dashboard, never by an
 * API caller. The hours are the caller's, stated or as the sum of the shifts:
 * there is no "assume a full day" default on the API. A day can be sent back
 * as it was answered: null is none, and both ways of saying the times are
 * taken when they say the same.
 */
export const ApiWorkedDaySchema = z
  .object({
    work_date: isoDateSchema
      .refine(isSaneDateString, SANE_DATE_MESSAGE)
      .describe('YYYY-MM-DD. The date the work started. A shift that passes midnight stays on it.'),
    hours: z
      .number()
      .positive()
      .max(24)
      .optional()
      .describe('Hours worked, breaks not counted: what an hourly employee is paid for. Required, except with shifts: left out, it is the sum of them.'),
    // The times feed the shift-premium engine (worked-shifts.ts).
    start_time: clockTimeSchema
      .nullish()
      .describe('HH:MM (or HH:MM:SS), Swedish time. When the day was one shift without a break. Send end_time too, or neither.'),
    end_time: clockTimeSchema
      .nullish()
      .describe('HH:MM (or HH:MM:SS), Swedish time. At or before start_time, the shift ended the next day.'),
    shifts: ShiftTimesSchema.optional().describe(
      'Instead of start_time and end_time, for a day with a break or with several shifts: each {start_time, end_time} in the order worked. The time between two shifts is not working time and gets no OB.',
    ),
    notes: z.string().max(2000).nullish(),
  })
  .refine(
    (d) => (d.start_time == null && d.end_time == null) || (d.start_time != null && d.end_time != null),
    { message: 'Provide both start_time and end_time, or neither.', path: ['start_time'] },
  )
  .refine(
    ({ shifts, start_time, end_time }) =>
      !shifts?.length ||
      start_time == null ||
      end_time == null ||
      (sameClockTime(start_time, shifts[0].start_time) && sameClockTime(end_time, shifts[shifts.length - 1].end_time)),
    {
      message: 'With shifts, start_time and end_time are the start of the first shift and the end of the last. Leave them out, or send those.',
      path: ['shifts'],
    },
  )
  .refine((d) => d.hours !== undefined || (d.shifts?.length ?? 0) > 0, {
    message: 'Provide hours, or shifts to count them from.',
    path: ['hours'],
  })
  .superRefine((d, ctx) => {
    if (!d.shifts?.length) return
    const { readable, problem } = dayShiftsProblem(d.shifts, d.hours !== undefined)
    if (problem) {
      ctx.addIssue({ code: 'custom', path: ['shifts', problem.index], message: problem.message })
      return
    }
    if (d.hours !== undefined || !readable || !isSaneDateString(d.work_date)) return
    // Counted hours are held to what stated ones are. Only the two nights the clocks change can break it.
    const hours = shiftHours(d.work_date, d.shifts)
    if (hours > 0 && hours <= 24) return
    ctx.addIssue({
      code: 'custom',
      path: ['hours'],
      message: `The shifts come to ${hours} hours, because the clocks change that night. A day is more than 0 and at most 24: provide hours.`,
    })
  })

/** A day of an API upsert as the register stores it. */
export function workedDayFromApi(day: z.infer<typeof ApiWorkedDaySchema>): WorkedDayInput {
  return {
    work_date: day.work_date,
    hours: sentHours(day.work_date, day) ?? 0,
    ...shiftColumns(day),
    notes: day.notes ?? null,
  }
}

/** The API upsert body: 1..92 explicit days. */
export const ApiWorkedDaysUpsertSchema = z.object({
  days: z.array(ApiWorkedDaySchema).min(1).max(WORKED_DAYS_RANGE_MAX_DAYS),
  carried_to_run_id: CarriedToRunIdSchema.optional(),
})

/**
 * Ownership check: the employee must belong to the company. Exported so the
 * dashboard batch route, which keeps its own write algorithm, shares the
 * same lookup and the same EMPLOYEE_NOT_FOUND code.
 */
export async function assertWorkedDaysEmployee(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<WorkedDaysResult<{ id: string; hours_per_week: number | null; workdays_per_week: number | null }>> {
  const { data, error } = await supabase
    .from('employees')
    .select('id, hours_per_week, workdays_per_week')
    .eq('id', employeeId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: dbDetails(error) }
  }
  if (!data) {
    return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  }
  return { ok: true, data: data as { id: string; hours_per_week: number | null; workdays_per_week: number | null } }
}

function dbDetails(error: { code?: string; message?: string }): Record<string, unknown> {
  return { message: error.message, pg_code: error.code }
}

/**
 * Map a Postgres write error on salary_worked_days to a result code.
 *
 * - 42501: privilege/RLS denial, a server-side configuration error
 *   (DB_PERMISSION_DENIED), kept distinct from INTERNAL_ERROR so the failure
 *   mode is diagnosable.
 * - 'Total tid': the 24h cap trigger (WORKED_HOURS_CONFLICT). The trigger is
 *   shared with absence; the v1 route maps this to the structured
 *   ABSENCE_HOURS_CONFLICT code, the only hours-cap code in the registry.
 * - any other 23514 (hours range CHECK): invalid input (VALIDATION_ERROR).
 * - 'EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST': a write that named a report's
 *   approval claim (reportClaim) after the claim stopped being the report's
 *   (WORKED_DAYS_CLAIM_LOST).
 * - everything else: INTERNAL_ERROR.
 *
 * `details` always carries the raw Postgres message and SQLSTATE so a caller
 * can still render its own user-facing message from them.
 */
export function mapWorkedDaysWriteError(error: { code?: string; message?: string }): {
  code: string
  details: Record<string, unknown>
} {
  const details = dbDetails(error)
  if (error.code === '42501') {
    return { code: 'DB_PERMISSION_DENIED', details }
  }
  if (error.message?.includes('Total tid')) {
    return { code: 'WORKED_HOURS_CONFLICT', details }
  }
  if (error.message?.includes('EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST')) {
    return { code: 'WORKED_DAYS_CLAIM_LOST', details }
  }
  if (error.code === '23514') {
    return { code: 'VALIDATION_ERROR', details }
  }
  return { code: 'INTERNAL_ERROR', details }
}

function toRow(input: WorkedDayInput, companyId: string, employeeId: string, carriedToRunId: string | null) {
  return {
    company_id: companyId,
    employee_id: employeeId,
    work_date: input.work_date,
    hours: input.hours,
    notes: input.notes ?? null,
    salary_run_employee_id: input.salary_run_employee_id ?? null,
    // When it was worked. Persisting it is what lets the shift-premium engine
    // intersect the real hours with the OB rule windows; a row without times
    // falls back to an assumed 08:00-17:00 day, so a night shift would be
    // paid as office hours and OB-tillägg would never trigger.
    ...shiftColumns(input),
    carried_to_run_id: carriedToRunId,
  }
}

/**
 * The request header an approval of a reported day names its claim in
 * (./report-claim.ts). The trigger salary_worked_days_report_claim_held lets
 * the write through only while that claim is still the report's.
 */
export const WORKED_HOURS_CLAIM_HEADER = 'x-accounted-worked-hours-claim'

/** The fields an upsert with keepOmitted leaves out when the day leaves them undefined. */
const KEPT_WHEN_OMITTED = ['notes', 'salary_run_employee_id'] as const

/** The day's times, one value in three columns: named together, or left out together. */
const DAY_TIME_COLUMNS = ['start_time', 'end_time', 'shifts'] as const

/**
 * The row an upsert sends. With keepOmitted a field the day leaves undefined
 * is not named at all: the upsert updates only the columns it names, so a
 * stored day keeps that field in the same statement, and a new day gets the
 * column default (null). Without a later run to carry to, the carry is not
 * named either: the plan only keeps a stored day's carry then (or none for a
 * new day), so a carry a colleague registers during the write is kept.
 */
function upsertRow(
  input: WorkedDayInput,
  row: ReturnType<typeof toRow>,
  keep: { omitted: boolean; carry: boolean },
): Record<string, unknown> {
  if (!keep.omitted) return row
  const named: Record<string, unknown> = { ...row }
  for (const field of KEPT_WHEN_OMITTED) {
    if (input[field] === undefined) delete named[field]
  }
  if (DAY_TIME_COLUMNS.every((field) => input[field] === undefined)) {
    for (const field of DAY_TIME_COLUMNS) delete named[field]
  }
  if (keep.carry) delete named.carried_to_run_id
  return named
}

export async function listWorkedDays(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    from: string
    to: string
    /** Only these dates of the range: a batch write's, which can be years apart. */
    dates?: string[]
  },
): Promise<WorkedDaysResult<WorkedDayRow[]>> {
  const emp = await assertWorkedDaysEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp

  let query = supabase
    .from('salary_worked_days')
    .select('id, work_date, hours, start_time, end_time, shifts, notes, salary_run_employee_id, carried_to_run_id, created_at, updated_at')
    .eq('company_id', args.companyId)
    .eq('employee_id', args.employeeId)
    .gte('work_date', args.from)
    .lte('work_date', args.to)
  if (args.dates) query = query.in('work_date', args.dates)
  const { data, error } = await query.order('work_date', { ascending: true })

  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: dbDetails(error) }
  }
  return { ok: true, data: (data ?? []) as unknown as WorkedDayRow[] }
}

/**
 * One keyset page of the company's worked days: every employee's unless one
 * is named, inactive ones included. Answers up to limit + 1 rows; the extra
 * one says there is a next page.
 */
export async function listCompanyWorkedDays(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId?: string
    from?: string
    to?: string
    page: { limit: number; cursor: string | null; updatedSince: string | null }
  },
): Promise<{ ok: true; data: Array<WorkedDayRow & { employee_id: string }> } | { ok: false; cause: unknown }> {
  let query = supabase
    .from('salary_worked_days')
    .select('id, employee_id, work_date, hours, start_time, end_time, shifts, notes, salary_run_employee_id, carried_to_run_id, created_at, updated_at')
    .eq('company_id', args.companyId)
    .limit(args.page.limit + 1)

  if (args.employeeId) query = query.eq('employee_id', args.employeeId)
  if (args.from) query = query.gte('work_date', args.from)
  if (args.to) query = query.lte('work_date', args.to)

  const { data, error } = await applyListPage(query, { ...args.page, createdAscending: true })
  if (error) return { ok: false, cause: error }
  return { ok: true, data: (data ?? []) as unknown as Array<WorkedDayRow & { employee_id: string }> }
}

/**
 * Replace one day: the dashboard's single-day form. The form describes every
 * field of the day, so an omitted field means "not set" and the upsert names
 * them all. One statement: a refused write (the 24h cap, a run approved
 * since) leaves the stored day as it was. Returns the full stored row. A day
 * carried to a later run keeps its carry. A day without hours is one
 * scheduled day of the employee (defaultDayHours), the form's own default.
 */
export async function replaceWorkedDay(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    day: Omit<WorkedDayInput, 'hours'> & { hours?: number }
    /** The later run (a draft) that takes the day if a paid or declared run already read its date. */
    carriedToRunId?: string | null
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<WorkedDaysResult<WorkedDayRow & Record<string, unknown>>> {
  const emp = await assertWorkedDaysEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp

  const planned = await planRegisterUpsert(supabase, args.companyId, {
    kind: 'worked',
    employeeId: args.employeeId,
    dates: [args.day.work_date],
    carriedToRunId: args.carriedToRunId,
  })
  if (!planned.ok) return planned
  const { plan } = planned

  const cleared = await invalidateRegisterReaders(supabase, args.companyId, {
    employeeId: args.employeeId,
    workedDays: { from: args.day.work_date, to: args.day.work_date },
    salaryRunIds: plan.carriedReaderRunIds,
  })
  if (!cleared.ok) return cleared

  const times = shiftColumns(args.day)
  const { data, error } = await clearsOpenRuns(
    supabase
      .from('salary_worked_days')
      .upsert(
        {
          company_id: args.companyId,
          employee_id: args.employeeId,
          work_date: args.day.work_date,
          hours: args.day.hours ?? defaultDayHours(emp.data.hours_per_week, emp.data.workdays_per_week),
          notes: args.day.notes ?? null,
          salary_run_employee_id: args.day.salary_run_employee_id ?? null,
          start_time: times.start_time,
          end_time: times.end_time,
          shifts: times.shifts,
          carried_to_run_id: plan.carriedTo.get(args.day.work_date) ?? null,
        },
        { onConflict: 'employee_id,work_date' },
      )
      .select()
      .single(),
    { spared: cleared.spared, drafts: plan.draftReaderRunIds },
  )

  if (error) {
    if (runNoLongerOpen(error) && !args.askedAgain) return replaceWorkedDay(supabase, { ...args, askedAgain: true })
    return { ok: false, ...mapWorkedDaysWriteError(error) }
  }
  await invalidateRunCalculationAgain(
    supabase,
    args.companyId,
    { employeeId: args.employeeId, workedDays: { from: args.day.work_date, to: args.day.work_date } },
    { employeeId: args.employeeId, salaryRunIds: plan.carriedReaderRunIds },
  )
  return { ok: true, data: data as unknown as WorkedDayRow & Record<string, unknown> }
}

/**
 * Bulk upsert on the natural key (employee, work_date). One statement: a
 * retry converges on the same end state, and a rejected write (e.g. the 24h
 * cap on one day) rolls back every day in the call without dropping the
 * previously stored rows. Every field of each day is written: an omitted
 * optional field clears the stored value, it does not carry it forward
 * (unless keepOmitted). A day carried to a later run keeps its carry.
 */
export async function upsertWorkedDays(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    days: WorkedDayInput[]
    /** The later run (a draft) that takes the days a paid or declared run already read. */
    carriedToRunId?: string | null
    /** Validate only; return the would-be rows without writing. */
    dryRun?: boolean
    /**
     * Keep a stored day's shift, note and run link where the day leaves them
     * undefined (null still clears), and its carry when no later run is
     * named: the upsert names only the fields given, so the merge with what
     * the row holds happens inside the one statement, with no earlier read a
     * colleague's edit could overtake. One day per call, since every row of
     * one upsert names the same columns.
     */
    keepOmitted?: boolean
    /**
     * Asked right before each write is sent: false stops the call before it
     * sends any, with WORKED_DAYS_WRITE_TOO_LATE. A write already sent is not
     * called back. An approval of a reported day passes its claim's deadline
     * (lib/salary/worked-hours-reports.ts).
     */
    stillOnTime?: () => boolean
    /**
     * The approval claim on an employee's worked-hours report this write
     * registers the day of. The upsert names it in WORKED_HOURS_CLAIM_HEADER,
     * and the database refuses the write (WORKED_DAYS_CLAIM_LOST) once the
     * claim is no longer the report's, however late the write arrives.
     */
    reportClaim?: ReportClaim
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<WorkedDaysResult<{ count: number; days: WorkedDayRow[] | WorkedDayPreview[] }>> {
  const emp = await assertWorkedDaysEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp

  if (args.days.length > WORKED_DAYS_RANGE_MAX_DAYS) {
    return {
      ok: false,
      code: 'WORKED_DAYS_RANGE_TOO_LARGE',
      details: { count: args.days.length, max_days: WORKED_DAYS_RANGE_MAX_DAYS },
    }
  }

  // A date twice in one call would make ON CONFLICT touch the same row twice
  // (Postgres rejects that with 21000). Reject it up front so the caller sees
  // which dates collided instead of an opaque statement error.
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const day of args.days) {
    if (seen.has(day.work_date)) duplicates.add(day.work_date)
    seen.add(day.work_date)
  }
  if (duplicates.size > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        field: 'days',
        message: 'Each work_date may appear at most once per request.',
        duplicate_dates: Array.from(duplicates).sort(),
      },
    }
  }
  if (args.keepOmitted && args.days.length > 1) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'days', message: 'keepOmitted writes one day per call.' },
    }
  }

  // Checked before the dry-run branch on purpose: a preview must report the
  // lock, that is what the preview is for. An empty list never queries.
  const planned = await planRegisterUpsert(supabase, args.companyId, {
    kind: 'worked',
    employeeId: args.employeeId,
    dates: args.days.map((day) => day.work_date),
    carriedToRunId: args.carriedToRunId,
  })
  if (!planned.ok) return planned
  const { plan } = planned

  const rows = args.days.map((day) =>
    toRow(day, args.companyId, args.employeeId, plan.carriedTo.get(day.work_date) ?? null),
  )

  if (args.dryRun) {
    return {
      ok: true,
      data: {
        count: rows.length,
        days: rows.map((r) => ({
          work_date: r.work_date,
          hours: r.hours,
          start_time: r.start_time,
          end_time: r.end_time,
          shifts: shiftsOfDay(r),
          notes: r.notes,
          carried_to_run_id: r.carried_to_run_id,
        })),
      },
    }
  }

  if (rows.length === 0) {
    return { ok: true, data: { count: 0, days: [] } }
  }

  const tooLate = { ok: false as const, code: 'WORKED_DAYS_WRITE_TOO_LATE' }
  if (args.stillOnTime && !args.stillOnTime()) return tooLate

  const dates = args.days.map((day) => day.work_date).sort()
  const cleared = await invalidateRegisterReaders(supabase, args.companyId, {
    employeeId: args.employeeId,
    workedDays: { from: dates[0], to: dates[dates.length - 1] },
    salaryRunIds: plan.carriedReaderRunIds,
  })
  if (!cleared.ok) return cleared

  if (args.stillOnTime && !args.stillOnTime()) return tooLate
  const write = clearsOpenRuns(
    supabase
      .from('salary_worked_days')
      .upsert(
        rows.map((row, i) =>
          upsertRow(args.days[i], row, { omitted: args.keepOmitted === true, carry: !args.carriedToRunId }),
        ),
        { onConflict: 'employee_id,work_date' },
      )
      .select('id, work_date, hours, start_time, end_time, shifts, notes, salary_run_employee_id, carried_to_run_id, created_at, updated_at'),
    { spared: cleared.spared, drafts: plan.draftReaderRunIds },
  )
  const { data, error } = await namingReportClaim(write, WORKED_HOURS_CLAIM_HEADER, args.reportClaim)

  if (error) {
    if (runNoLongerOpen(error) && !args.askedAgain) return upsertWorkedDays(supabase, { ...args, askedAgain: true })
    return { ok: false, ...mapWorkedDaysWriteError(error) }
  }
  await invalidateRunCalculationAgain(
    supabase,
    args.companyId,
    { employeeId: args.employeeId, workedDays: { from: dates[0], to: dates[dates.length - 1] } },
    { employeeId: args.employeeId, salaryRunIds: plan.carriedReaderRunIds },
  )

  const stored = (data ?? []) as unknown as WorkedDayRow[]
  return { ok: true, data: { count: stored.length, days: stored } }
}

export async function deleteWorkedDaysRange(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    from: string
    to: string
    /** Validate only; do not delete. */
    dryRun?: boolean
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<WorkedDaysResult<{ deleted_count: number }>> {
  const emp = await assertWorkedDaysEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp

  // Judged by the rows the range reaches, the dry run included: a row a
  // calculated, approved, paid or booked run reads (through its window or a
  // carry) is not deleted.
  const checked = await checkRegisterRangeDelete(supabase, args.companyId, {
    kind: 'worked',
    employeeId: args.employeeId,
    from: args.from,
    to: args.to,
  })
  if (!checked.ok) return checked

  if (args.dryRun) {
    // Count what WOULD be deleted so the preview is informative.
    const { count, error } = await supabase
      .from('salary_worked_days')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', args.companyId)
      .eq('employee_id', args.employeeId)
      .gte('work_date', args.from)
      .lte('work_date', args.to)
    if (error) {
      return { ok: false, code: 'INTERNAL_ERROR', details: dbDetails(error) }
    }
    return { ok: true, data: { deleted_count: count ?? 0 } }
  }

  const cleared = await invalidateRegisterReaders(supabase, args.companyId, {
    employeeId: args.employeeId,
    workedDays: { from: args.from, to: args.to },
    salaryRunIds: checked.carriedReaderRunIds,
  })
  if (!cleared.ok) return cleared

  const { count, error } = await clearsOpenRuns(
    supabase
      .from('salary_worked_days')
      .delete({ count: 'exact' })
      .eq('company_id', args.companyId)
      .eq('employee_id', args.employeeId)
      .gte('work_date', args.from)
      .lte('work_date', args.to),
    { spared: cleared.spared, drafts: checked.draftReaderRunIds },
  )

  if (error) {
    if (runNoLongerOpen(error) && !args.askedAgain) return deleteWorkedDaysRange(supabase, { ...args, askedAgain: true })
    return { ok: false, code: 'INTERNAL_ERROR', details: dbDetails(error) }
  }
  await invalidateRunCalculationAgain(
    supabase,
    args.companyId,
    { employeeId: args.employeeId, workedDays: { from: args.from, to: args.to } },
    { employeeId: args.employeeId, salaryRunIds: checked.carriedReaderRunIds },
  )
  return { ok: true, data: { deleted_count: count ?? 0 } }
}

/**
 * The hours a salary run reads per employee, as the calculation reads them
 * (run-calculation.ts): the window's days that no later run carries, and the
 * late days carried to this run (or a run it corrects) from outside the
 * window. For a summary of the run (lib/salary/run-review.ts); the
 * calculation keeps its own read, which also carries the shift times.
 */
export async function loadRunWorkedHours(
  supabase: SupabaseClient,
  args: { companyId: string; employeeIds: readonly string[]; window: { start: string; end: string }; readerRunIds: readonly string[] },
): Promise<Map<string, number>> {
  const hours = new Map<string, number>()
  if (args.employeeIds.length === 0) return hours
  type Row = { employee_id: string; hours: number; work_date: string; carried_to_run_id: string | null }
  const [windowRows, lateRows] = await Promise.all([
    fetchAllRows<Row>(({ from, to }) =>
      supabase
        .from('salary_worked_days')
        .select('employee_id, hours, work_date, carried_to_run_id')
        .eq('company_id', args.companyId)
        .in('employee_id', [...args.employeeIds])
        .gte('work_date', args.window.start)
        .lte('work_date', args.window.end)
        .order('employee_id')
        .order('work_date')
        .range(from, to),
    ),
    fetchAllRows<Row>(({ from, to }) =>
      supabase
        .from('salary_worked_days')
        .select('employee_id, hours, work_date, carried_to_run_id')
        .eq('company_id', args.companyId)
        .in('carried_to_run_id', [...args.readerRunIds])
        .order('employee_id')
        .order('work_date')
        .range(from, to),
    ),
  ])
  const rows = [
    ...windowRows.filter((row) => registerRowReadByRun(row, args.readerRunIds, true)),
    ...lateRows.filter((row) => row.work_date < args.window.start || row.work_date > args.window.end),
  ]
  for (const row of rows) hours.set(row.employee_id, (hours.get(row.employee_id) ?? 0) + Number(row.hours))
  return hours
}
