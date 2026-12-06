/**
 * Absence an employee reports through their own login
 * (employee_absence_requests), and the employer's decision on it.
 *
 * A report is only a request: nothing reaches salary_absence_days, and so no
 * salary run, until a writer of the company approves it in the payroll
 * calendar. Approving writes the days through upsertAbsenceRange
 * (./absence.ts), the same path the calendar uses, so the register locks,
 * late days and run invalidation all apply; a refusal there leaves the
 * request waiting. Rejecting keeps the row, with the decision. The employee
 * may withdraw a request while it waits.
 *
 * The employee's side runs on the service client, pinned to the link
 * resolveEmploymentForUser found from the signed-in user id, and reads and
 * withdraws only what that same person reported for that employee. The
 * employer's side runs on the member's own session, so RLS and the
 * writer-role trigger apply.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { expandDateRange, upsertAbsenceRange } from './absence'
import type { AbsenceType } from './absence-types'
import type { ResolvedEmployment } from './employee-logins'

export type AbsenceRequestResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

export type AbsenceRequestStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn'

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

/** A request as the employer's list shows it: with the employee's name. */
export interface CompanyAbsenceRequestRow extends AbsenceRequestRow {
  employee_name: string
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

/** The company's waiting requests, oldest first, optionally for one employee. Member's session. */
export async function listPendingAbsenceRequests(
  supabase: SupabaseClient,
  args: { companyId: string; employeeId?: string },
): Promise<AbsenceRequestResult<CompanyAbsenceRequestRow[]>> {
  let query = supabase
    .from('employee_absence_requests')
    .select('id, employee_id, date_from, date_to, absence_type, hours_per_day, note, status, decided_at, decision_note, created_at')
    .eq('company_id', args.companyId)
    .eq('status', 'pending')
    .order('date_from', { ascending: true })
    .order('created_at', { ascending: true })
  if (args.employeeId) query = query.eq('employee_id', args.employeeId)
  const { data, error } = await query
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  const rows = (data ?? []) as AbsenceRequestRow[]
  if (rows.length === 0) return { ok: true, data: [] }

  const { data: employees, error: employeesError } = await supabase
    .from('employees')
    .select('id, first_name, last_name')
    .eq('company_id', args.companyId)
    .in('id', [...new Set(rows.map((r) => r.employee_id))])
  if (employeesError) return { ok: false, code: 'INTERNAL_ERROR' }
  const names = new Map(
    ((employees ?? []) as Array<{ id: string; first_name: string; last_name: string }>).map((e) => [
      e.id,
      `${e.first_name} ${e.last_name}`.trim(),
    ]),
  )
  return { ok: true, data: rows.map((r) => ({ ...r, employee_name: names.get(r.employee_id) ?? '' })) }
}

/**
 * Approve or reject a waiting request, on the member's own session. Approving
 * first registers the days in the payroll calendar (upsertAbsenceRange, an
 * idempotent upsert), then records the decision; a calendar refusal (a run
 * already read the dates) comes back as it is and the request keeps waiting.
 */
export async function decideAbsenceRequest(
  supabase: SupabaseClient,
  args: {
    companyId: string
    requestId: string
    decision: 'approve' | 'reject'
    userId: string
    note?: string | null
  },
): Promise<AbsenceRequestResult<{ id: string; status: 'approved' | 'rejected'; days_registered: number }>> {
  const { data: found, error: readError } = await supabase
    .from('employee_absence_requests')
    .select('id, employee_id, date_from, date_to, absence_type, hours_per_day, note, status')
    .eq('id', args.requestId)
    .eq('company_id', args.companyId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!found) return { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND' }
  const request = found as Pick<
    AbsenceRequestRow,
    'id' | 'employee_id' | 'date_from' | 'date_to' | 'absence_type' | 'hours_per_day' | 'note' | 'status'
  >
  if (request.status !== 'pending') return { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' }

  let daysRegistered = 0
  if (args.decision === 'approve') {
    const written = await upsertAbsenceRange(supabase, {
      companyId: args.companyId,
      employeeId: request.employee_id,
      from: request.date_from,
      to: request.date_to,
      absenceType: request.absence_type,
      hoursPerDay: request.hours_per_day ?? undefined,
      notes: request.note,
    })
    if (!written.ok) return written
    daysRegistered = written.data.count
  }

  const status = args.decision === 'approve' ? 'approved' : 'rejected'
  const decisionNote = args.note?.trim() ? args.note.trim() : null
  const { data: decided, error: updateError } = await supabase
    .from('employee_absence_requests')
    .update({ status, decided_by: args.userId, decided_at: new Date().toISOString(), decision_note: decisionNote })
    .eq('id', request.id)
    .eq('company_id', args.companyId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle()
  if (updateError) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!decided) return { ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' }
  return { ok: true, data: { id: request.id, status, days_registered: daysRegistered } }
}
