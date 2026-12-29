/**
 * Absence an employee reports through their own login
 * (employee_absence_requests), and the employer's decision on it.
 *
 * A report is only a request: nothing reaches salary_absence_days, and so no
 * salary run, until a writer of the company approves it in the payroll
 * calendar. Approving writes the days through upsertAbsenceRange
 * (./absence.ts), the same path the calendar uses, so the register locks,
 * late days and run invalidation all apply; a refusal there leaves the
 * request waiting (being approved, when the claim took over a lapsed one:
 * see decideAbsenceRequest). Rejecting keeps the row, with the decision.
 * The employee may withdraw a request while it waits.
 *
 * The employee's side runs on the service client, pinned to the link
 * resolveEmploymentForUser found from the signed-in user id, and reads and
 * withdraws only what that same person reported for that employee. The
 * employer reads on their own session (RLS); a decision goes through
 * decide_employee_absence_request (server only, under a row lock), and the
 * approved days are written on the employer's own session.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { assertEmployee, expandDateRange, listAbsenceDays, upsertAbsenceRange } from './absence'
import type { AbsenceType } from './absence-types'
import type { ResolvedEmployment } from './employee-logins'
import { withEmployeeNames } from './employee-names'
import { isWorkday } from './late-days'
import { undeterminedVacationWeeks } from './register-vacation-days'
import { approvalWriteWindow, failedWriteOutcome } from './report-claim'
import { defaultDayHours } from './work-schedule'

export type AbsenceRequestResult<T> =
  | { ok: true; data: T }
  | {
      ok: false
      code: string
      details?: Record<string, unknown>
      /** The refusal worded for this request, in place of the registry's text. */
      messageSv?: string
      messageEn?: string
    }

/** approving: claimed by an approver while the days are written (decideAbsenceRequest). */
export type AbsenceRequestStatus = 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'

export interface AbsenceRequestRow {
  id: string
  employee_id: string
  date_from: string
  date_to: string
  absence_type: AbsenceType
  hours_per_day: number | null
  note: string | null
  status: AbsenceRequestStatus
  decided_at: string | null
  decision_note: string | null
  created_at: string
}

/**
 * A request as the employer's list shows it: with the employee's name, and
 * own when the person reading the list made it through an employee login of
 * their own, which they do not decide (decide_employee_absence_request).
 */
export interface CompanyAbsenceRequestRow extends AbsenceRequestRow {
  employee_name: string
  own: boolean
}

export interface NewAbsenceRequest {
  date_from: string
  date_to: string
  absence_type: AbsenceType
  hours_per_day?: number | null
  note?: string | null
}

/** How many of a person's requests their page shows, newest first. */
export const OWN_ABSENCE_REQUESTS_SHOWN = 100

// Literal select strings at each call site: tests/schema/no-phantom-columns
// reads them statically.

/** What the signed-in person reported for this employment, newest first. */
export async function listOwnAbsenceRequests(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
): Promise<AbsenceRequestResult<AbsenceRequestRow[]>> {
  const { data, error } = await service
    .from('employee_absence_requests')
    .select('id, employee_id, date_from, date_to, absence_type, hours_per_day, note, status, decided_at, decision_note, created_at')
    .eq('company_id', employment.companyId)
    .eq('employee_id', employment.employeeId)
    .eq('requested_by', userId)
    .order('date_from', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(OWN_ABSENCE_REQUESTS_SHOWN)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: (data ?? []) as AbsenceRequestRow[] }
}

