import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The approval claim on what an employee reported through their own login (an
 * absence request, a worked-hours report, a tillägg), and the write that
 * registers it: named by the write, until when the write is sent, and what
 * becomes of the approval when the write fails. Also the steps every report
 * shares around it: the decide_employee_*_report call's arguments and
 * refusals, and the employee's withdraw.
 *
 * The write carries the claim in a request header of its table's own
 * (ABSENCE_CLAIM_HEADER in ./absence.ts, WORKED_HOURS_CLAIM_HEADER in
 * ./worked-days.ts, PAY_INPUT_CLAIM_HEADER in ./pay-inputs.ts), and the
 * database lets it through only while that claim is still the report's and
 * has not lapsed: the triggers salary_absence_days_request_claim_held,
 * salary_worked_days_report_claim_held and
 * salary_pay_inputs_report_claim_held, which read the header through
 * request_report_claim. A write that stalled on its way is refused however
 * late it arrives.
 */

export interface ReportClaim {
  /** The absence request's or worked-hours report's id. */
  reportId: string
  /** The claim's time, as the decision function answered it. */
  claimedAt: string
}

/**
 * The write with the claim named in the header, or the write as it is when
 * there is no claim. The value is the report id, one space, then the claim's
 * time: the form request_report_claim reads.
 */
export function namingReportClaim<W extends { setHeader(name: string, value: string): W }>(
  write: W,
  header: string,
  claim: ReportClaim | undefined,
): W {
  return claim ? write.setHeader(header, `${claim.reportId} ${claim.claimedAt}`) : write
}

/**
 * How long after asking for the claim an approval may still send its write:
 * half the two minutes after which the database lets a colleague take the
 * claim over, as Vercel's maxDuration on the decision routes; a self-hosted
 * server enforces no deadline of its own. An early stop only: the database
 * refuses a write whose claim is no longer the report's.
 */
export const APPROVAL_WRITE_WINDOW_MS = 60_000

/**
 * The deadline of one approval's write, as the stillOnTime its upsert asks
 * right before it is sent. Called before the claim is asked for, so the
 * claim's own time in the database is never earlier than this clock's start.
 */
export function approvalWriteWindow(): () => boolean {
  const claimAskedAt = performance.now()
  return () => performance.now() - claimAskedAt < APPROVAL_WRITE_WINDOW_MS
}

/** What an approval does once its write of the reported days has failed. */
export type FailedWriteOutcome =
  /** The days are in the calendar all the same: approve the report. */
  | 'approve'
  /** The report waits again, or stays approving: answer why the write failed. */
  | 'refuse'
  /** A takeover whose days are in the calendar with other values, which were kept. */
  | 'kept'

/**
 * What becomes of an approval whose write of the reported days failed.
 *
 * A refusal wrote nothing (the write is one statement), and the claim is
 * released: the report waits again. A failure can also be a lost answer, a
 * timeout or a dropped connection, to a write that went through or is still
 * under way. So the database first looks for the reported days in the
 * calendar, under the report's row lock, which waits for a write that holds
 * the report. With the days there it releases no claim, and the report is
 * approved, whatever made the write fail: a report never goes back to wait,
 * where it could be rejected, with the days its own approval wrote. Should
 * the release itself fail, the claim lapses on its own.
 *
 * A claim that took over a lapsed one is never released: the lapsed claim's
 * days may be in the calendar. The report is approved when they all are, as
 * reported, and otherwise stays approving. A takeover whose claim is gone
 * wrote nothing, and the report is someone else's to finish.
 */
export async function failedWriteOutcome(args: {
  tookOver: boolean
  /** The database refused the write because the claim is no longer the report's. */
  claimLost: boolean
  release: () => Promise<{ ok: true } | { ok: false; code: string }>
  /** The code of a release the database refuses because the days are in the calendar. */
  registeredCode: string
  /** Whether the reported days are in the calendar: as reported, with other values, or not. */
  inCalendar: () => Promise<'registered' | 'other' | 'missing'>
}): Promise<FailedWriteOutcome> {
  if (!args.tookOver) {
    const released = await args.release()
    return !released.ok && released.code === args.registeredCode ? 'approve' : 'refuse'
  }
  if (args.claimLost) return 'refuse'
  const present = await args.inCalendar()
  if (present === 'registered') return 'approve'
  return present === 'other' ? 'kept' : 'refuse'
}

/** What a report door answers: the data, or the registry code of its refusal. */
export type ReportResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

/** One step of a decide_employee_*_report function: who decides which report how, on which claim. */
export interface ReportDecisionStep {
  companyId: string
  reportId: string
  userId: string
  action: 'claim' | 'approve' | 'release' | 'reject'
  /** The claim's time, handed back by approve and release. */
  claimedAt?: string | null
  /** The decision's note to the employee; blank is none. */
  note?: string | null
}

/** The arguments every decide_employee_*_report function takes, for a step. */
export function reportDecisionParams(step: ReportDecisionStep) {
  return {
    p_company_id: step.companyId,
    p_report_id: step.reportId,
    p_actor: step.userId,
    p_action: step.action,
    p_claimed_at: step.claimedAt ?? null,
    p_note: step.note?.trim() ? step.note.trim() : null,
  }
}

/** The first of the registry codes a refusal names in its message, else INTERNAL_ERROR. */
export function refusalCodeIn(error: { message?: string } | null, codes: readonly string[]): string {
  const message = error?.message ?? ''
  return codes.find((code) => message.includes(code)) ?? 'INTERNAL_ERROR'
}

/**
 * An employee withdraws a report of their own while it waits: the report's
 * table (a literal at the caller, as every query names its table), the
 * report, and the link and person it must belong to. The row stays, marked
 * withdrawn. When nothing was withdrawn, the report is read again: theirs and
 * already decided, or not theirs at all.
 */
export async function withdrawOwnReport(
  table: () => ReturnType<SupabaseClient['from']>,
  own: { reportId: string; companyId: string; employeeId: string; userId: string },
  codes: { decided: string; notFound: string },
): Promise<ReportResult<{ id: string }>> {
  const { data, error } = await table()
    .update({ status: 'withdrawn' })
    .eq('id', own.reportId)
    .eq('company_id', own.companyId)
    .eq('employee_id', own.employeeId)
    .eq('requested_by', own.userId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (data) return { ok: true, data: { id: (data as { id: string }).id } }

  const { data: existing, error: readError } = await table()
    .select('id')
    .eq('id', own.reportId)
    .eq('company_id', own.companyId)
    .eq('employee_id', own.employeeId)
    .eq('requested_by', own.userId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: false, code: existing ? codes.decided : codes.notFound }
}
