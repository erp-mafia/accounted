/**
 * An expense (utlägg) an employee reports through their own login
 * (employee_expense_reports), and the employer's decision on it. An
 * association's member who is not employed reports the same way
 * (./expense-submitters.ts): below, "employee" is whoever reports, and what
 * differs is only whose the link is (ofPerson) and who the claim is owed
 * to (claimantOf). The
 * employee states two things: what the expense was for, and the receipt.
 * The date and the amount are read off the receipt by the system
 * (readEmployeeExpenseReceipt) where the company has the document reading,
 * and are the approver's to state where it has not, or the reading gave
 * neither: the approver checks every figure against the receipt before
 * anything is booked.
 *
 * The third of its kind, with the protocol of lib/salary/absence-requests.ts
 * and lib/salary/worked-hours-reports.ts: a report is only a request, and
 * nothing is booked until a writer of the company approves it. Approving
 * registers an expense claim through createExpenseClaim
 * (./expense-claim-actions.ts), the path a claim typed by a member takes, so
 * the period lock, the underlag check, the booking review and the verifikat
 * are the same; the claim names the report it came from. A refusal there
 * leaves the report waiting. Rejecting keeps the row, with the decision. The
 * employee may withdraw a report while it waits.
 *
 * One report becomes at most one expense claim. The database holds that: a
 * claim names its report and the approval claim it was registered under
 * (expense_claims.metadata, the report unique), is registered only while that
 * approval claim is held by the person registering it, and
 * decide_employee_expense_report approves a report exactly when a registered
 * claim names it. So an approval that registered the claim and lost its
 * answer is finished by the next decision, which registers nothing.
 *
 * The receipt is stored in the company's archive when the report is made, as
 * an archive-only upload (lib/documents/archive-only.ts), typed as a receipt:
 * no inbox item is filed for it, and while the report is open the archive
 * offers it for nothing else (lib/documents/expense-report-hold.ts).
 * Approving makes it the claim's underlag through the registration.
 *
 * What an employee can make the company store, and pay for in readings, is
 * bounded: a login has at most MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS reports
 * open, and makes at most 60 in any 24 hours whatever became of them (the
 * database's own count where the report is made,
 * employee_expense_reports_made_with_receipt, so it holds whatever else is
 * configured); every file it sends counts against the login's own rate
 * limit (./employee-receipt-rate-limit.ts, never the company's), and a receipt that is the receipt of an open report
 * already is not stored again: the same expense sent twice is answered with
 * the first report, and another expense on the same file is refused. A
 * reading is made only for a file the limit let through.
 *
 * The employee's side runs on the service client, pinned to the link
 * resolveExpenseReporterForUser found from the signed-in user id, and reads
 * and withdraws only what that same person reported through it. The
 * employer reads on their own session (RLS); a decision goes through
 * decide_employee_expense_report (server only, under a row lock), and the
 * claim is registered on the employer's own session.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import {
  CreateExpenseClaimSchema,
  type AnswerEmployeeExpenseReportSchema,
  type DecideEmployeeExpenseReportSchema,
} from '@/lib/api/schemas'
import { computeSHA256, deleteDocument, MAX_DOCUMENT_SIZE, uploadDocument } from '@/lib/core/documents/document-service'
import { receivedFileType } from '@/lib/core/documents/file-type'
import { ARCHIVE_ONLY_STAMP } from '@/lib/documents/archive-only'
import {
  isMissingExpenseReportsTable,
  noteMissingExpenseReportsTable,
  OPEN_EXPENSE_REPORT_STATUSES,
} from '@/lib/documents/expense-report-hold'
import { declaredDocumentType, isAllowedInboxFile } from '@/lib/documents/upload-types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isSaneDateString } from '@/lib/invariants'
import { createLogger } from '@/lib/logger'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { roundOre } from '@/lib/money'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { ofPerson, type LoginPerson, type ResolvedExpenseReporter } from '@/lib/salary/employee-logins'
import { withEmployeeNames } from '@/lib/salary/employee-names'
import { withExpenseClaimPayoutState } from '@/lib/salary/expense-claim-payout-state'
import { approvalWriteWindow, failedWriteOutcome } from '@/lib/salary/report-claim'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readSandboxFlag } from '@/lib/sandbox/guard'
import type { ExtractedLegibility, ExtractedMerchantCategory, InvoiceExtractionResult } from '@/types'
import { checkEmployeeReceiptRateLimit } from './employee-receipt-rate-limit'
import { createExpenseClaim } from './expense-claim-actions'
import type { RegisterExpenseClaimInput } from './expense-claims-service'
import { submittersOfReports } from './expense-submitters'

const log = createLogger('expenses/employee-reports')

export type EmployeeExpenseReportResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; details?: Record<string, unknown> }

/** approving: claimed by an approver while the expense claim is registered (decideEmployeeExpenseReport). */
export type EmployeeExpenseReportStatus = 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'

/** Why a rejected report became no expense claim (employee_expense_reports.decision_reason). */
export type EmployeeExpenseDecisionReason = 'company_card'

/** A report as the employee's own page shows it. */
export interface OwnEmployeeExpenseReport {
  id: string
  /** The date on the receipt, once it has been read; null before that, and for a receipt that gave none. */
  expense_date: string | null
  /** The amount on the receipt in SEK, once it has been read; null before that, and for a receipt that gave none. */
  amount_sek: number | null
  /** The amount the employee said the receipt is for, when the reading got it wrong. */
  stated_amount_sek: number | null
  /** What the expense was for, when the employee has said it. */
  description: string | null
  /** The seller's name as read off the receipt. */
  merchant: string | null
  /** What kind of receipt the reading says it is; null when nothing was read. */
  receipt_kind: EmployeeReceiptKind | null
  status: EmployeeExpenseReportStatus
  decided_at: string | null
  decision_note: string | null
  /** Why a rejected report became no expense: company_card, the company's own card paid. Null for a plain rejection. */
  decision_reason: EmployeeExpenseDecisionReason | null
  created_at: string
  /** The receipt of a waiting report has not been read yet: its date and amount may still come. */
  reading_pending: boolean
  /** What the employee is asked about a waiting report, when the receipt does not say it (employeeExpenseQuestion). */
  question: EmployeeExpenseQuestion | null
  /**
   * The expense claim an approved report became: what was registered (the
   * amount and the date the approver stated) and whether it has been paid
   * out. Null for a report that is not approved, and for an approved one
   * whose claim the employer has removed since.
   */
  claim: {
    amount_sek: number
    expense_date: string
    paid: boolean
    /** The day a paid claim was paid out; null when it is not paid, or the day could not be read. */
    paid_date: string | null
    /**
     * How a claim that is not paid yet is scheduled: on a payslip (the
     * salary run's payment day) or in a bank payment (the day the money
     * leaves). Null: nothing is scheduled. A plan, which the employer can
     * still change, never a promise.
     */
    planned: { with: 'salary' | 'bank'; date: string } | null
  } | null
}

/**
 * A waiting report as the employer's list shows it: with the employee's
 * name and the receipt, and own when the person reading the list made it
 * through an employee login of their own, which they do not decide
 * (decide_employee_expense_report).
 */
export interface CompanyEmployeeExpenseReport {
  id: string
  /** Null for a person who is not employed (./expense-submitters.ts). */
  employee_id: string | null
  /** The name of whoever reported it, employed or not. */
  employee_name: string
  /** As read off the receipt; null when it was not read, or gave none. */
  expense_date: string | null
  amount_sek: number | null
  /** The amount the employee said the receipt is for, when the reading got it wrong. */
  stated_amount_sek: number | null
  /** What the expense was for, when the employee has said it. */
  description: string | null
  document_id: string | null
  status: EmployeeExpenseReportStatus
  created_at: string
  /** What the system read off the receipt, for the approver's form to open with; null when nothing was read. */
  reading: ReceiptReadingKept | null
  own: boolean
}

/** The receipt as the door got it, in the request. */
export interface ExpenseReceiptFile {
  name: string
  type: string
  buffer: ArrayBuffer
}