/** Report absence for the employer to approve. */
export async function createAbsenceRequest(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
  input: NewAbsenceRequest,
): Promise<AbsenceRequestResult<AbsenceRequestRow>> {
  // The same range rule the approval applies: weekdays only, at most
  // ABSENCE_RANGE_MAX_DAYS calendar days.
  const days = expandDateRange(input.date_from, input.date_to)
  if (days === null) {
    return { ok: false, code: 'ABSENCE_RANGE_TOO_LARGE', details: { from: input.date_from, to: input.date_to } }
  }
  if (days.length === 0) return { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_NO_WEEKDAYS' }

  // Payroll switched off for the company: nothing new starts there.
  const refusal = await packageStartRefusal(service, employment.companyId, 'payroll')
  if (refusal) return { ok: false, code: 'EMPLOYEE_ABSENCE_CLOSED' }

  // Vacation the salary run could not count is refused here, where the person
  // who knows which days they work can answer (register-vacation-days.ts).
  if (input.absence_type === 'vacation') {
    if (!days.some(isWorkday)) return { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_NO_WEEKDAYS' }
    const employee = await assertEmployee(service, employment.companyId, employment.employeeId)
    if (!employee.ok) return { ok: false, code: 'INTERNAL_ERROR' }
    const weeks = undeterminedVacationWeeks(days, employee.data.workdays_per_week)
    if (weeks.length > 0) {
      return {
        ok: false,
        code: 'EMPLOYEE_ABSENCE_REQUEST_VACATION_HOLIDAY_WEEK',
        messageSv:
          `Du arbetar färre än fem dagar i veckan, och veckan från ${weeks.join(', ')} har en helgdag. ` +
          'Anmäl den veckan för sig, med bara de dagar du skulle ha arbetat.',
        messageEn:
          `You work fewer than five days a week, and the week from ${weeks.join(', ')} has a public holiday. ` +
          'Report that week on its own, with only the days you would have worked.',
      }
    }
  }

  const note = input.note?.trim() ? input.note.trim() : null
  const { data, error } = await service
    .from('employee_absence_requests')
    .insert({
      company_id: employment.companyId,
      employee_id: employment.employeeId,
      login_id: employment.id,
      requested_by: userId,
      date_from: input.date_from,
      date_to: input.date_to,
      absence_type: input.absence_type,
      hours_per_day: input.hours_per_day ?? null,
      note,
    })
    .select('id, employee_id, date_from, date_to, absence_type, hours_per_day, note, status, decided_at, decision_note, created_at')
    .single()
  if (error) return { ok: false, code: error.code === '23514' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR' }
  return { ok: true, data: data as AbsenceRequestRow }
}

/** Withdraw a request the same person reported, while it waits. */
export async function withdrawAbsenceRequest(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
  requestId: string,
): Promise<AbsenceRequestResult<{ id: string }>> {
  const { data, error } = await service
    .from('employee_absence_requests')
    .update({ status: 'withdrawn' })
    .eq('id', requestId)
    .eq('company_id', employment.companyId)
    .eq('employee_id', employment.employeeId)
    .eq('requested_by', userId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (data) return { ok: true, data: { id: (data as { id: string }).id } }

  const { data: existing, error: readError } = await service
    .from('employee_absence_requests')
    .select('id')
    .eq('id', requestId)
    .eq('company_id', employment.companyId)
    .eq('employee_id', employment.employeeId)
    .eq('requested_by', userId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: false, code: existing ? 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' : 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND' }
}

/**
 * The company's waiting requests (and any being approved), oldest first,
 * optionally for one employee, each marked own when userId made it. Member's
 * session.
 */
export async function listPendingAbsenceRequests(
  supabase: SupabaseClient,
  args: { companyId: string; employeeId?: string; userId: string },
): Promise<AbsenceRequestResult<CompanyAbsenceRequestRow[]>> {
  let query = supabase
    .from('employee_absence_requests')
    .select('id, employee_id, date_from, date_to, absence_type, hours_per_day, note, status, decided_at, decision_note, created_at, requested_by')
    .eq('company_id', args.companyId)
    // An approving request is listed too: a claim whose server stopped
    // mid-way lapses and is approved again from here.
    .in('status', ['pending', 'approving'])
    .order('date_from', { ascending: true })
    .order('created_at', { ascending: true })
  if (args.employeeId) query = query.eq('employee_id', args.employeeId)
  const { data, error } = await query
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return withEmployeeNames(
    supabase,
    args.companyId,
    ((data ?? []) as Array<AbsenceRequestRow & { requested_by: string }>).map(({ requested_by, ...row }) => ({
      ...row,
      own: requested_by === args.userId,
    })),
  )
}

/** What decide_employee_absence_request answers: the request after the step. */
interface DecidedRequest {
  id: string
  employee_id: string
  date_from: string
  date_to: string
  absence_type: AbsenceType
  hours_per_day: number | null
  note: string | null
  status: AbsenceRequestStatus
  decided_at: string | null
  /** The claim took over a lapsed one, whose days may be registered: it is never released. */
  took_over?: boolean
}

/** The registry code a refusal of decide_employee_absence_request names first in its message. */
export function decisionRefusalCode(error: { message?: string } | null): string {
  const message = error?.message ?? ''
  if (message.includes('EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND')) return 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND'
  if (message.includes('EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS')) return 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS'
  if (message.includes('EMPLOYEE_ABSENCE_REQUEST_DECIDED')) return 'EMPLOYEE_ABSENCE_REQUEST_DECIDED'
  if (message.includes('EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED')) return 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED'
  if (message.includes('EMPLOYEE_ABSENCE_REQUEST_OWN')) return 'EMPLOYEE_ABSENCE_REQUEST_OWN'
  if (message.includes('FORBIDDEN')) return 'FORBIDDEN'
  return 'INTERNAL_ERROR'
}

async function decisionStep(
  service: SupabaseClient,
  args: {
    companyId: string
    requestId: string
    userId: string
    action: 'claim' | 'approve' | 'release' | 'reject'
    claimedAt?: string | null
    note?: string | null
  },
): Promise<AbsenceRequestResult<DecidedRequest>> {
  const { data, error } = await service.rpc('decide_employee_absence_request', {
    p_company_id: args.companyId,
    p_request_id: args.requestId,
    p_actor: args.userId,
    p_action: args.action,
    p_claimed_at: args.claimedAt ?? null,
    p_note: args.note?.trim() ? args.note.trim() : null,
  })
  if (error || !data) return { ok: false, code: decisionRefusalCode(error) }
  return { ok: true, data: data as DecidedRequest }
}

/**
 * Approve or reject a waiting request.
 *
 * The decision itself goes through decide_employee_absence_request on the
 * service client, which locks the request and asks again that the person
 * writes in the company; the days are written on the member's own session,
 * so RLS and the register rules apply to them as in the calendar.
 *
 * Approving claims the request first (pending -> approving): from then on a
 * withdraw by the employee or a reject by a colleague cannot reach it. Then
 * the days are registered (upsertAbsenceRange, an idempotent upsert), and
 * only then is the request approved. A calendar refusal (a run already read
 * the dates) releases the claim, so the request waits again and keeps no
 * days. Rejecting takes a pending request and writes no days. The person
 * who reported the absence decides none of it, also when they write in the
 * company (EMPLOYEE_ABSENCE_REQUEST_OWN).
 *
 * The days' write names the claim (upsertAbsenceRange reportClaim), and the
 * database lets it through only while the claim is still the request's, in
 * the write's own transaction under a share lock on the request
 * (salary_absence_days_request_claim_held): a write that arrives after the
 * claim lapsed, or after a colleague took it over or rejected the request,
 * is refused (ABSENCE_CLAIM_LOST, answered as IN_PROGRESS) and writes
 * nothing, however long the request stalled. Before that, a request that has
 * spent a minute since asking for the claim stops on its own
 * (approvalWriteWindow) and answers
 * EMPLOYEE_ABSENCE_REQUEST_APPROVAL_TIMED_OUT.
 *
 * A write that failed may all the same have registered the days, its answer
 * lost: the database releases no claim whose days are in the calendar as
 * reported, and the request is approved instead (failedWriteOutcome).
 *
 * A claim that took over a lapsed one is never released: the lapsed claim
 * may have registered the days before its server stopped, or may still be
 * writing them. On a refusal it approves when every day of the request is in
 * the calendar as reported (registeredRequestDays), and otherwise leaves the
 * request approving and answers the refusal, or
 * EMPLOYEE_ABSENCE_REQUEST_DAYS_KEPT when the days are there with other
 * hours. Such a request can be rejected once its claim has lapsed too and
 * none of its days is in the calendar; the database checks both under the
 * row lock and answers EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED otherwise.
 */
export async function decideAbsenceRequest(
  supabase: SupabaseClient,
  service: SupabaseClient,
  args: {
    companyId: string
    requestId: string
    decision: 'approve' | 'reject'
    userId: string
    note?: string | null
  },
): Promise<AbsenceRequestResult<{ id: string; status: 'approved' | 'rejected'; days_registered: number }>> {
  const step = { companyId: args.companyId, requestId: args.requestId, userId: args.userId }

  if (args.decision === 'reject') {
    const rejected = await decisionStep(service, { ...step, action: 'reject', note: args.note })
    if (!rejected.ok) return rejected
    return { ok: true, data: { id: rejected.data.id, status: 'rejected', days_registered: 0 } }
  }

  const stillOnTime = approvalWriteWindow()
  const claimed = await decisionStep(service, { ...step, action: 'claim' })
  if (!claimed.ok) return claimed
  const request = claimed.data

  const written = await writeRequestedDays(supabase, args.companyId, request, {
    stillOnTime,
    reportClaim: { reportId: request.id, claimedAt: request.decided_at ?? '' },
  })
  if (!written.ok) {
    const outcome = await failedWriteOutcome({
      tookOver: request.took_over === true,
      claimLost: written.code === 'ABSENCE_CLAIM_LOST',
      release: () => decisionStep(service, { ...step, action: 'release', claimedAt: request.decided_at }),
      registeredCode: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED',
      inCalendar: () => registeredRequestDays(supabase, args.companyId, request),
    })
    if (outcome === 'kept') return { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_KEPT' }
    if (outcome === 'refuse') return { ...written, code: absenceWriteRefusalCode(written.code) }
  }

  const approved = await decisionStep(service, {
    ...step,
    action: 'approve',
    claimedAt: request.decided_at,
    note: args.note,
  })
  if (!approved.ok) return approved
  const daysRegistered = written.ok ? written.data.count : requestDates(request).length
  return { ok: true, data: { id: request.id, status: 'approved', days_registered: daysRegistered } }
}

/** What an approval writes of a request. */
type RequestedDays = Pick<DecidedRequest, 'employee_id' | 'date_from' | 'date_to' | 'absence_type' | 'hours_per_day' | 'note'>

/** An approval's write of the requested days, on the member's session; with dryRun, only what that write would be refused for. */
const writeRequestedDays = (
  supabase: SupabaseClient,
  companyId: string,
  request: RequestedDays,
  how: Pick<Parameters<typeof upsertAbsenceRange>[1], 'dryRun' | 'stillOnTime' | 'reportClaim'>,
) =>
  upsertAbsenceRange(supabase, {
    companyId,
    employeeId: request.employee_id,
    from: request.date_from,
    to: request.date_to,
    absenceType: request.absence_type,
    hoursPerDay: request.hours_per_day ?? undefined,
    notes: request.note,
    ...how,
  })

/**
 * What approving a waiting request meets in the payroll calendar, for the
 * preview the person approves from: what its write would be refused for, or
 * ok. kept: the calendar takes no write but holds every day as reported
 * already, so the request is approved and the days stay as they are
 * (failedWriteOutcome). For a request without hours only when an approval of
 * it has stalled: the database takes such days for its own only when its
 * approval wrote them (absence_request_days_registered). A stalled one is
 * never refused for that: approving it again is what takes its claim over,
 * and until then it cannot be rejected. A read that failed says nothing of
 * the days, and is answered as it is. Writes nothing. Member's session.
 */
export async function checkRequestedDays(
  supabase: SupabaseClient,
  companyId: string,
  request: RequestedDays & Pick<DecidedRequest, 'status'>,
): Promise<AbsenceRequestResult<{ kept: boolean }>> {
  const asked = await writeRequestedDays(supabase, companyId, request, { dryRun: true })
  if (asked.ok) return { ok: true, data: { kept: false } }
  if (asked.code === 'INTERNAL_ERROR') return asked
  const stalled = request.status === 'approving'
  const mayBeKept = stalled || request.hours_per_day != null
  const kept = mayBeKept && (await registeredRequestDays(supabase, companyId, request)) === 'registered'
  return kept || stalled ? { ok: true, data: { kept } } : asked
}

/**
 * The registry code for a refusal of the days' write: a write stopped past
 * the claim's deadline and a write whose claim is no longer the request's,
 * which the registry names for this flow; the rest (register locks, late
 * days, the 24-hour cap, permissions) are registry codes already.
 */
function absenceWriteRefusalCode(code: string): string {
  if (code === 'ABSENCE_WRITE_TOO_LATE') return 'EMPLOYEE_ABSENCE_REQUEST_APPROVAL_TIMED_OUT'
  // Someone else holds or decided the request now: this request wrote nothing.
  if (code === 'ABSENCE_CLAIM_LOST') return 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS'
  return code
}

/** The dates an approval of the request registers: each weekday of its range, as upsertAbsenceRange writes them. */
function requestDates(request: Pick<RequestedDays, 'date_from' | 'date_to'>): string[] {
  return expandDateRange(request.date_from, request.date_to) ?? []
}

/**
 * Whether the request's days are in the calendar as an approval writes them:
 * its type on each of its dates (requestDates), with the reported hours, or
 * one scheduled day of the employee when they gave none. registered when
 * every day is there; other when every date is there but a day's hours
 * differ; missing when a date is missing or a read fails. Member's session.
 */
async function registeredRequestDays(
  supabase: SupabaseClient,
  companyId: string,
  request: RequestedDays,
): Promise<'registered' | 'other' | 'missing'> {
  const dates = requestDates(request)
  if (dates.length === 0) return 'missing'
  let hours = request.hours_per_day
  if (hours == null) {
    const employee = await assertEmployee(supabase, companyId, request.employee_id)
    if (!employee.ok) return 'missing'
    hours = defaultDayHours(employee.data.hours_per_week, employee.data.workdays_per_week)
  }
  const listed = await listAbsenceDays(supabase, {
    companyId,
    employeeId: request.employee_id,
    from: request.date_from,
    to: request.date_to,
    absenceType: request.absence_type,
  })
  if (!listed.ok) return 'missing'
  const hoursOn = new Map(listed.data.map((day) => [day.absence_date, Number(day.hours)]))
  if (!dates.every((date) => hoursOn.has(date))) return 'missing'
  return dates.every((date) => hoursOn.get(date) === Number(hours)) ? 'registered' : 'other'
}
