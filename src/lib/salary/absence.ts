/**
 * Shared absence (frånvaro) commands.
 *
 * Single source of truth for reading and writing salary_absence_days rows,
 * consumed by the internal dashboard route
 * (app/api/salary/employees/[id]/absence), the v1 REST routes, and the MCP
 * staged-operation executor (register_absence).
 *
 * Storage is strictly PER-DAY rows: sjuklönelagen mechanics (karensavdrag
 * boundary, återinsjuknande 5-day merge, högriskskydd 12-month cap, day 14/15
 * FK transition) and AGI 2025+ per-event Frånvarouppgift are all derived from
 * day rows by the calculation engine. The API accepts ranges for ergonomics
 * and expands them server-side.
 *
 * Upserts use a native ON CONFLICT upsert on the natural key (employee,
 * date, type): atomic and truly idempotent, so PUT retries are safe and a
 * rejected write (e.g. the 24h cap) never drops existing rows.
 *
 * Every write first checks the register lock (lib/salary/register-locks.ts):
 * days a run in review, approved, paid or booked has already read are refused
 * with SALARY_REGISTER_DATES_LOCKED_BY_RUN, dry runs included. Draft runs and
 * corrected originals never lock. A new day on a date a paid or declared run
 * read is a late day: it is written only with carriedToRunId, the next run
 * that is neither paid nor declared, and that run deducts it and reports it
 * in its AGI (lib/salary/late-days.ts). A write a draft run reads clears its
 * calculation (invalidate-calculation.ts).
 *
 * A day without stated hours is one scheduled day of the employee
 * (work-schedule.ts defaultDayHours), the length the calendar offers and the
 * calculation weighs a row against. No door defaults the hours itself.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { applyListPage } from '@/lib/api/v1/pagination'
import { invalidateRegisterReaders, invalidateRunCalculationAgain } from './invalidate-calculation'
import { clearsOpenRuns, runNoLongerOpen } from './open-run'
import { checkRegisterRangeDelete, planRegisterUpsert } from './register-locks'
import { namingReportClaim, type ReportClaim } from './report-claim'
import { defaultDayHours, sameHours } from './work-schedule'

export type AbsenceResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

export interface AbsenceDayRow {
  id: string
  absence_date: string
  absence_type: string
  hours: number
  notes: string | null
  salary_run_employee_id: string | null
  /** The later run that settles this day (a late day), or null: the run whose window holds the date. */
  carried_to_run_id: string | null
  created_at: string
  updated_at: string
}

/** Hard cap on range size: one quarter + buffer. Keeps payloads bounded and
 * makes the range the pagination (no cursor needed on the GET). */
export const ABSENCE_RANGE_MAX_DAYS = 92

// Select projections are literal strings at each call site on purpose:
// tests/schema/no-phantom-columns.test.ts can only check column names it can
// read statically.