/** A new report: its receipt, and what the expense was for when the employee says it at once. */
export interface NewEmployeeExpenseReport {
  description?: string | null
  receipt: ExpenseReceiptFile
}

/** How many of a person's reports their page shows, newest expense first. */
export const OWN_EMPLOYEE_EXPENSE_REPORTS_SHOWN = 100

/** A receipt larger than this is not read: a photo is never this large once it is fitted, and a PDF this large is no receipt. */
export const RECEIPT_READING_MAX_BYTES = 5 * 1024 * 1024

/** A PDF of more pages than this is not read: a receipt is a page or two, and every page read is paid for. */
export const RECEIPT_READING_MAX_PAGES = 3

/**
 * The most reports one login has open (waiting or being approved) at a time.
 * Each holds a file in the company's archive, and the employee is no member
 * of the company: past this, the employer decides some before more arrive.
 */
export const MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS = 20

// Literal select strings at each call site: tests/schema/no-phantom-columns
// reads them statically.

interface StoredReport {
  id: string
  expense_date: string | null
  amount_sek: number | string | null
  stated_amount_sek: number | string | null
  description: string | null
  status: EmployeeExpenseReportStatus
  decided_at: string | null
  decision_note: string | null
  /** Absent where a read does not ask for it: only a decided report has one. */
  decision_reason?: EmployeeExpenseDecisionReason | null
  created_at: string
  read_at: string | null
  reading: ReceiptReadingKept | null
  expense_claim_id: string | null
}

const amountOf = (value: number | string | null | undefined): number | null =>
  value === null || value === undefined ? null : roundOre(Number(value))

/**
 * What an employee is asked about a report of theirs that waits, when the
 * receipt does not say it. Asked after the report is sent, never before:
 *
 * - retake: the picture cannot be read, so a new one is needed;
 * - meal: a restaurant or café receipt, where the bookkeeping needs who took
 *   part and what the meeting was for;
 * - trip: a taxi or hotel receipt, where it needs what the trip was for;
 * - purpose: the system knows nothing about the purchase (the receipt was
 *   not read, or the reading named neither a seller nor a kind of seller).
 *
 * Nothing is asked while the reading is on its way, of a report the
 * employee has said the purpose of, or of one that no longer waits. Any
 * other receipt (material, parking, fuel and the like) asks nothing: the
 * approver states what it is booked as.
 */
export type EmployeeExpenseQuestion = 'purpose' | 'trip' | 'meal' | 'retake'

/**
 * What kind of receipt the reading says it is, as far as the questions go:
 * a meal (restaurant, café), a trip (taxi, hotel), anything else, or null
 * when nothing was read. The page offers an earlier answer again only for a
 * receipt of the same kind.
 */
export type EmployeeReceiptKind = 'meal' | 'trip' | 'other'

export function employeeReceiptKind(reading: ReceiptReadingKept | null | undefined): EmployeeReceiptKind | null {
  if (!reading) return null
  const kind = reading.merchantCategory
  if (kind === 'restaurant' || kind === 'cafe') return 'meal'
  if (kind === 'taxi' || kind === 'hotel') return 'trip'
  return 'other'
}

export function employeeExpenseQuestion(report: {
  status: EmployeeExpenseReportStatus
  read_at: string | null
  description: string | null
  reading: ReceiptReadingKept | null | undefined
}): EmployeeExpenseQuestion | null {
  if (report.status !== 'pending' || report.read_at === null) return null
  const reading = report.reading ?? null
  if (reading?.legibility === 'unreadable') return 'retake'
  if (report.description !== null) return null
  if (reading === null) return 'purpose'
  const kind = employeeReceiptKind(reading)
  if (kind === 'meal' || kind === 'trip') return kind
  return reading.merchantCategory === null && !reading.supplier?.name ? 'purpose' : null
}

/** A stored report as the employee's page shows it. */
function ownReport(
  { read_at, reading, ...row }: Omit<StoredReport, 'expense_claim_id'>,
  claim: OwnEmployeeExpenseReport['claim'] = null,
): OwnEmployeeExpenseReport {
  return {
    ...row,
    amount_sek: amountOf(row.amount_sek),
    stated_amount_sek: amountOf(row.stated_amount_sek),
    description: row.description ?? null,
    decision_reason: row.decision_reason ?? null,
    merchant: reading?.supplier?.name ?? null,
    receipt_kind: employeeReceiptKind(reading),
    reading_pending: read_at === null && row.status === 'pending',
    question: employeeExpenseQuestion({ status: row.status, read_at, description: row.description ?? null, reading }),
    claim,
  }
}

/**
 * Why a file is not taken as a receipt, as a registry code, or null when it
 * is: a PDF or a photo (the types the inbox upload takes) of at most the
 * archive's size limit. Asked of the file the door got, before its bytes are
 * read into memory.
 */
export function receiptRefusalCode(file: { name: string; type: string; size: number }): string | null {
  if (file.size <= 0) return 'DOC_UPLOAD_EMPTY'
  if (file.size > MAX_DOCUMENT_SIZE) return 'DOC_UPLOAD_TOO_LARGE'
  if (!isAllowedInboxFile({ type: declaredDocumentType(file) })) return 'DOC_UPLOAD_UNSUPPORTED_TYPE'
  return null
}

/** Whether the company takes new expense reports: false while its Utlägg package is switched off. */
export async function employeeExpensesOpen(service: SupabaseClient, companyId: string): Promise<boolean> {
  return (await packageStartRefusal(service, companyId, 'expenses')) === null
}

/**
 * Whether the employee's page offers expenses for this employment: the
 * employer takes them, or the person has sent some in already and follows
 * them there. Asked by the employments list (GET /api/account/employments).
 */
export async function employeeExpensesOffered(
  service: SupabaseClient,
  employment: LoginPerson & { companyId: string },
  userId: string,
): Promise<boolean> {
  if (await employeeExpensesOpen(service, employment.companyId)) return true
  const { data, error } = await ofPerson(
    service
      .from('employee_expense_reports')
      .select('id')
      .eq('company_id', employment.companyId),
    employment,
  )
    .eq('requested_by', userId)
    .limit(1)
  // A failed read offers nothing; so does a table that is not in the database yet.
  return !error && Array.isArray(data) && data.length > 0
}

interface OpenReport extends Omit<StoredReport, 'expense_claim_id'> {
  document_id: string | null
}

/** The reports this login has open: waiting, or being approved. */
async function readOpenReports(
  service: SupabaseClient,
  employment: ResolvedExpenseReporter,
): Promise<EmployeeExpenseReportResult<OpenReport[]>> {
  const { data, error } = await service
    .from('employee_expense_reports')
    .select('id, expense_date, amount_sek, stated_amount_sek, description, status, decided_at, decision_note, created_at, read_at, reading, document_id')
    .eq('company_id', employment.companyId)
    .eq('login_id', employment.id)
    .in('status', [...OPEN_EXPENSE_REPORT_STATUSES])
    .order('created_at', { ascending: false })
    .limit(OWN_EMPLOYEE_EXPENSE_REPORTS_SHOWN)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: (data ?? []) as OpenReport[] }
}

/** Counted against the login's own limit (./employee-receipt-rate-limit.ts), never the company's. */
async function uploadLimitRefusal(
  employment: ResolvedExpenseReporter,
): Promise<Extract<EmployeeExpenseReportResult<never>, { ok: false }> | null> {
  const limit = await checkEmployeeReceiptRateLimit(employment.id)
  if (limit.ok) return null
  return {
    ok: false,
    code: 'RATE_LIMITED',
    details: { scope: limit.scope ?? 'minute', retry_after_sec: limit.retryAfterSec ?? 60 },
  }
}

/**
 * The database refused the report: the login has made its share in the last
 * 24 hours, whatever became of them (withdrawing one makes room among the
 * open ones, never here). Answered like the rate limit's day.
 */
function tooManyToday(): Extract<EmployeeExpenseReportResult<never>, { ok: false }> {
  return { ok: false, code: 'RATE_LIMITED', details: { scope: 'day', retry_after_sec: 3600 } }
}

