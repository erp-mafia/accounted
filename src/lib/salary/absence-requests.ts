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
import { expandDateRange, listAbsenceDays, upsertAbsenceRange } from './absence'
import type { AbsenceType } from './absence-types'
import type { ResolvedEmployment } from './employee-logins'
import { withEmployeeNames } from './employee-names'

export type AbsenceRequestResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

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
 * nothing, however long the request stalled.
 *
 * A claim that took over a lapsed one is never released: the lapsed claim
 * may have registered the days before its server stopped, or may still be
 * writing them. On a refusal it approves when every day of the request is in
 * the calendar (with the reported hours, when the employee gave hours), and
 * otherwise leaves the request approving and answers the refusal, or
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

  const claimed = await decisionStep(service, { ...step, action: 'claim' })
  if (!claimed.ok) return claimed
  const request = claimed.data

  const written = await upsertAbsenceRange(supabase, {
    companyId: args.companyId,
    employeeId: request.employee_id,
    from: request.date_from,
    to: request.date_to,
    absenceType: request.absence_type,
    hoursPerDay: request.hours_per_day ?? undefined,
    notes: request.note,
    reportClaim: { reportId: request.id, claimedAt: request.decided_at ?? '' },
  })
  let daysRegistered: number
  if (written.ok) {
    daysRegistered = written.data.count
  } else {
    // Someone else holds or decided the request now, or the claim lapsed:
    // the database refused this claim's write, which wrote nothing.
    const claimLost = written.code === 'ABSENCE_CLAIM_LOST'
    const refusal = claimLost ? { ok: false as const, code: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS' } : written
    if (!request.took_over) {
      // This claim wrote no day (the upsert is one statement): the request
      // waits again. Should the release itself fail, the claim lapses on its own.
      await decisionStep(service, { ...step, action: 'release', claimedAt: request.decided_at })
      return refusal
    }
    // A takeover whose claim the database no longer lets write: nothing was
    // written by it, and the request is someone else's to finish (a lapsed
    // own claim is not released either).
    if (claimLost) return refusal
    // A takeover: the lapsed claim's days may be in the calendar, so the
    // request is never released. Approved when every day is there; otherwise
    // it stays approving and the person sees the refusal, or that the days
    // already there have other hours and were kept.
    const present = await registeredRequestDays(supabase, args.companyId, request)
    if (present.state === 'other_hours') return { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_KEPT' }
    if (present.state === 'missing') return refusal
    daysRegistered = present.count
  }

  const approved = await decisionStep(service, {
    ...step,
    action: 'approve',
    claimedAt: request.decided_at,
    note: args.note,
  })
  if (!approved.ok) return approved
  return { ok: true, data: { id: request.id, status: 'approved', days_registered: daysRegistered } }
}

/**
 * Whether the request's days are in the calendar: its type on each weekday
 * of its range, as upsertAbsenceRange writes them, and with the reported
 * hours when the employee gave hours (without, one scheduled day of the
 * employee at the time of writing, so any hours). registered when every day
 * is there as reported; other_hours when every date is there but a day's
 * hours differ; missing when a date is missing or the read fails. Member's
 * session.
 */
async function registeredRequestDays(
  supabase: SupabaseClient,
  companyId: string,
  request: DecidedRequest,
): Promise<{ state: 'registered'; count: number } | { state: 'other_hours' } | { state: 'missing' }> {
  const dates = expandDateRange(request.date_from, request.date_to)
  if (!dates || dates.length === 0) return { state: 'missing' }
  const listed = await listAbsenceDays(supabase, {
    companyId,
    employeeId: request.employee_id,
    from: request.date_from,
    to: request.date_to,
    absenceType: request.absence_type,
  })
  if (!listed.ok) return { state: 'missing' }
  const hoursOn = new Map(listed.data.map((day) => [day.absence_date, Number(day.hours)]))
  if (!dates.every((date) => hoursOn.has(date))) return { state: 'missing' }
  if (request.hours_per_day != null) {
    const reported = Number(request.hours_per_day)
    if (!dates.every((date) => hoursOn.get(date) === reported)) return { state: 'other_hours' }
  }
  return { state: 'registered', count: dates.length }
}
