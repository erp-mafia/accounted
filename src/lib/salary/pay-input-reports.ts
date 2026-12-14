/**
 * Tillägg an employee reports through their own login: a quantity of a pay
 * type the employer opened to employees (salary_pay_types.employee_reportable),
 * on one date, with what it was for (employee_pay_input_reports), and the
 * employer's decision on it.
 *
 * The pay-input twin of ./worked-hours-reports.ts, with the same protocol: a
 * report is only a request, nothing reaches the pay-input register, and so no
 * salary run, until a writer of the company approves it in the payroll
 * calendar. Approving writes one row through upsertPayInputs (./pay-inputs.ts),
 * the command the API and the file import use, so pricing, the register locks
 * and run invalidation apply: source 'anstalld' and the report id as
 * external_ref, so a retry converges on the same row. The run whose
 * avvikelseperiod holds the date pays it at the pay type's price, and the pay
 * type's line type decides tax, avgifter, the AGI field and the vacation
 * basis: a report changes no rule. A refusal there leaves the report waiting
 * (approving, when the claim took over a lapsed one). Rejecting keeps the
 * row, with the decision. The employee may withdraw a report while it waits.
 *
 * The employee's side runs on the service client, pinned to the link
 * resolveEmploymentForUser found from the signed-in user id, and reads and
 * withdraws only what that same person reported for that employee. The
 * employer reads on their own session (RLS); a decision goes through
 * decide_employee_pay_input_report (server only, under a row lock), and the
 * approved pay input is written on the employer's own session.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { ResolvedEmployment } from './employee-logins'
import { withEmployeeNames } from './employee-names'
import { numberOrNull, upsertPayInputs } from './pay-inputs'
import {
  approvalWriteWindow,
  failedWriteOutcome,
  refusalCodeIn,
  reportDecisionParams,
  withdrawOwnReport,
  type ReportDecisionStep,
  type ReportResult,
} from './report-claim'

/** approving: claimed by an approver while the pay input is written (decidePayInputReport). */
export type PayInputReportStatus = 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'

/** The source an approved report's pay input carries in the register (salary_pay_inputs.source). */
export const EMPLOYEE_PAY_INPUT_SOURCE = 'anstalld'

export interface PayInputReportRow {
  id: string
  employee_id: string
  pay_type_id: string
  input_date: string
  quantity: number
  note: string
  status: PayInputReportStatus
  decided_at: string | null
  decision_note: string | null
  created_at: string
}

/** A report with the pay type's name and price, as both sides show it. */
export interface NamedPayInputReportRow extends PayInputReportRow {
  pay_type_name: string
  unit_price: number | null
}

/**
 * A report as the employer's list shows it: with the employee's name, and
 * own when the person reading the list made it through an employee login of
 * their own, which they do not decide (decide_employee_pay_input_report).
 */
export interface CompanyPayInputReportRow extends NamedPayInputReportRow {
  employee_name: string
  own: boolean
}

/** A pay type the employee may report: what their form offers. */
export interface ReportablePayType {
  id: string
  name: string
  unit_price: number
}

export interface NewPayInputReport {
  pay_type_id: string
  input_date: string
  quantity: number
  note: string
}

/** How many of a person's reports their page shows, newest date first. */
export const OWN_PAY_INPUT_REPORTS_SHOWN = 100

interface PayTypeFacts {
  id: string
  name: string
  default_unit_price: number | string | null
  is_active: boolean
  employee_reportable: boolean
}

// Literal select strings at each call site: tests/schema/no-phantom-columns
// reads them statically.

function normalize<T extends PayInputReportRow>(row: T): T {
  return { ...row, quantity: Number(row.quantity) }
}

/** The company's pay types: a short list of codes, read whole. */
async function loadPayTypeFacts(
  client: SupabaseClient,
  companyId: string,
): Promise<{ ok: true; data: PayTypeFacts[] } | { ok: false }> {
  try {
    const data = await fetchAllRows<PayTypeFacts>(({ from, to }) =>
      client
        .from('salary_pay_types')
        .select('id, name, default_unit_price, is_active, employee_reportable')
        .eq('company_id', companyId)
        .order('id', { ascending: true })
        .range(from, to),
    )
    return { ok: true, data }
  } catch {
    return { ok: false }
  }
}