function tooManyOpen(): Extract<EmployeeExpenseReportResult<never>, { ok: false }> {
  return {
    ok: false,
    code: 'EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN',
    details: { max_open: MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS },
  }
}

/** What the signed-in person reported for this employment, newest first. */
export async function listOwnEmployeeExpenseReports(
  service: SupabaseClient,
  employment: ResolvedExpenseReporter,
  userId: string,
): Promise<EmployeeExpenseReportResult<OwnEmployeeExpenseReport[]>> {
  const { data, error } = await ofPerson(
    service
      .from('employee_expense_reports')
      .select('id, expense_date, amount_sek, stated_amount_sek, description, status, decided_at, decision_note, decision_reason, created_at, read_at, reading, expense_claim_id')
      .eq('company_id', employment.companyId),
    employment,
  )
    .eq('requested_by', userId)
    // Newest sent first: the date on the receipt is not known for every report.
    .order('created_at', { ascending: false })
    .limit(OWN_EMPLOYEE_EXPENSE_REPORTS_SHOWN)
  if (error) {
    // A database the table is not in yet holds no reports.
    if (!isMissingExpenseReportsTable(error)) return { ok: false, code: 'INTERNAL_ERROR' }
    noteMissingExpenseReportsTable()
    return { ok: true, data: [] }
  }
  const rows = (data ?? []) as StoredReport[]

  // What each approved report was registered as, and whether it is paid: read from the claim itself.
  const claimIds = rows.map((row) => row.expense_claim_id).filter((id): id is string => id !== null)
  const claims = new Map<string, NonNullable<OwnEmployeeExpenseReport['claim']>>()
  if (claimIds.length > 0) {
    const { data: claimRows, error: claimError } = await service
      .from('expense_claims')
      .select('id, amount_sek, expense_date, status, payout_batch_id')
      .eq('company_id', employment.companyId)
      .in('id', claimIds)
    if (claimError) return { ok: false, code: 'INTERNAL_ERROR' }
    const read = (claimRows ?? []) as ClaimOfReport[]
    const payout = await payoutOfClaims(service, employment.companyId, read)
    for (const claim of read) {
      claims.set(claim.id, {
        amount_sek: roundOre(Number(claim.amount_sek)),
        expense_date: claim.expense_date,
        paid: claim.status === 'paid',
        paid_date: payout.paidDate.get(claim.id) ?? null,
        planned: payout.planned.get(claim.id) ?? null,
      })
    }
  }

  return {
    ok: true,
    data: rows.map(({ expense_claim_id, ...row }) => ownReport(row, expense_claim_id ? (claims.get(expense_claim_id) ?? null) : null)),
  }
}

interface ClaimOfReport {
  id: string
  amount_sek: number | string
  expense_date: string
  status: string
  payout_batch_id: string | null
}

/**
 * When each claim was paid, and how each that is not paid yet is scheduled:
 * the payout state every other reader of a claim asks
 * (lib/salary/expense-claim-payout-state.ts), and the payout batch's own
 * day. Told to the employee beside "approved", so they need not ask when the
 * money comes. Best effort: a read that fails says nothing about any claim,
 * and the page shows what it showed before.
 */