/** The employee must belong to the company. Answers the schedule a day without stated hours is written by. */
export async function assertEmployee(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<AbsenceResult<{ id: string; hours_per_week: number | null; workdays_per_week: number | null }>> {
  const { data, error } = await supabase
    .from('employees')
    .select('id, hours_per_week, workdays_per_week')
    .eq('id', employeeId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  if (!data) {
    return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  }
  return { ok: true, data: data as { id: string; hours_per_week: number | null; workdays_per_week: number | null } }
}

/**
 * Vacation is whole days (Semesterlagen 3 a §), and the salary run counts
 * each row as one (register-vacation-days.ts). Hours below the employee's
 * scheduled day are refused here rather than counted as a day nobody meant.
 * A hundredth of an hour of room: 40 h over 3 days is 13.333 h a day, 13.34
 * as a stored day (defaultDayHours) and 13.33 as anybody would type it.
 */
function partialVacationRefusal(
  absenceType: string,
  hours: number | undefined,
  employee: { hours_per_week: number | null; workdays_per_week: number | null },
): { ok: false; code: string; details: Record<string, unknown> } | null {
  if (absenceType !== 'vacation' || hours === undefined) return null
  const scheduled = defaultDayHours(employee.hours_per_week, employee.workdays_per_week)
  if (scheduled - hours < 0.015) return null
  return {
    ok: false,
    code: 'ABSENCE_VACATION_WHOLE_DAYS',
    details: { hours_per_day: hours, scheduled_hours_per_day: scheduled },
  }
}

/** Expand [from, to] (inclusive, ISO dates) to per-day ISO strings.
 * Returns null when the range is inverted or exceeds the cap. */
export function expandDateRange(
  from: string,
  to: string,
  opts: { includeWeekends?: boolean } = {},
): string[] | null {
  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null

  const DAY_MS = 86_400_000
  const spanDays = Math.round((end - start) / DAY_MS) + 1
  if (spanDays > ABSENCE_RANGE_MAX_DAYS) return null

  const dates: string[] = []
  for (let t = start; t <= end; t += DAY_MS) {
    const d = new Date(t)
    const dow = d.getUTCDay() // 0 = Sunday, 6 = Saturday
    if (!opts.includeWeekends && (dow === 0 || dow === 6)) continue
    dates.push(d.toISOString().slice(0, 10))
  }
  return dates
}

/**
 * The request header an approval of an employee's absence report names its
 * claim in (./report-claim.ts). The trigger
 * salary_absence_days_request_claim_held lets the write through only while
 * that claim is still the report's.
 */
export const ABSENCE_CLAIM_HEADER = 'x-accounted-absence-claim'

function mapInsertError(error: { code?: string; message?: string }): {
  code: string
  details?: Record<string, unknown>
} {
  // Privilege/RLS denial (42501). Seen when a DB trigger writes to a
  // protected table as SECURITY INVOKER (the franvaro audit-table bug fixed
  // in migration 20260813120000): a server-side configuration error, kept
  // distinct from INTERNAL_ERROR so the failure mode is diagnosable.
  if (error.code === '42501') {
    return { code: 'DB_PERMISSION_DENIED', details: { message: error.message } }
  }
  // The 24h cap trigger raises check_violation with 'Total tid' text when
  // worked + absence hours exceed 24h for the same date.
  if (error.message?.includes('Total tid')) {
    return { code: 'ABSENCE_HOURS_CONFLICT', details: { message: error.message } }
  }
  // A write that named an absence report's approval claim (reportClaim)
  // after the claim stopped being the report's.
  if (error.message?.includes('EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST')) {
    return { code: 'ABSENCE_CLAIM_LOST', details: { message: error.message } }
  }
  // Any other CHECK violation (hours range, absence_type enum) is invalid
  // input, not an hours conflict.
  if (error.code === '23514') {
    return { code: 'VALIDATION_ERROR', details: { message: error.message } }
  }
  return { code: 'INTERNAL_ERROR', details: { message: error.message } }
}

export async function listAbsenceDays(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    from: string
    to: string
    absenceType?: string
  },
): Promise<AbsenceResult<AbsenceDayRow[]>> {
  const emp = await assertEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp

  let query = supabase
    .from('salary_absence_days')
    .select('id, absence_date, absence_type, hours, notes, salary_run_employee_id, carried_to_run_id, created_at, updated_at')
    .eq('company_id', args.companyId)
    .eq('employee_id', args.employeeId)
    .gte('absence_date', args.from)
    .lte('absence_date', args.to)
    .order('absence_date', { ascending: true })

  if (args.absenceType) {
    query = query.eq('absence_type', args.absenceType)
  }

  const { data, error } = await query
  if (error) {
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  return { ok: true, data: (data ?? []) as unknown as AbsenceDayRow[] }
}

/**
 * The registered days that an upsert of absence writes over: those of its
 * type that hold other hours, or a note it does not keep. The person who
 * approves it sees each as it is registered.
 */
export function overwrittenAbsence(
  registered: readonly AbsenceDayRow[],
  written: { dates: readonly string[]; hours: number; notes?: string | null },
): Array<{ absence_date: string; hours: number; notes: string | null }> {
  return registered
    .filter((row) => written.dates.includes(row.absence_date))
    .filter((row) => !sameHours(Number(row.hours), written.hours) || (row.notes && row.notes !== written.notes))
    .map((row) => ({ absence_date: row.absence_date, hours: Number(row.hours), notes: row.notes }))
}

/**
 * One keyset page of the company's absence days: every employee's unless one
 * is named, inactive ones included. Answers up to limit + 1 rows; the extra
 * one says there is a next page.
 */
export async function listCompanyAbsenceDays(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId?: string
    absenceType?: string
    from?: string
    to?: string
    page: { limit: number; cursor: string | null; updatedSince: string | null }
  },
): Promise<{ ok: true; data: Array<AbsenceDayRow & { employee_id: string }> } | { ok: false; cause: unknown }> {
  let query = supabase
    .from('salary_absence_days')
    .select('id, employee_id, absence_date, absence_type, hours, notes, salary_run_employee_id, carried_to_run_id, created_at, updated_at')
    .eq('company_id', args.companyId)
    .limit(args.page.limit + 1)

  if (args.employeeId) query = query.eq('employee_id', args.employeeId)
  if (args.absenceType) query = query.eq('absence_type', args.absenceType)
  if (args.from) query = query.gte('absence_date', args.from)
  if (args.to) query = query.lte('absence_date', args.to)

  const { data, error } = await applyListPage(query, { ...args.page, createdAscending: true })
  if (error) return { ok: false, cause: error }
  return { ok: true, data: (data ?? []) as unknown as Array<AbsenceDayRow & { employee_id: string }> }
}

export async function upsertAbsenceDay(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    day: {
      absence_date: string
      absence_type: string
      /** Omitted: one scheduled day of the employee. */
      hours?: number
      notes?: string | null
      salary_run_employee_id?: string | null
    }
    /** The later run (a draft) that takes the day if a paid or declared run already read its date. */
    carriedToRunId?: string | null
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<AbsenceResult<AbsenceDayRow>> {
  const emp = await assertEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp
  const partial = partialVacationRefusal(args.day.absence_type, args.day.hours, emp.data)
  if (partial) return partial

  const planned = await planRegisterUpsert(supabase, args.companyId, {
    kind: 'absence',
    employeeId: args.employeeId,
    dates: [args.day.absence_date],
    absenceType: args.day.absence_type,
    carriedToRunId: args.carriedToRunId,
  })
  if (!planned.ok) return planned
  const { plan } = planned

  const cleared = await invalidateRegisterReaders(supabase, args.companyId, {
    employeeId: args.employeeId,
    absenceDays: { from: args.day.absence_date, to: args.day.absence_date },
    salaryRunIds: plan.carriedReaderRunIds,
  })
  if (!cleared.ok) return cleared

  // Atomic upsert on the natural-key unique index: a rejected write (24h
  // cap, constraint) leaves any existing row untouched.
  const { data, error } = await clearsOpenRuns(
    supabase
      .from('salary_absence_days')
      .upsert(
        {
          company_id: args.companyId,
          employee_id: args.employeeId,
          absence_date: args.day.absence_date,
          absence_type: args.day.absence_type,
          hours: args.day.hours ?? defaultDayHours(emp.data.hours_per_week, emp.data.workdays_per_week),
          notes: args.day.notes ?? null,
          salary_run_employee_id: args.day.salary_run_employee_id ?? null,
          carried_to_run_id: plan.carriedTo.get(args.day.absence_date) ?? null,
        },
        { onConflict: 'employee_id,absence_date,absence_type' },
      )
      .select('id, absence_date, absence_type, hours, notes, salary_run_employee_id, carried_to_run_id, created_at, updated_at')
      .single(),
    { spared: cleared.spared, drafts: plan.draftReaderRunIds },
  )

  if (error) {
    if (runNoLongerOpen(error) && !args.askedAgain) return upsertAbsenceDay(supabase, { ...args, askedAgain: true })
    const mapped = mapInsertError(error)
    return { ok: false, ...mapped }
  }
  await invalidateRunCalculationAgain(
    supabase,
    args.companyId,
    { employeeId: args.employeeId, absenceDays: { from: args.day.absence_date, to: args.day.absence_date } },
    { employeeId: args.employeeId, salaryRunIds: plan.carriedReaderRunIds },
  )
  return { ok: true, data: data as unknown as AbsenceDayRow }
}

export async function upsertAbsenceRange(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    from: string
    to: string
    absenceType: string
    /** Omitted: one scheduled day of the employee. */
    hoursPerDay?: number
    notes?: string | null
    includeWeekends?: boolean
    /** The later run (a draft) that takes the days a paid or declared run already read. */
    carriedToRunId?: string | null
    /** Validate + expand only; return the would-be days without writing. */
    dryRun?: boolean
    /**
     * Asked right before each write is sent, the run invalidation and then
     * the days: false sends no more, and the call answers
     * ABSENCE_WRITE_TOO_LATE. A write already sent is not called back. An
     * approval of reported absence passes its claim's deadline
     * (lib/salary/absence-requests.ts).
     */
    stillOnTime?: () => boolean
    /**
     * The approval claim on an employee's absence report this write
     * registers the days of. The upsert names it in ABSENCE_CLAIM_HEADER,
     * and the database refuses the write (ABSENCE_CLAIM_LOST) once the claim
     * is no longer the report's, however late the write arrives.
     */
    reportClaim?: ReportClaim
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<
  AbsenceResult<{
    count: number
    hours_per_day: number
    days:
      | AbsenceDayRow[]
      | Array<{ absence_date: string; absence_type: string; hours: number; carried_to_run_id: string | null }>
    /** The Saturdays and Sundays of the range nothing was registered on, for the caller to say so. */
    skipped_weekend_dates: string[]
  }>
> {
  const emp = await assertEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp
  const partial = partialVacationRefusal(args.absenceType, args.hoursPerDay, emp.data)
  if (partial) return partial

  const dates = expandDateRange(args.from, args.to, { includeWeekends: args.includeWeekends })
  if (dates === null) {
    return {
      ok: false,
      code: 'ABSENCE_RANGE_TOO_LARGE',
      details: { from: args.from, to: args.to, max_days: ABSENCE_RANGE_MAX_DAYS },
    }
  }
  const everyDate = expandDateRange(args.from, args.to, { includeWeekends: true }) ?? []
  const skipped_weekend_dates = everyDate.filter((date) => !dates.includes(date))

  // Checked before the dry-run branch on purpose: a preview must report the
  // lock, that is what the preview is for.
  const planned = await planRegisterUpsert(supabase, args.companyId, {
    kind: 'absence',
    employeeId: args.employeeId,
    dates,
    absenceType: args.absenceType,
    carriedToRunId: args.carriedToRunId,
  })
  if (!planned.ok) return planned
  const { plan } = planned

  const hours = args.hoursPerDay ?? defaultDayHours(emp.data.hours_per_week, emp.data.workdays_per_week)
  const rows = dates.map((absence_date) => ({
    company_id: args.companyId,
    employee_id: args.employeeId,
    absence_date,
    absence_type: args.absenceType,
    hours,
    notes: args.notes ?? null,
    salary_run_employee_id: null,
    carried_to_run_id: plan.carriedTo.get(absence_date) ?? null,
  }))

  if (args.dryRun) {
    return {
      ok: true,
      data: {
        count: rows.length,
        hours_per_day: hours,
        days: rows.map((r) => ({
          absence_date: r.absence_date,
          absence_type: r.absence_type,
          hours: r.hours,
          carried_to_run_id: r.carried_to_run_id,
        })),
        skipped_weekend_dates,
      },
    }
  }

  if (rows.length === 0) {
    return { ok: true, data: { count: 0, hours_per_day: hours, days: [], skipped_weekend_dates } }
  }

  const tooLate = { ok: false as const, code: 'ABSENCE_WRITE_TOO_LATE' }
  if (args.stillOnTime && !args.stillOnTime()) return tooLate

  const cleared = await invalidateRegisterReaders(supabase, args.companyId, {
    employeeId: args.employeeId,
    absenceDays: { from: args.from, to: args.to },
    salaryRunIds: plan.carriedReaderRunIds,
  })
  if (!cleared.ok) return cleared

  if (args.stillOnTime && !args.stillOnTime()) return tooLate
  // Bulk atomic upsert on the natural-key unique index (employee, date,
  // type). One statement: a retry converges on the same end state, and a
  // rejected write (e.g. the 24h cap on one day) rolls back the whole range
  // without dropping the previously stored rows.
  const write = clearsOpenRuns(
    supabase
      .from('salary_absence_days')
      .upsert(rows, { onConflict: 'employee_id,absence_date,absence_type' })
      .select('id, absence_date, absence_type, hours, notes, salary_run_employee_id, carried_to_run_id, created_at, updated_at'),
    { spared: cleared.spared, drafts: plan.draftReaderRunIds },
  )
  const { data, error } = await namingReportClaim(write, ABSENCE_CLAIM_HEADER, args.reportClaim)

  if (error) {
    if (runNoLongerOpen(error) && !args.askedAgain) return upsertAbsenceRange(supabase, { ...args, askedAgain: true })
    const mapped = mapInsertError(error)
    return { ok: false, ...mapped }
  }
  await invalidateRunCalculationAgain(
    supabase,
    args.companyId,
    { employeeId: args.employeeId, absenceDays: { from: args.from, to: args.to } },
    { employeeId: args.employeeId, salaryRunIds: plan.carriedReaderRunIds },
  )

  const inserted = (data ?? []) as unknown as AbsenceDayRow[]
  return { ok: true, data: { count: inserted.length, hours_per_day: hours, days: inserted, skipped_weekend_dates } }
}

export async function deleteAbsenceRange(
  supabase: SupabaseClient,
  args: {
    companyId: string
    employeeId: string
    from: string
    to: string
    absenceType?: string
    /** Validate only; do not delete. */
    dryRun?: boolean
    /** Set by the function itself (open-run.ts runNoLongerOpen): a draft that reads the days moved on, and the lock is asked once more. */
    askedAgain?: boolean
  },
): Promise<AbsenceResult<{ deleted_count: number }>> {
  const emp = await assertEmployee(supabase, args.companyId, args.employeeId)
  if (!emp.ok) return emp

  // Judged by the rows the range reaches, the dry run included: a row a
  // calculated, approved, paid or booked run reads (through its window or a
  // carry) is not deleted.
  const checked = await checkRegisterRangeDelete(supabase, args.companyId, {
    kind: 'absence',
    employeeId: args.employeeId,
    from: args.from,
    to: args.to,
    absenceType: args.absenceType,
  })
  if (!checked.ok) return checked

  if (args.dryRun) {
    // Count what WOULD be deleted so the preview is informative.
    let countQuery = supabase
      .from('salary_absence_days')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', args.companyId)
      .eq('employee_id', args.employeeId)
      .gte('absence_date', args.from)
      .lte('absence_date', args.to)
    if (args.absenceType) countQuery = countQuery.eq('absence_type', args.absenceType)
    const { count, error } = await countQuery
    if (error) {
      return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
    }
    return { ok: true, data: { deleted_count: count ?? 0 } }
  }

  const cleared = await invalidateRegisterReaders(supabase, args.companyId, {
    employeeId: args.employeeId,
    absenceDays: { from: args.from, to: args.to },
    salaryRunIds: checked.carriedReaderRunIds,
  })
  if (!cleared.ok) return cleared

  let query = supabase
    .from('salary_absence_days')
    .delete({ count: 'exact' })
    .eq('company_id', args.companyId)
    .eq('employee_id', args.employeeId)
    .gte('absence_date', args.from)
    .lte('absence_date', args.to)

  if (args.absenceType) {
    query = query.eq('absence_type', args.absenceType)
  }

  const { count, error } = await clearsOpenRuns(query, { spared: cleared.spared, drafts: checked.draftReaderRunIds })
  if (error) {
    if (runNoLongerOpen(error) && !args.askedAgain) return deleteAbsenceRange(supabase, { ...args, askedAgain: true })
    return { ok: false, code: 'INTERNAL_ERROR', details: { message: error.message } }
  }
  await invalidateRunCalculationAgain(
    supabase,
    args.companyId,
    { employeeId: args.employeeId, absenceDays: { from: args.from, to: args.to } },
    { employeeId: args.employeeId, salaryRunIds: checked.carriedReaderRunIds },
  )
  return { ok: true, data: { deleted_count: count ?? 0 } }
}
