import { prepareDocumentUpload } from '@/lib/documents/shrink-image'
import { exceedsHostedUploadLimit, HOSTED_MAX_UPLOAD_BYTES } from '@/lib/documents/upload-size'
import type { EmployeeExpenseQuestion, EmployeeReceiptKind } from '@/lib/expenses/employee-expense-reports'

/**
 * The employee's own expense reports (utlägg) as their page holds them, and
 * the calls that make and change one. Every call goes to
 * /api/account/employments/[id]/expense-reports, which answers for the
 * signed-in person alone.
 */
export interface ExpenseReport {
  id: string
  status: 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'
  decision_note: string | null
  /** Why a rejected report became no expense: the company's own card paid. Null for a plain rejection. */
  decision_reason?: 'company_card' | null
  /** The date and the amount on the receipt, once it has been read; null before that, and when it gave none. */
  expense_date: string | null
  amount_sek: number | null
  /** The amount the employee said the receipt is for, when the reading got it wrong. */
  stated_amount_sek: number | null
  /** What the expense was for, when the employee has said it. */
  description: string | null
  /** The seller's name as read off the receipt. */
  merchant: string | null
  /** What kind of receipt the reading says it is; null when nothing was read. */
  receipt_kind: EmployeeReceiptKind | null
  created_at: string
  /** The receipt has not been read yet. */
  reading_pending: boolean
  /** What the employee is asked about it, when the receipt does not say it. */
  question: EmployeeExpenseQuestion | null
  /** What an approved report was registered as, and whether it has been paid out; null when not approved, or removed since. */
  claim: {
    amount_sek: number
    expense_date: string
    paid: boolean
    /** The day it was paid out, when that is known. */
    paid_date?: string | null
    /** How it is scheduled while it is not paid: with a salary or by a bank payment, and the day. A plan the employer can still change. */
    planned?: { with: 'salary' | 'bank'; date: string } | null
  } | null
}

/**
 * What the page says of an approved report's money: paid (and the day), how
 * and when it is planned to be paid, or that it waits. One wording for the
 * start page's list and the receipt's own screen. A claim on a payslip is
 * marked paid when the salary run is booked, with the run's payment day,
 * which may still lie ahead: then the page says when it is paid, never that
 * it has been.
 */
export function claimMoneyWords(
  claim: NonNullable<ExpenseReport['claim']>,
  t: (key: string, values?: Record<string, string>) => string,
  dayOf: (iso: string) => string,
  /** Today in Stockholm (YYYY-MM-DD). */
  today: string,
): string {
  if (claim.paid) {
    if (!claim.paid_date) return t('status_paid')
    return t(claim.paid_date > today ? 'status_planned_day' : 'status_paid_on', { day: dayOf(claim.paid_date) })
  }
  if (claim.planned) {
    return t(claim.planned.with === 'salary' ? 'status_planned_salary' : 'status_planned_bank', { day: dayOf(claim.planned.date) })
  }
  return t('status_approved_unpaid')
}

/** The company's own card paid: no expense, and nothing for the person to send again. */
export const paidByCompanyCard = (report: Pick<ExpenseReport, 'status' | 'decision_reason'>): boolean =>
  report.status === 'rejected' && report.decision_reason === 'company_card'

/** How long a new report is shown as being read, whatever the server says: a reading that never ends is not waited for. */
const READING_SHOWN_MS = 120_000

export const readingNow = (report: ExpenseReport): boolean =>
  report.reading_pending && Date.now() - new Date(report.created_at).getTime() < READING_SHOWN_MS

/** The amount to show: what was registered, else what the employee said, else what was read. */
export const shownAmount = (report: ExpenseReport): number | null =>
  report.claim?.amount_sek ?? report.stated_amount_sek ?? report.amount_sek

const reportsUrl = (employmentId: string) => `/api/account/employments/${employmentId}/expense-reports`

export async function loadExpenseReports(employmentId: string): Promise<ExpenseReport[]> {
  const res = await fetch(reportsUrl(employmentId))
  if (!res.ok) throw new Error(String(res.status))
  return ((await res.json()) as { data: ExpenseReport[] }).data
}

/** A refusal: the server's own answer (for getErrorMessage), or words of the page's own. */
export type ReceiptRefusal = { body: unknown; status: number } | { tooLarge: number } | { message: string }

/**
 * Send a receipt: the picture or file is the whole report. A phone photo too
 * large for a request is made smaller first; a file that still is too large
 * (a big PDF) is refused here, before anything is sent.
 */
export async function sendReceipt(
  employmentId: string,
  file: File,
): Promise<{ ok: true; report: ExpenseReport; existing: boolean } | { ok: false; refusal: ReceiptRefusal }> {
  const prepared = await prepareDocumentUpload(file)
  if (!prepared.ok) return { ok: false, refusal: { message: prepared.message } }
  if (exceedsHostedUploadLimit(prepared.file.size)) {
    return { ok: false, refusal: { tooLarge: HOSTED_MAX_UPLOAD_BYTES / 1024 / 1024 } }
  }
  const form = new FormData()
  form.append('file', prepared.file)
  const res = await fetch(reportsUrl(employmentId), { method: 'POST', body: form })
  const body = (await res.json().catch(() => null)) as { data?: ExpenseReport } | null
  if (!res.ok || !body?.data) return { ok: false, refusal: { body, status: res.status } }
  // 200, not 201: these very bytes are the receipt of an open report already, and that report is the answer.
  return { ok: true, report: body.data, existing: res.status === 200 }
}

/** Say what the expense was for, or the amount when the reading got it wrong: each once, while the report waits. */
export async function answerReceipt(
  employmentId: string,
  reportId: string,
  answer: { description?: string; stated_amount_sek?: number },
): Promise<{ ok: true; report: ExpenseReport } | { ok: false; refusal: ReceiptRefusal }> {
  const res = await fetch(`${reportsUrl(employmentId)}/${reportId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(answer),
  })
  const body = (await res.json().catch(() => null)) as { data?: ExpenseReport } | null
  if (!res.ok || !body?.data) return { ok: false, refusal: { body, status: res.status } }
  return { ok: true, report: body.data }
}

/** Withdraw a report that waits. */
export async function withdrawReceipt(
  employmentId: string,
  reportId: string,
): Promise<{ ok: true } | { ok: false; refusal: ReceiptRefusal }> {
  const res = await fetch(`${reportsUrl(employmentId)}/${reportId}`, { method: 'DELETE' })
  if (res.ok) return { ok: true }
  return { ok: false, refusal: { body: await res.json().catch(() => null), status: res.status } }
}