function withPayTypes<T extends PayInputReportRow>(rows: T[], payTypes: PayTypeFacts[]): Array<T & { pay_type_name: string; unit_price: number | null }> {
  const byId = new Map(payTypes.map((p) => [p.id, p]))
  return rows.map((row) => {
    const payType = byId.get(row.pay_type_id)
    return { ...normalize(row), pay_type_name: payType?.name ?? '', unit_price: numberOrNull(payType?.default_unit_price) }
  })
}

/**
 * What the signed-in person reported for this employment, newest date first,
 * and the pay types they may report now (switched on and open to employees).
 */
export async function listOwnPayInputReports(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
): Promise<ReportResult<{ reports: NamedPayInputReportRow[]; pay_types: ReportablePayType[] }>> {
  const [reports, payTypes] = await Promise.all([
    service
      .from('employee_pay_input_reports')
      .select('id, employee_id, pay_type_id, input_date, quantity, note, status, decided_at, decision_note, created_at')
      .eq('company_id', employment.companyId)
      .eq('employee_id', employment.employeeId)
      .eq('requested_by', userId)
      .order('input_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(OWN_PAY_INPUT_REPORTS_SHOWN),
    loadPayTypeFacts(service, employment.companyId),
  ])
  if (reports.error || !payTypes.ok) return { ok: false, code: 'INTERNAL_ERROR' }
  const reportable = payTypes.data
    // salary_pay_types_employee_reportable_check: one open to employees has a price above zero.
    .filter((p) => p.is_active && p.employee_reportable)
    .map((p) => ({ id: p.id, name: p.name, unit_price: Number(p.default_unit_price) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  return {
    ok: true,
    data: { reports: withPayTypes((reports.data ?? []) as PayInputReportRow[], payTypes.data), pay_types: reportable },
  }
}

/** Report a quantity of an open pay type for the employer to approve. */
export async function createPayInputReport(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
  input: NewPayInputReport,
): Promise<ReportResult<PayInputReportRow>> {
  // Payroll switched off for the company: nothing new starts there.
  const refusal = await packageStartRefusal(service, employment.companyId, 'payroll')
  if (refusal) return { ok: false, code: 'EMPLOYEE_PAY_INPUT_CLOSED' }

  const { data, error } = await service
    .from('employee_pay_input_reports')
    .insert({
      company_id: employment.companyId,
      employee_id: employment.employeeId,
      login_id: employment.id,
      requested_by: userId,
      pay_type_id: input.pay_type_id,
      input_date: input.input_date,
      quantity: input.quantity,
      note: input.note.trim(),
    })
    .select('id, employee_id, pay_type_id, input_date, quantity, note, status, decided_at, decision_note, created_at')
    .single()
  if (error) {
    // employee_pay_input_reports_on_insert: before the start or after the end date.
    if (error.message?.includes('EMPLOYEE_PAY_INPUT_REPORT_OUTSIDE_EMPLOYMENT')) {
      return { ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_OUTSIDE_EMPLOYMENT' }
    }
    // The pay type is switched off, closed to employees, or another company's
    // (the trigger, or the foreign key on (pay_type_id, company_id)).
    if (error.message?.includes('EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED') || error.code === '23503') {
      return { ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED' }
    }
    return { ok: false, code: error.code === '23514' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR' }
  }
  return { ok: true, data: normalize(data as PayInputReportRow) }
}

/** Withdraw a report the same person made, while it waits. */
export async function withdrawPayInputReport(
  service: SupabaseClient,
  employment: ResolvedEmployment,
  userId: string,
  reportId: string,
): Promise<ReportResult<{ id: string }>> {
  return withdrawOwnReport(
    () => service.from('employee_pay_input_reports'),
    { reportId, companyId: employment.companyId, employeeId: employment.employeeId, userId },
    { decided: 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED', notFound: 'EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND' },
  )
}

/**
 * The company's waiting reports (and any being approved), oldest date first,
 * optionally for one employee, each marked own when userId made it. Member's
 * session.
 */
export async function listPendingPayInputReports(
  supabase: SupabaseClient,
  args: { companyId: string; employeeId?: string; userId: string },
): Promise<ReportResult<CompanyPayInputReportRow[]>> {
  let rows: Array<PayInputReportRow & { requested_by: string }>
  try {
    rows = await fetchAllRows<PayInputReportRow & { requested_by: string }>(({ from, to }) => {
      let query = supabase
        .from('employee_pay_input_reports')
        .select('id, employee_id, pay_type_id, input_date, quantity, note, status, decided_at, decision_note, created_at, requested_by')
        .eq('company_id', args.companyId)
        // An approving report is listed too: a claim whose server stopped
        // mid-way lapses and is approved again from here.
        .in('status', ['pending', 'approving'])
      if (args.employeeId) query = query.eq('employee_id', args.employeeId)
      return query
        .order('input_date', { ascending: true })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
    })
  } catch {
    return { ok: false, code: 'INTERNAL_ERROR' }
  }
  if (rows.length === 0) return { ok: true, data: [] }
  const [payTypes, named] = await Promise.all([
    loadPayTypeFacts(supabase, args.companyId),
    withEmployeeNames(
      supabase,
      args.companyId,
      rows.map(({ requested_by, ...row }) => ({ ...row, own: requested_by === args.userId })),
    ),
  ])
  if (!payTypes.ok || !named.ok) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: withPayTypes(named.data, payTypes.data) }
}

/** What decide_employee_pay_input_report answers: the report after the step. */
interface DecidedReport {
  id: string
  employee_id: string
  pay_type_id: string
  pay_type_code: string
  input_date: string
  quantity: number
  note: string
  status: PayInputReportStatus
  decided_at: string | null
  /** The claim took over a lapsed one, whose pay input may be written: it is never released. */
  took_over?: boolean
}

/** The registry code a refusal of decide_employee_pay_input_report names first in its message. */
export function payInputDecisionRefusalCode(error: { message?: string } | null): string {
  return refusalCodeIn(error, [
    'EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND',
    'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS',
    'EMPLOYEE_PAY_INPUT_REPORT_DECIDED',
    'EMPLOYEE_PAY_INPUT_REPORT_REGISTERED',
    'EMPLOYEE_PAY_INPUT_REPORT_OWN',
    'EMPLOYEE_PAY_INPUT_REPORT_DAY_NOT_EMPLOYED',
    'FORBIDDEN',
  ])
}

async function decisionStep(
  service: SupabaseClient,
  step: ReportDecisionStep,
): Promise<ReportResult<DecidedReport>> {
  const { data, error } = await service.rpc('decide_employee_pay_input_report', reportDecisionParams(step))
  if (error || !data) return { ok: false, code: payInputDecisionRefusalCode(error) }
  return { ok: true, data: data as DecidedReport }
}

/**
 * Approve or reject a waiting report.
 *
 * The decision itself goes through decide_employee_pay_input_report on the
 * service client, which locks the report and asks again that the person
 * writes in the company; the pay input is written on the member's own
 * session, so RLS and the register rules apply to it as to any pay input.
 *
 * Approving claims the report first (pending -> approving): from then on a
 * withdraw by the employee or a reject by a colleague cannot reach it. Then
 * the pay input is written (upsertPayInputs, an idempotent upsert on the
 * register's natural key with the report id as external_ref), and only then
 * is the report approved. A refusal there (a run already read the date, the
 * pay type is switched off or has no price) releases the claim, so the
 * report waits again and the register keeps no row of it. A write that
 * failed may all the same have written the row, its answer lost: the
 * database releases no claim whose pay input is in the register as
 * reported, and the report is approved instead (failedWriteOutcome).
 *
 * The write names the claim (upsertPayInputs reportClaim), and the database
 * lets it through only while the claim is still the report's, in the write's
 * own transaction under a share lock on the report
 * (salary_pay_inputs_report_claim_held): a write that arrives after a
 * colleague took the claim over or rejected the report is refused
 * (PAY_INPUTS_CLAIM_LOST, answered as IN_PROGRESS) and writes nothing. Before
 * that, a request that has spent a minute since asking for the claim stops
 * on its own (approvalWriteWindow) and answers
 * EMPLOYEE_PAY_INPUT_REPORT_APPROVAL_TIMED_OUT.
 *
 * A claim that took over a lapsed one is never released: the lapsed claim
 * may have written the pay input before its server stopped. On a refusal it
 * approves when the row is in the register as reported, and otherwise leaves
 * the report approving and answers the refusal, or
 * EMPLOYEE_PAY_INPUT_REPORT_KEPT when the row is there with another quantity.
 * Such a report can be rejected once its claim has lapsed too and its row is
 * not in the register as reported; the database checks both under the row
 * lock.
 */
export async function decidePayInputReport(
  supabase: SupabaseClient,
  service: SupabaseClient,
  args: {
    companyId: string
    reportId: string
    decision: 'approve' | 'reject'
    userId: string
    note?: string | null
  },
): Promise<ReportResult<{ id: string; status: 'approved' | 'rejected' }>> {
  const step = { companyId: args.companyId, reportId: args.reportId, userId: args.userId }

  if (args.decision === 'reject') {
    const rejected = await decisionStep(service, { ...step, action: 'reject', note: args.note })
    if (!rejected.ok) return rejected
    return { ok: true, data: { id: rejected.data.id, status: 'rejected' } }
  }

  const stillOnTime = approvalWriteWindow()
  const claimed = await decisionStep(service, { ...step, action: 'claim' })
  if (!claimed.ok) return claimed
  const report = claimed.data

  const written = await upsertPayInputs(supabase, {
    companyId: args.companyId,
    request: {
      source: EMPLOYEE_PAY_INPUT_SOURCE,
      rows: [
        {
          employee_id: report.employee_id,
          pay_type_code: report.pay_type_code,
          date: report.input_date,
          quantity: Number(report.quantity),
          external_ref: report.id,
        },
      ],
    },
    stillOnTime,
    reportClaim: { reportId: report.id, claimedAt: report.decided_at ?? '' },
  })
  if (!written.ok) {
    const outcome = await failedWriteOutcome({
      tookOver: report.took_over === true,
      claimLost: written.code === 'PAY_INPUTS_CLAIM_LOST',
      release: () => decisionStep(service, { ...step, action: 'release', claimedAt: report.decided_at }),
      registeredCode: 'EMPLOYEE_PAY_INPUT_REPORT_REGISTERED',
      inCalendar: () => registeredPayInput(supabase, args.companyId, report),
    })
    if (outcome === 'kept') return { ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_KEPT' }
    if (outcome === 'refuse') return { ok: false, code: payInputsRefusalCode(written.code), details: written.details }
  }

  const approved = await decisionStep(service, {
    ...step,
    action: 'approve',
    claimedAt: report.decided_at,
    note: args.note,
  })
  if (!approved.ok) return approved
  return { ok: true, data: { id: report.id, status: 'approved' } }
}

/**
 * The registry code for a refusal of the pay-input write: a write stopped
 * past the claim's deadline, a write whose claim is no longer the report's,
 * and a row the register refused (the pay type switched off or without a
 * price) get this flow's names; the register locks and permissions are
 * registry codes already.
 */
function payInputsRefusalCode(code: string): string {
  if (code === 'PAY_INPUTS_WRITE_TOO_LATE') return 'EMPLOYEE_PAY_INPUT_REPORT_APPROVAL_TIMED_OUT'
  // Someone else holds or decided the report now: this request wrote nothing.
  if (code === 'PAY_INPUTS_CLAIM_LOST') return 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS'
  if (code === 'PAY_INPUT_ROWS_REFUSED') return 'EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_REFUSED'
  return code
}

/**
 * Whether the report's pay input is in the register: registered when the row
 * holds the reported quantity, other when it is there with another, missing
 * when there is none or the read fails. Member's session.
 */
async function registeredPayInput(
  supabase: SupabaseClient,
  companyId: string,
  report: DecidedReport,
): Promise<'registered' | 'other' | 'missing'> {
  const { data, error } = await supabase
    .from('salary_pay_inputs')
    .select('quantity')
    .eq('company_id', companyId)
    .eq('employee_id', report.employee_id)
    .eq('pay_type_id', report.pay_type_id)
    .eq('input_date', report.input_date)
    .eq('source', EMPLOYEE_PAY_INPUT_SOURCE)
    .eq('external_ref', report.id)
    .maybeSingle()
  if (error || !data) return 'missing'
  return Number((data as { quantity: number | string | null }).quantity) === Number(report.quantity) ? 'registered' : 'other'
}