async function payoutOfClaims(
  service: SupabaseClient,
  companyId: string,
  claims: ClaimOfReport[],
): Promise<{
  paidDate: Map<string, string>
  planned: Map<string, NonNullable<NonNullable<OwnEmployeeExpenseReport['claim']>['planned']>>
}> {
  const paidDate = new Map<string, string>()
  const planned = new Map<string, NonNullable<NonNullable<OwnEmployeeExpenseReport['claim']>['planned']>>()
  try {
    const batchIds = [...new Set(claims.map((claim) => claim.payout_batch_id).filter((id): id is string => id !== null))]
    const [states, batches] = await Promise.all([
      withExpenseClaimPayoutState(service, companyId, claims),
      batchIds.length > 0
        ? service.from('expense_payout_batches').select('id, payout_date').eq('company_id', companyId).in('id', batchIds)
        : Promise.resolve({ data: [], error: null }),
    ])
    if (batches.error) throw batches.error
    const dayOfBatch = new Map(((batches.data ?? []) as Array<{ id: string; payout_date: string }>).map((batch) => [batch.id, batch.payout_date]))
    for (const claim of states) {
      if (claim.status === 'paid') {
        const day = claim.payout_batch_id ? dayOfBatch.get(claim.payout_batch_id) : undefined
        if (day) paidDate.set(claim.id, day)
      } else if (claim.salary_run) {
        planned.set(claim.id, { with: 'salary', date: claim.salary_run.payment_date })
      } else if (claim.bank_payment) {
        planned.set(claim.id, { with: 'bank', date: claim.bank_payment.requested_execution_date })
      }
    }
  } catch (err) {
    log.warn('how the claims of expense reports are paid was not read: no day is shown', {
      company_id: companyId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return { paidDate, planned }
}

/**
 * The open report of this login whose receipt is these very bytes, if any:
 * the same file sent again. Said to be for the same thing it is the same
 * expense, as a phone sends it when the answer to the first send was lost on
 * the way; said to be for something else it is another expense on a receipt
 * that is with the employer already (createEmployeeExpenseReport).
 */
async function openReportWithReceipt(
  service: SupabaseClient,
  companyId: string,
  open: OpenReport[],
  sha256: string,
): Promise<EmployeeExpenseReportResult<OpenReport | null>> {
  const documentIds = open.map((report) => report.document_id).filter((id): id is string => id !== null)
  if (documentIds.length === 0) return { ok: true, data: null }
  const { data, error } = await service
    .from('document_attachments')
    .select('id, sha256_hash')
    .eq('company_id', companyId)
    .in('id', documentIds)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  const same = new Set(
    ((data ?? []) as Array<{ id: string; sha256_hash: string | null }>).filter((doc) => doc.sha256_hash === sha256).map((doc) => doc.id),
  )
  return { ok: true, data: open.find((report) => report.document_id !== null && same.has(report.document_id)) ?? null }
}

/**
 * Report an expense for the employer to approve: the receipt goes into the
 * company's archive, then the report is made with it. `existing` in the
 * answer: the same expense (the receipt, for the same thing) was sent before
 * and its report is still open, so that report is answered and nothing new
 * is stored. The same receipt for something else is refused
 * (EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT): one file is the receipt of
 * one open report, and what the person typed is never dropped unsaid.
 *
 * `toRead` in the answer: the receipt is to be read
 * (readEmployeeExpenseReceipt), which the door does once it has answered. A
 * report whose receipt is never read is made with read_at set, so it never
 * says a reading is on its way.
 *
 * The document is stored as the employee's upload (user_id and uploaded_by),
 * like every document is stored as the person who sent it; an account that
 * is deleted later keeps its auth.users row, so the receipt stays the
 * company's (tests/pg/account-erasure.pg.test.ts). It is archive-only and
 * typed as a receipt: no reading is made, nothing is filed in Underlag for
 * it, and the verifikat an approval posts takes the series a receipt's
 * verifikat takes (lib/bookkeeping/receipt-voucher-series.ts).
 */
export async function createEmployeeExpenseReport(
  service: SupabaseClient,
  employment: ResolvedExpenseReporter,
  userId: string,
  input: NewEmployeeExpenseReport,
): Promise<EmployeeExpenseReportResult<OwnEmployeeExpenseReport> & { existing?: true; toRead?: boolean }> {
  // Utlägg switched off for the company: nothing new starts there.
  if (!(await employeeExpensesOpen(service, employment.companyId))) {
    return { ok: false, code: 'EMPLOYEE_EXPENSES_CLOSED' }
  }
  // What the expense was for is said now, or asked afterwards when the receipt does not say it.
  const description = input.description?.trim() || null
  const refused = receiptRefusalCode({
    name: input.receipt.name,
    type: input.receipt.type,
    size: input.receipt.buffer.byteLength,
  })
  if (refused) return { ok: false, code: refused }

  const sha256 = await computeSHA256(input.receipt.buffer)
  type Answer = EmployeeExpenseReportResult<OwnEmployeeExpenseReport> & { existing?: true }
  /** The answer when this very file is the receipt of one of these open reports already; null when it is of none. */
  const sameReceipt = async (openReports: OpenReport[]): Promise<Answer | null> => {
    const twin = await openReportWithReceipt(service, employment.companyId, openReports, sha256)
    if (!twin.ok) return twin
    if (!twin.data) return null
    const { document_id: _receipt, ...report } = twin.data
    // Said to be for something else than the open report says: another expense on the same receipt.
    if (description !== null && report.description !== description) {
      return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT' }
    }
    return { ok: true, existing: true, data: ownReport(report) }
  }
  const open = await readOpenReports(service, employment)
  if (!open.ok) return open
  const sentBefore = await sameReceipt(open.data)
  if (sentBefore) return sentBefore
  if (open.data.length >= MAX_OPEN_EMPLOYEE_EXPENSE_REPORTS) return tooManyOpen()
  const limited = await uploadLimitRefusal(employment)
  if (limited) return limited

  let documentId: string
  try {
    const document = await uploadDocument(
      service,
      userId,
      employment.companyId,
      { name: input.receipt.name, buffer: input.receipt.buffer, type: declaredDocumentType(input.receipt) },
      { upload_source: 'file_upload', extractionOwner: 'none', doc_type: 'receipt' },
    )
    documentId = document.id
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (code === 'DOC_UPLOAD_INVALID_CONTENT') return { ok: false, code }
    log.error('the receipt of an expense report could not be stored', err as Error, { company_id: employment.companyId })
    return { ok: false, code: 'DOC_UPLOAD_STORAGE_FAILED' }
  }
  // Archive-only (lib/documents/archive-only.ts), stamped after the upload's
  // own event has been handled so this stamp is the one that stays. Without
  // the stamp there is no report: the receipt is taken out again.
  const { error: stampError } = await service
    .from('document_attachments')
    .update({ extracted_at: new Date().toISOString(), extraction_model: ARCHIVE_ONLY_STAMP })
    .eq('id', documentId)
    .eq('company_id', employment.companyId)
  if (stampError) {
    log.error('the receipt of an expense report could not be marked archive-only', new Error(stampError.message), {
      document_id: documentId,
    })
    await removeReceipt(service, employment.companyId, documentId)
    return { ok: false, code: 'DOC_UPLOAD_STORAGE_FAILED' }
  }

  const toRead = await receiptIsRead(service, employment.companyId, input.receipt)
  // Never read: said at once, so nothing waits for a reading that is not coming.
  const readAt = toRead ? null : new Date().toISOString()
  // Written out for each kind of person: the payloads are literals.
  const { data, error } =
    employment.submitterId !== undefined
      ? await service
          .from('employee_expense_reports')
          .insert({
            company_id: employment.companyId,
            submitter_id: employment.submitterId,
            login_id: employment.id,
            requested_by: userId,
            description,
            document_id: documentId,
            read_at: readAt,
          })
          .select('id, expense_date, amount_sek, stated_amount_sek, description, status, decided_at, decision_note, created_at, read_at, reading')
          .single()
      : await service
          .from('employee_expense_reports')
          .insert({
            company_id: employment.companyId,
            employee_id: employment.employeeId,
            login_id: employment.id,
            requested_by: userId,
            description,
            document_id: documentId,
            read_at: readAt,
          })
          .select('id, expense_date, amount_sek, stated_amount_sek, description, status, decided_at, decision_note, created_at, read_at, reading')
          .single()
  if (error || !data) {
    // No report holds the receipt: it leaves the archive again.
    await removeReceipt(service, employment.companyId, documentId)
    // The database asks the cap and the same-receipt rule again, under a
    // lock on the login: two sends at the same moment are answered here.
    const refusal = error?.message ?? ''
    if (refusal.includes('EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN')) return tooManyOpen()
    if (refusal.includes('EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_TODAY')) return tooManyToday()
    if (refusal.includes('EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT')) {
      // The same file reached the database a moment before this one: the same
      // expense sent twice is answered with that report, as when it is found before the upload.
      const now = await readOpenReports(service, employment)
      return (now.ok ? await sameReceipt(now.data) : null) ?? { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT' }
    }
    return { ok: false, code: error?.code === '23514' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR' }
  }
  return { ok: true, toRead, data: ownReport(data as Omit<StoredReport, 'expense_claim_id'>) }
}

/**
 * Whether the receipt of a new report is read: the company has the document
 * reading (the paid AI capability, as every upload asks it) and is no demo
 * company, and the file is what a receipt is: of a receipt's size and, a
 * PDF, of at most RECEIPT_READING_MAX_PAGES pages. A PDF whose pages cannot
 * be counted is not read. Whatever cannot be asked is answered no: an unread
 * receipt costs the approver a few figures, a reading costs the company.
 */
async function receiptIsRead(service: SupabaseClient, companyId: string, receipt: ExpenseReceiptFile): Promise<boolean> {
  if (receipt.buffer.byteLength > RECEIPT_READING_MAX_BYTES) return false
  try {
    if (!(await hasCapability(service, companyId, CAPABILITY.ai))) return false
    // A demo company reads nothing, and neither does one whose flag could not be read.
    if ((await readSandboxFlag(service, companyId)) !== false) return false
    if (receivedFileType(receipt.buffer, declaredDocumentType(receipt)) !== 'application/pdf') return true
    const { PDFDocument } = await import('pdf-lib')
    const pages = (await PDFDocument.load(receipt.buffer, { updateMetadata: false })).getPageCount()
    return pages <= RECEIPT_READING_MAX_PAGES
  } catch (err) {
    log.warn('whether the receipt is to be read could not be asked: it is not read', {
      company_id: companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

const readText = (value: unknown, max = 200): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : null
const readNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const MERCHANT_CATEGORIES: readonly ExtractedMerchantCategory[] = ['restaurant', 'cafe', 'taxi', 'parking', 'fuel', 'grocery', 'hotel', 'other']
const LEGIBILITIES: readonly ExtractedLegibility[] = ['good', 'partial', 'unreadable']

/**
 * What of a reading is kept on a report, and what the approval form opens
 * with: the seller, the date, the currency, the totals and the kind of
 * seller. A reading is a model's answer over a picture an employee sent:
 * each field is checked for its kind and cut to a sane length, and nothing
 * else of the reading is stored or shown.
 */
export interface ReceiptReadingKept {
  supplier: { name: string | null; vatNumber: string | null; address: string | null }
  /** currency: three letters; XXX when the reading named one that is no currency code. */
  invoice: { invoiceDate: string | null; currency: string }
  totals: { total: number | null; vatAmount: number | null }
  merchantCategory: ExtractedMerchantCategory | null
  /** How well the picture could be read; unreadable asks the employee for a new one. Absent on a reading kept before this was. */
  legibility?: ExtractedLegibility | null
}

/** A currency the reading did not name is kronor; one it named that is no code is unknown (XXX), never kronor. */
function readCurrency(value: unknown): string {
  const named = readText(value, 20)?.toUpperCase() ?? null
  if (named === null) return 'SEK'
  return /^[A-Z]{3}$/.test(named) ? named : 'XXX'
}

export function receiptReadingToKeep(reading: InvoiceExtractionResult): ReceiptReadingKept {
  const date = readText(reading.invoice?.invoiceDate, 20)
  const category = (reading as { merchantCategory?: unknown }).merchantCategory
  return {
    supplier: {
      name: readText(reading.supplier?.name),
      vatNumber: readText(reading.supplier?.vatNumber, 40),
      // The whole address: the country at its end says where the seller is.
      address: readText(reading.supplier?.address, 500),
    },
    invoice: {
      invoiceDate: date !== null && isSaneDateString(date) ? date : null,
      currency: readCurrency(reading.invoice?.currency),
    },
    totals: {
      total: readNumber(reading.totals?.total),
      vatAmount: readNumber(reading.totals?.vatAmount),
    },
    merchantCategory: MERCHANT_CATEGORIES.find((known) => known === category) ?? null,
    legibility: LEGIBILITIES.find((known) => known === (reading as { legibility?: unknown }).legibility) ?? null,
  }
}

/**
 * The date and the amount a reading gives a report. The amount only from a
 * receipt in SEK (an employee is repaid in kronor, and what a foreign receipt
 * cost in kronor is the approver's to state), and only one the column holds;
 * the date only a day that exists and is not after today.
 */
export function receiptFigures(
  reading: Pick<ReceiptReadingKept, 'invoice' | 'totals'>,
  today: string = todayIsoStockholm(),
): { amount: number | null; date: string | null } {
  const inKronor = isLedgerCurrency(reading.invoice?.currency?.toUpperCase())
  const total = reading.totals?.total
  const amount = inKronor && typeof total === 'number' && total > 0 && total <= MAX_READ_AMOUNT_SEK ? roundOre(total) : null
  const read = reading.invoice?.invoiceDate
  // A day that exists (2026-02-30 does not), in this century, not after today.
  const date = typeof read === 'string' && isSaneDateString(read) && read >= '2000-01-01' && read <= today ? read : null
  return { amount, date }
}

/** The largest amount employee_expense_reports.amount_sek holds: numeric(15,2). */
const MAX_READ_AMOUNT_SEK = 9_999_999_999_999.99

/**
 * The document reading of a receipt, handed in by the door: what the reading
 * says, or null when none was made or it failed. This module does not reach
 * into the inbox's own reading (lib/modules/README.md).
 */
export type ReceiptReader = (receipt: ExpenseReceiptFile) => Promise<InvoiceExtractionResult | null>

/**
 * Read the receipt of a report that has just been made, and set what it
 * says on the report: the date, the amount, and the reading itself for the
 * approver's form. Once, and only while the report still waits: a report the
 * employer has begun to decide, or the employee has withdrawn, is left as it
 * is (the database refuses a second reading, and one of a report that no
 * longer waits). A reading that fails, or finds nothing, still ends the
 * wait: read_at is set, with nothing read. Never throws.
 */
export async function readEmployeeExpenseReceipt(
  service: SupabaseClient,
  args: { companyId: string; reportId: string; receipt: ExpenseReceiptFile },
  read: ReceiptReader,
): Promise<void> {
  let reading: ReceiptReadingKept | null = null
  try {
    const answer = await read(args.receipt)
    reading = answer ? receiptReadingToKeep(answer) : null
  } catch (err) {
    log.warn('the receipt of an expense report could not be read', {
      report_id: args.reportId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  const figures = reading ? receiptFigures(reading) : { amount: null, date: null }
  // Each write is a literal payload (tests/schema reads them statically). A
  // figure the reading did not give is written as it is on a report not yet
  // read: empty.
  const { error } = await service
    .from('employee_expense_reports')
    .update({ reading, amount_sek: figures.amount, expense_date: figures.date, read_at: new Date().toISOString() })
    .eq('id', args.reportId)
    .eq('company_id', args.companyId)
    .eq('status', 'pending')
    .is('read_at', null)
  if (!error) return
  log.warn('the reading of a receipt could not be saved on its report', { report_id: args.reportId, error: error.message })
  // The wait ends all the same: the report is marked read, with nothing read.
  const { error: endError } = await service
    .from('employee_expense_reports')
    .update({ read_at: new Date().toISOString() })
    .eq('id', args.reportId)
    .eq('company_id', args.companyId)
    .eq('status', 'pending')
    .is('read_at', null)
  if (endError) {
    log.warn('a report could not be marked read after its reading failed to save', { report_id: args.reportId, error: endError.message })
  }
}

/**
 * Take a receipt no report holds out of the archive, through the one
 * deletion rule (lib/documents/deletion.ts). Left where it is when the rule
 * keeps it (someone attached it to a verifikat or a bank row meanwhile) or
 * the delete fails: the report's own answer never depends on it.
 */
async function removeReceipt(service: SupabaseClient, companyId: string, documentId: string): Promise<void> {
  try {
    const removed = await deleteDocument(service, companyId, documentId)
    if (!removed.ok) log.info('the receipt of an expense report was kept', { document_id: documentId, reason: removed.reason })
  } catch (err) {
    log.warn('the receipt of an expense report could not be removed', {
      document_id: documentId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Withdraw a report the same person made, while it waits. The row stays,
 * marked withdrawn; its receipt leaves the archive when nothing else holds
 * it.
 */
export async function withdrawEmployeeExpenseReport(
  service: SupabaseClient,
  employment: ResolvedExpenseReporter,
  userId: string,
  reportId: string,
): Promise<EmployeeExpenseReportResult<{ id: string }>> {
  const { data, error } = await ofPerson(
    service
      .from('employee_expense_reports')
      .update({ status: 'withdrawn' })
      .eq('id', reportId)
      .eq('company_id', employment.companyId),
    employment,
  )
    .eq('requested_by', userId)
    .eq('status', 'pending')
    .select('id, document_id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (data) {
    const withdrawn = data as { id: string; document_id: string | null }
    if (withdrawn.document_id) await removeReceipt(service, employment.companyId, withdrawn.document_id)
    return { ok: true, data: { id: withdrawn.id } }
  }

  const { data: existing, error: readError } = await ofPerson(
    service
      .from('employee_expense_reports')
      .select('id, status')
      .eq('id', reportId)
      .eq('company_id', employment.companyId),
    employment,
  )
    .eq('requested_by', userId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!existing) return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' }
  // Being approved right now is not the same answer as decided: it may still come back to wait.
  return {
    ok: false,
    code:
      (existing as { status: string }).status === 'approving'
        ? 'EMPLOYEE_EXPENSE_REPORT_WITHDRAW_WHILE_APPROVING'
        : 'EMPLOYEE_EXPENSE_REPORT_DECIDED',
  }
}

export type EmployeeExpenseAnswer = z.infer<typeof AnswerEmployeeExpenseReportSchema>

/**
 * What the employee adds to a report of theirs that waits: what the expense
 * was for, and the amount when the reading got it wrong. Each is said once
 * (the database refuses a second saying, and one on a report the employer
 * has begun to decide): an answer to what is already said changes nothing
 * and is answered with the report as it stands, like a send that is
 * repeated because its answer was lost.
 */
export async function answerEmployeeExpenseReport(
  service: SupabaseClient,
  employment: ResolvedExpenseReporter,
  userId: string,
  reportId: string,
  answer: EmployeeExpenseAnswer,
): Promise<EmployeeExpenseReportResult<OwnEmployeeExpenseReport>> {
  const own = () =>
    ofPerson(
      service
        .from('employee_expense_reports')
        .select('id, expense_date, amount_sek, stated_amount_sek, description, status, decided_at, decision_note, created_at, read_at, reading')
        .eq('id', reportId)
        .eq('company_id', employment.companyId),
      employment,
    )
      .eq('requested_by', userId)
      .maybeSingle()
  const before = await own()
  if (before.error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!before.data) return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' }
  const report = before.data as Omit<StoredReport, 'expense_claim_id'>
  // Only what is not said yet is written: the rest is said already.
  const values: { description?: string; stated_amount_sek?: number } = {}
  const description = answer.description?.trim()
  if (description && report.description === null) values.description = description
  if (answer.stated_amount_sek !== undefined && report.stated_amount_sek === null) {
    values.stated_amount_sek = roundOre(answer.stated_amount_sek)
  }
  if (Object.keys(values).length === 0) return { ok: true, data: ownReport(report) }
  if (report.status !== 'pending') return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' }

  // One write for what is said now, so both are stored or neither. Each
  // payload is a literal (tests/schema reads them statically).
  // Written out for each case: the payloads are literals, and the same pins on each.
  const { error } =
    values.description !== undefined && values.stated_amount_sek !== undefined
      ? await ofPerson(
          service
            .from('employee_expense_reports')
            .update({ description: values.description, stated_amount_sek: values.stated_amount_sek })
            .eq('id', reportId)
            .eq('company_id', employment.companyId),
          employment,
        )
          .eq('requested_by', userId)
          .eq('status', 'pending')
      : values.description !== undefined
        ? await ofPerson(
            service
              .from('employee_expense_reports')
              .update({ description: values.description })
              .eq('id', reportId)
              .eq('company_id', employment.companyId),
            employment,
          )
            .eq('requested_by', userId)
            .eq('status', 'pending')
        : await ofPerson(
            service
              .from('employee_expense_reports')
              .update({ stated_amount_sek: values.stated_amount_sek })
              .eq('id', reportId)
              .eq('company_id', employment.companyId),
            employment,
          )
            .eq('requested_by', userId)
            .eq('status', 'pending')
  if (error) {
    // The guard's refusal: said meanwhile from another window, or the employer
    // began to decide; the read below answers which. Any other check is the
    // value's own (a description or an amount the column does not take).
    if (error.code !== '23514') return { ok: false, code: 'INTERNAL_ERROR' }
    if (!(error.message ?? '').includes('EMPLOYEE_EXPENSE_REPORT_IMMUTABLE')) return { ok: false, code: 'VALIDATION_ERROR' }
  }
  const after = await own()
  if (after.error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!after.data) return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' }
  const now = after.data as Omit<StoredReport, 'expense_claim_id'>
  const said =
    (values.description === undefined || now.description !== null) &&
    (values.stated_amount_sek === undefined || now.stated_amount_sek !== null)
  return said ? { ok: true, data: ownReport(now) } : { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' }
}

/**
 * The company's waiting reports (and any being approved), oldest sent
 * first, each marked own when userId made it. Member's session. A table
 * that is not in the database yet (the code is deployed before its
 * migration) has nothing waiting.
 */
export async function listPendingEmployeeExpenseReports(
  supabase: SupabaseClient,
  args: { companyId: string; userId: string },
): Promise<EmployeeExpenseReportResult<CompanyEmployeeExpenseReport[]>> {
  type Row = Omit<CompanyEmployeeExpenseReport, 'employee_name' | 'own' | 'amount_sek' | 'stated_amount_sek'> & {
    amount_sek: number | string | null
    stated_amount_sek: number | string | null
    requested_by: string
  }
  let rows: Row[]
  try {
    rows = await fetchAllRows<Row>(({ from, to }) =>
      supabase
        .from('employee_expense_reports')
        .select('id, employee_id, expense_date, amount_sek, stated_amount_sek, description, document_id, status, created_at, reading, requested_by')
        .eq('company_id', args.companyId)
        // An approving report is listed too: a claim whose server stopped
        // mid-way lapses and is approved again from here.
        .in('status', [...OPEN_EXPENSE_REPORT_STATUSES])
        // Oldest sent first: the date on the receipt is not known for every report.
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
  } catch (err) {
    if (!isMissingExpenseReportsTable(err as { code?: string })) return { ok: false, code: 'INTERNAL_ERROR' }
    noteMissingExpenseReportsTable()
    return { ok: true, data: [] }
  }
  const [employees, submitters] = await Promise.all([
    withEmployeeNames(
      supabase,
      args.companyId,
      rows.flatMap((row) => (row.employee_id === null ? [] : [{ id: row.id, employee_id: row.employee_id }])),
    ),
    submittersOfReports(supabase, args.companyId, rows.filter((row) => row.employee_id === null).map((row) => row.id)),
  ])
  if (!employees.ok) return employees
  if (!submitters.ok) return submitters
  const employeeName = new Map(employees.data.map((row) => [row.id, row.employee_name]))
  return {
    ok: true,
    data: rows.map(({ requested_by, ...row }) => ({
      ...row,
      employee_name: employeeName.get(row.id) ?? submitters.data.get(row.id)?.name ?? '',
      amount_sek: amountOf(row.amount_sek),
      stated_amount_sek: amountOf(row.stated_amount_sek),
      own: requested_by === args.userId,
    })),
  }
}

/** What the employee is told about a decision on a report of theirs, and where. */
export interface EmployeeExpenseDecisionNotice {
  /** The address of the employee's own login. */
  to: string
  companyName: string
  /** company_card: no expense, since the company's own card paid. */
  decision: 'approved' | 'rejected' | 'company_card'
  /** What the report says it is: the employee's own words, else the seller on the receipt. */
  what: string | null
  /** The amount that was registered (approved), or the one on the report. */
  amount: number | null
  /** The employer's own words with the decision. */
  note: string | null
}

/**
 * What to tell the employee about a decided report: read from the report
 * itself, the login that made it, the company and, for an approval, the
 * claim it became. Null for a report that is not decided, and when anything
 * of it cannot be read: a notice is never sent on a guess. Server only
 * (the service client), after the decision.
 */
export async function employeeExpenseDecisionNotice(
  service: SupabaseClient,
  companyId: string,
  reportId: string,
): Promise<EmployeeExpenseDecisionNotice | null> {
  const { data: report, error } = await service
    .from('employee_expense_reports')
    .select('status, decision_note, decision_reason, description, amount_sek, stated_amount_sek, reading, login_id, expense_claim_id')
    .eq('id', reportId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error || !report) return null
  const row = report as {
    status: EmployeeExpenseReportStatus
    decision_note: string | null
    decision_reason: EmployeeExpenseDecisionReason | null
    description: string | null
    amount_sek: number | string | null
    stated_amount_sek: number | string | null
    reading: ReceiptReadingKept | null
    login_id: string
    expense_claim_id: string | null
  }
  if (row.status !== 'approved' && row.status !== 'rejected') return null

  const [login, company, claim] = await Promise.all([
    service.from('employee_logins').select('email').eq('id', row.login_id).eq('company_id', companyId).maybeSingle(),
    service.from('companies').select('name').eq('id', companyId).maybeSingle(),
    row.expense_claim_id
      ? service.from('expense_claims').select('amount_sek').eq('id', row.expense_claim_id).eq('company_id', companyId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ])
  const to = (login.data as { email?: string | null } | null)?.email?.trim()
  if (login.error || company.error || claim.error || !to) return null
  const registered = (claim.data as { amount_sek?: number | string | null } | null)?.amount_sek ?? null
  return {
    to,
    companyName: (company.data as { name?: string | null } | null)?.name?.trim() || '',
    decision: row.status === 'rejected' && row.decision_reason === 'company_card' ? 'company_card' : row.status,
    what: row.description ?? row.reading?.supplier?.name ?? null,
    amount: amountOf(registered) ?? amountOf(row.stated_amount_sek) ?? amountOf(row.amount_sek),
    note: row.decision_note?.trim() || null,
  }
}

/**
 * Where the registration of a report's expense claim stands
 * (employee_expense_report_claim_state). used: a claim row that has no posted
 * verifikat and has been paid out, put on a payslip or taken into a bank
 * payment all the same.
 */
type ClaimState = 'none' | 'incomplete' | 'registered' | 'used'

/** A claim that names the report and stays: the report is approved with it, and nothing new is registered. */
const claimStands = (state: unknown): boolean => state === 'registered' || state === 'used'

/** What decide_employee_expense_report answers: the report after the step. */
interface DecidedReport {
  id: string
  employee_id: string | null
  document_id: string | null
  expense_date: string | null
  amount_sek: number | null
  description: string | null
  status: EmployeeExpenseReportStatus
  /** While approving: the claim's time, which the registration is bound to. */
  decided_at: string | null
  /** Who holds the approval claim, or made the decision. */
  decided_by: string | null
  /** This step made the approval (approving to approved), whoever is named as its approver. */
  approved_now?: boolean
  /** The claim took over a lapsed one: it is never released. */
  took_over?: boolean
  expense_claim_id: string | null
  claim_state: ClaimState
}

/** The registry code a refusal of decide_employee_expense_report names first in its message. */
export function employeeExpenseDecisionRefusalCode(error: { message?: string } | null): string {
  const message = error?.message ?? ''
  for (const code of [
    'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND',
    'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS',
    'EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED',
    'EMPLOYEE_EXPENSE_REPORT_DECIDED',
    'EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED',
    'EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED',
    'EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING',
    'EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED',
    'EMPLOYEE_EXPENSE_REPORT_OWN',
    'FORBIDDEN',
  ]) {
    if (message.includes(code)) return code
  }
  return 'INTERNAL_ERROR'
}

interface DecisionStepArgs {
  companyId: string
  reportId: string
  userId: string
  action: 'claim' | 'approve' | 'release' | 'reject' | 'company_card'
  claimedAt?: string | null
  note?: string | null
}

async function decisionStep(
  service: SupabaseClient,
  args: DecisionStepArgs,
): Promise<EmployeeExpenseReportResult<DecidedReport>> {
  const { data, error } = await service.rpc('decide_employee_expense_report', {
    p_company_id: args.companyId,
    p_report_id: args.reportId,
    p_actor: args.userId,
    p_action: args.action,
    p_claimed_at: args.claimedAt ?? null,
    p_note: args.note?.trim() ? args.note.trim() : null,
  })
  if (error || !data) return { ok: false, code: employeeExpenseDecisionRefusalCode(error) }
  return { ok: true, data: data as DecidedReport }
}

/** Whether the report was decided as paid with the company's own card; false when the read fails. */
async function decidedAsCompanyCard(ctx: Pick<OperationContext, 'supabase' | 'companyId'>, reportId: string): Promise<boolean> {
  const { data, error } = await ctx.supabase
    .from('employee_expense_reports')
    .select('decision_reason')
    .eq('id', reportId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  return !error && (data as { decision_reason?: string | null } | null)?.decision_reason === 'company_card'
}

/** Whether an expense claim that stays (claimStands) names the report right now, asked of the database; false when the read fails. */
async function claimIsRegistered(service: SupabaseClient, companyId: string, reportId: string): Promise<boolean> {
  const { data, error } = await service.rpc('employee_expense_report_claim_state', {
    p_company_id: companyId,
    p_report_id: reportId,
  })
  return !error && claimStands((data as { state?: unknown } | null)?.state)
}

export type EmployeeExpenseDecision = z.infer<typeof DecideEmployeeExpenseReportSchema>

export interface DecidedEmployeeExpenseReport {
  id: string
  status: 'approved' | 'rejected'
  /** company_card: rejected since the company's own card paid; the receipt belongs in Underlag. */
  decision_reason?: EmployeeExpenseDecisionReason
  /** The expense claim an approval registered, or found registered already. */
  expense_claim_id: string | null
  /**
   * The report was approved with a claim that has no posted verifikat (it was
   * paid out, put on a payslip or taken into a bank payment before its
   * registration finished): the cost is not booked, and is booked by hand.
   */
  verifikat_missing?: true
  /**
   * This request finished an approval that another person's registration
   * stands for: the report is approved with that person's figures, and the
   * ones this request carried were not used.
   */
  others_figures?: true
  /**
   * This request made the decision: the employee is told once. Absent on a
   * repeat that finds the report approved already.
   */
  decided_now?: true
}

type DecisionFailure = Extract<OperationOutcome<never>, { ok: false }>

/**
 * The decision made, with what the approver should know about the claim it
 * registered (createExpenseClaim's warnings), or the refusal in the shape
 * every door answers (sessionFailureResponse).
 */
export type EmployeeExpenseDecisionOutcome =
  | { ok: true; data: DecidedEmployeeExpenseReport; warnings?: OperationWarning[] }
  | DecisionFailure

/**
 * Approve or reject a waiting report.
 *
 * The decision itself goes through decide_employee_expense_report on the
 * service client, which locks the report and asks again that the person
 * writes in the company; the expense claim is registered on the member's own
 * session, so RLS, the period lock and the booking review apply to it as
 * when a member types a claim.
 *
 * Before anything is claimed, the claim the approver sent is held to the
 * claim schema's rules with the report's own employee and receipt, so a body
 * that does not validate never holds the report. Then the approval claims
 * the report (pending -> approving): from then on a withdraw by the employee
 * or a reject by a colleague cannot reach it. The database refuses the claim
 * for a report whose receipt is the underlag of another posted verifikat
 * already. Then the expense claim is registered with the report's employee
 * and receipt, whatever the request says about either, naming the report and
 * this approval claim, and only then is the report approved. A refusal of
 * the registration (a locked period, an account that is not in the chart, a
 * booking that needs review) releases the claim, so the report waits again,
 * and is answered as it is.
 *
 * A registration that failed may all the same have registered the claim, its
 * answer lost: the database releases no report that a registered claim
 * names, and the report is approved instead (failedWriteOutcome,
 * lib/salary/report-claim.ts). The same holds for a repeated decision: a
 * report whose claim is registered already is approved with that claim and
 * nothing new is registered, at once, and one that is approved already is
 * answered approved to the person who approved it, and decided to anyone
 * else.
 *
 * A second registration for the same report is refused by the database (one
 * claim per report), and so is one that arrives after the report was
 * rejected, withdrawn or claimed anew, however long the request stalled.
 * Before that, a request that has spent a minute since asking for the claim
 * stops on its own (approvalWriteWindow): asked here before the registration
 * starts, and by the registration again right before it posts the verifikat.
 *
 * A claim that took over a lapsed one is never released. On a refusal it
 * approves when a registered claim names the report, and otherwise leaves
 * the report approving and answers the refusal; the same approver asks again
 * at once, and anyone rejects it once the claim has lapsed. A claim row left
 * without a posted verifikat by an approval that stopped half-way is removed
 * by the database once that approval's claim has lapsed, unless it has been
 * paid out, put on a payslip or taken into a bank payment meanwhile: that
 * claim stays, the report is approved with it, and the answer says the
 * verifikat is missing.
 */
export async function decideEmployeeExpenseReport(
  ctx: OperationContext,
  service: SupabaseClient,
  args: { reportId: string; decision: EmployeeExpenseDecision },
): Promise<EmployeeExpenseDecisionOutcome> {
  const step = (action: DecisionStepArgs['action'], extra: Pick<DecisionStepArgs, 'claimedAt' | 'note'> = {}) =>
    decisionStep(service, { companyId: ctx.companyId, reportId: args.reportId, userId: ctx.userId, action, ...extra })
  const { decision } = args

  if (decision.decision === 'reject') {
    const rejected = await step('reject', { note: decision.note })
    if (!rejected.ok) return rejected
    return { ok: true, data: { id: rejected.data.id, status: 'rejected', expense_claim_id: null, decided_now: true } }
  }
  if (decision.decision === 'company_card') {
    const decided = await step('company_card', { note: decision.note })
    if (!decided.ok) {
      // Said already, by an answer that may have been lost: answered as it
      // stands, so the receipt is filed if it was not. Nobody is told twice.
      return decided.code === 'EMPLOYEE_EXPENSE_REPORT_DECIDED' && (await decidedAsCompanyCard(ctx, args.reportId))
        ? { ok: true, data: { id: args.reportId, status: 'rejected', decision_reason: 'company_card', expense_claim_id: null } }
        : decided
    }
    return {
      ok: true,
      data: { id: decided.data.id, status: 'rejected', decision_reason: 'company_card', expense_claim_id: null, decided_now: true },
    }
  }

  // Approves the report, or finds it approved. The database names the person
  // whose registration stands as the approver (the one who registered the
  // claim, also when another request finishes it). A request that finishes
  // someone else's registration is told so (others_figures): the report is
  // approved now, with that person's figures. One that finds the report
  // approved by someone else already is told it is decided.
  const approve = async (): Promise<EmployeeExpenseDecisionOutcome> => {
    const approved = await step('approve', { note: decision.note })
    if (!approved.ok) return approved
    const own = approved.data.decided_by === ctx.userId
    // Approved before this request, by someone else: nothing for this one to tell but that it is decided.
    if (!own && approved.data.approved_now !== true) return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' }
    if (approved.data.claim_state === 'used') {
      // The claim was paid out or put on a payslip before its verifikat was
      // posted: the report follows the claim, and the cost is booked by hand.
      log.error('an expense report was approved with a claim that has no posted verifikat', new Error('claim without verifikat'), {
        company_id: ctx.companyId,
        report_id: approved.data.id,
        expense_claim_id: approved.data.expense_claim_id,
      })
    }
    return {
      ok: true,
      data: {
        id: approved.data.id,
        status: 'approved',
        expense_claim_id: approved.data.expense_claim_id,
        ...(approved.data.claim_state === 'used' ? { verifikat_missing: true as const } : {}),
        // This request made the approval, with the figures of the person whose registration stands.
        ...(own ? {} : { others_figures: true as const }),
        ...(approved.data.approved_now === true ? { decided_now: true as const } : {}),
      },
    }
  }

  // Read on the member's session, before the report is touched.
  const { data: found, error: readError } = await ctx.supabase
    .from('employee_expense_reports')
    .select('id, employee_id, document_id, status')
    .eq('id', args.reportId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!found) return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' }
  const waiting = found as { employee_id: string | null; document_id: string | null; status: EmployeeExpenseReportStatus }
  // Approved already: the person who approved it is answered again, should
  // the first answer never have reached them (approve, above).
  if (waiting.status === 'approved') return approve()

  const claimant = await claimantOf(ctx, args.reportId, waiting.employee_id)
  if (!claimant) return { ok: false, code: 'INTERNAL_ERROR' }
  const claim = expenseClaimOf(decision, claimant, waiting.document_id)
  if (!claim.ok) return claim

  const stillOnTime = approvalWriteWindow()
  const claimed = await step('claim')
  if (!claimed.ok) {
    if (claimed.code !== 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS' && claimed.code !== 'EMPLOYEE_EXPENSE_REPORT_DECIDED') return claimed
    // An approval holds the report, or it was decided since it was read.
    // Should that approval have registered the claim and lost its answer,
    // this one finishes it and is answered approved; the database refuses
    // while no registered claim names the report. Approved by someone else
    // meanwhile, it is decided.
    const finished = await approve()
    return finished.ok || finished.code === 'EMPLOYEE_EXPENSE_REPORT_DECIDED' ? finished : claimed
  }
  const report = claimed.data
  if (claimStands(report.claim_state)) return approve()

  const registered = await registerClaim(ctx, report, claim.data, stillOnTime, decision.review_shown === false)
  if (!registered.ok) {
    let released: EmployeeExpenseReportResult<DecidedReport> | null = null
    const outcome = await failedWriteOutcome({
      tookOver: report.took_over === true,
      // The registration's own refusal does not say why the claim row was refused.
      claimLost: false,
      release: async () => (released = await step('release', { claimedAt: report.decided_at })),
      registeredCode: 'EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED',
      inCalendar: async () => ((await claimIsRegistered(service, ctx.companyId, report.id)) ? 'registered' : 'missing'),
    })
    if (outcome !== 'approve') return refusalAfterRelease(registered, released)
    return approve()
  }
  const approved = await approve()
  return approved.ok && registered.warnings?.length ? { ...approved, warnings: registered.warnings } : approved
}

/**
 * What a refused approval answers: the registration's own refusal. Only a
 * registration that could not save its claim row, with the report in someone
 * else's hands by the time it was released, answers that instead: the row
 * was refused because the approval's claim was no longer this one.
 */
function refusalAfterRelease(
  refusal: DecisionFailure,
  released: EmployeeExpenseReportResult<DecidedReport> | null,
): DecisionFailure {
  const heldElsewhere = released !== null && !released.ok && released.code === 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS'
  return heldElsewhere && refusal.code === 'EXPENSE_CLAIM_SAVE_FAILED'
    ? { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS' }
    : refusal
}

/**
 * Who the claim of a report is owed to: the employee, or for a person who is
 * not employed their name on the company's list, as a claim a member types
 * for them names them. From the report, never from the request, and the
 * database holds the claim to the same person
 * (expense_claims_employee_report_claim_held). Null when it could not be read.
 */
async function claimantOf(
  ctx: Pick<OperationContext, 'supabase' | 'companyId'>,
  reportId: string,
  employeeId: string | null,
): Promise<Pick<RegisterExpenseClaimInput, 'employee_id' | 'claimant_name'> | null> {
  if (employeeId !== null) return { employee_id: employeeId }
  const submitters = await submittersOfReports(ctx.supabase, ctx.companyId, [reportId])
  const person = submitters.ok ? submitters.data.get(reportId) : undefined
  return person ? { claimant_name: person.name } : null
}

/**
 * The claim an approval registers, as POST /api/expense-claims validates one
 * a member types: the same schema, field by field, so nothing else the
 * request may carry (another claimant, an inbox item) reaches it. The
 * claimant and the receipt are the report's; the date and the amount are the
 * approver's, checked against the receipt; the currency is SEK, which is
 * what an employee is repaid in.
 */
function expenseClaimOf(
  decision: Extract<EmployeeExpenseDecision, { decision: 'approve' }>,
  claimant: Pick<RegisterExpenseClaimInput, 'employee_id' | 'claimant_name'>,
  documentId: string | null,
): { ok: true; data: RegisterExpenseClaimInput } | DecisionFailure {
  const parsed = CreateExpenseClaimSchema.safeParse({
    description: decision.description,
    expense_date: decision.expense_date,
    amount: decision.amount,
    vat_amount: decision.vat_amount,
    expense_account: decision.expense_account,
    liability_account: decision.liability_account,
    dimensions: decision.dimensions,
    reverse_charge: decision.reverse_charge,
    lines: decision.lines,
    currency: 'SEK',
    ...claimant,
    // A report whose receipt is gone is refused by the database, with its own answer.
    document_id: documentId ?? undefined,
  })
  if (parsed.success) {
    return {
      ok: true,
      data: {
        ...parsed.data,
        employee_id: claimant.employee_id,
        claimant_name: claimant.claimant_name,
        document_id: documentId ?? undefined,
        inbox_item_id: undefined,
      },
    }
  }
  const issue = parsed.error.issues[0]
  const field = issue?.path.join('.') ?? ''
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field },
    // The claim schema's own sentence, which is Swedish.
    ...(issue?.message ? { messageSv: issue.message, messageEn: `The expense claim does not validate${field ? `: ${field}` : ''}.` } : {}),
  }
}

/**
 * Register the claim of a claimed report through createExpenseClaim, bound
 * to the report and to this approval claim: the database takes the claim row
 * only while that claim is the report's.
 */
async function registerClaim(
  ctx: OperationContext,
  report: DecidedReport,
  claim: RegisterExpenseClaimInput,
  stillOnTime: () => boolean,
  /** One press on a proposed booking: the approver did not see the form. */
  withoutReview: boolean,
): Promise<{ ok: true; warnings?: OperationWarning[] } | DecisionFailure> {
  if (!stillOnTime()) return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_APPROVAL_TIMED_OUT' }
  try {
    const register = () =>
      createExpenseClaim(ctx, {
        ...claim,
        employee_id: report.employee_id ?? undefined,
        document_id: report.document_id ?? undefined,
        inbox_item_id: undefined,
        // The registration asks the same clock again right before it posts.
        employee_expense_report: { id: report.id, claimed_at: report.decided_at ?? '', stillOnTime },
      })
    // A one press is never stamped as a reviewed booking: a booking review
    // rule that matches it refuses the registration (BOOKING_REVIEW_REQUIRED),
    // the report is released, and the form is where it is approved.
    const actor = withoutReview ? getActor() : undefined
    const outcome = await (actor ? runWithActor({ ...actor, withoutReview: true }, register) : register())
    if (outcome.ok) return { ok: true, warnings: outcome.dryRun ? undefined : outcome.warnings }
    // The registration stopped itself at the same clock, right before it posted.
    if (outcome.code === 'EXPENSE_CLAIM_SAVE_FAILED' && !stillOnTime()) {
      return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_APPROVAL_TIMED_OUT' }
    }
    // The claim is kept, and approving the report again settles it: the
    // database approves one that was posted and takes out one that was not.
    if (outcome.code === 'EXPENSE_CLAIM_KEPT_UNREAD') return { ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_APPROVAL_TIMED_OUT' }
    return outcome
  } catch (err) {
    // A registration that threw is a refused one: the approval goes on to
    // release the report, or to approve it should the claim be registered
    // all the same.
    log.error('the expense claim of an approved report could not be registered', err as Error, {
      company_id: ctx.companyId,
      report_id: report.id,
    })
    return { ok: false, code: 'INTERNAL_ERROR' }
  }
}
