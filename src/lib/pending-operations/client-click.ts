/**
 * What a person's own click on the card in an AI client may decide, on a
 * connection that may not approve itself (no pending_operations:approve).
 *
 * The AI proposes there and the person decides, by a click on Accounted's own
 * card (mcp-server/view-approval.ts) or in Accounted. The card takes what
 * Accounted approves on the row: a booking, a draft, a register row. What
 * cannot be taken back, what leaves the company, what the person answers for
 * or is asked about first, and what the card does not show whole is opened in
 * Accounted, where the sentence, the question and the rest are.
 *
 * Fail closed: a type that is not in the tier table is opened in Accounted.
 * Pure: no I/O.
 */
import { registerBookedLedgerOf } from '@/lib/invoices/register-booked-invoice-mode'
import {
  approvalConsequence,
  getRiskLevel,
  OPERATION_RISK_TIERS,
  requiresWebApproval,
  type PendingOperationType,
} from './risk-tiers'

/**
 * Sent, filed, deleted, cancelled or withdrawn, by the first word of the
 * type: a new type of these kinds is covered the day it is added.
 */
const SENT_OR_GONE = /^(?:send|submit|file|request|remind|delete|remove|cancel|undo|strike|revoke)_/

/** The same, and the other reasons, where the first word does not say it. */
const OPENED_IN_ACCOUNTED: ReadonlySet<string> = new Set<PendingOperationType>([
  // Makes a link that is the authority itself, and may mail it.
  'bank_feed_invite',
  // Tells the collection agency that its payout is booked.
  'book_collection_settlement',
  // The schedule may be one that mails its invoices by itself: only the stored schedule says.
  'update_recurring_schedule',
  // No call unlinks the credit note.
  'link_credit_note_to_invoice',
  // Entered in the aktiebok, where nothing is changed or removed. A new issue enters its shares there.
  'register_share_event',
  'create_capital_change',
  // Kept as the person's own assessment of that day.
  'confirm_beneficial_owners',
  // The minutes get their number, and the meeting is never removed.
  'hold_corporate_meeting',
  // The fiscal year is never removed.
  'create_fiscal_period',
  // Asks about a run whose pay may have left another way.
  'prepare_salary_payment_orders',
  // Asks whether the salaries have been paid.
  'mark_salary_run_paid',
  // The person answers for the research that the deduction is for.
  'set_rd_deduction_month',
  // The staged preview does not name the account the salary is paid to.
  'create_employee',
])

/** Whether a person's click on the card may decide this proposal. */
export function decidableByClientClick(op: {
  operation_type: string
  risk_level?: string | null
  params?: Record<string, unknown> | null
}): boolean {
  const { operation_type: type, params } = op
  if (!Object.hasOwn(OPERATION_RISK_TIERS, type)) return false
  if (SENT_OR_GONE.test(type) || OPENED_IN_ACCOUNTED.has(type) || requiresWebApproval(type, params)) return false
  // It keeps its type's medium tier and cannot be undone (risk-tiers.ts, create_invoice).
  if (registerBookedLedgerOf(type, params) !== null) return false
  // The stricter of the tier it was staged with and the one it has now.
  const riskLevel = getRiskLevel(type, params ?? undefined) === 'high' ? 'high' : op.risk_level
  const consequence = approvalConsequence(type, riskLevel, params)
  return consequence === null || consequence === 'books'
}
