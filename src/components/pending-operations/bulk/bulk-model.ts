/**
 * Approving several proposals at once: which proposals may go together, how
 * they are described before the second press, in which order they run, and
 * what the finished run says. One home for both lists that approve in bulk,
 * Att godkänna (/pending) and Godkänn in the Inkorg, so they take the same
 * proposals and say the same things.
 *
 * Pure: no React, no requests. use-bulk-approval.tsx keeps the state and
 * sends; the bulk-commit route re-derives every rule a client could widen.
 */
import type { PendingOperation } from '@/types'
import type { AnswerWarning } from '@/components/common/outcome-toast'
import { registerBookedLedgerOf } from '@/lib/invoices/register-booked-invoice-mode'
import { countBulkResults, type BulkCommitItemResult, type BulkCommitItemStatus } from '@/lib/pending-operations/bulk-commit-run'
import { oldestStagedFirst } from '@/lib/pending-operations/commit-order'
import { skipsDuplicateCheck } from '@/lib/pending-operations/duplicate-skip'
import { oncePerText } from '@/lib/pending-operations/unfinished-warnings'
import { sharedAcknowledgmentGroup, type SharedAcknowledgmentGroup } from '@/lib/pending-operations/shared-acknowledgment'
import type { ApprovalFailure } from '../approval-results'
import { missingFields, periodStatusOf } from '../review-model'
import type { SpotCheckReason } from '../spot-check'
import { labelledType, operationLabel } from '../vocabulary'

type BulkT = (key: string, values?: Record<string, string | number>) => string

/**
 * Whether an operation may join a bulk approval: pending, in an open period,
 * and not high risk unless it belongs to a group one acknowledgment covers
 * (lib/pending-operations/shared-acknowledgment.ts, crm#1489). The bulk
 * dialog asks for that acknowledgment; without it those rows are left out.
 * A proposal that lacks a required field is approved nowhere (the review
 * template's rule, review-model.ts missingFields), so it joins no bulk either.
 * One that skips the check for double booking is approved on its own card,
 * where the person reads what the check warned about.
 */
export function isBulkSelectable(op: PendingOperation): boolean {
  if (op.status !== 'pending') return false
  if (missingFields(op).length > 0) return false
  if (skipsDuplicateCheck(op)) return false
  if (op.risk_level === 'high' && sharedAcknowledgmentGroup(op) == null) return false
  const period = periodStatusOf(op)
  return !(period && period.status !== 'open')
}

/**
 * The grouping key of the bulk dialog and the "all of this type" shortcuts. A
 * registration of an already-booked invoice shares create_invoice's pending
 * type (or, for a supplier invoice, create_supplier_invoice_from_inbox's) but
 * creates no draft and posts nothing (crm#1094), so it gets its own line and
 * its own shortcut instead of being counted with them. A supplier's credit
 * note is counted as one, never as an invoice (labelledType).
 */
export const REGISTER_BOOKED_BULK_KEYS = {
  customer: 'register_booked_invoice',
  supplier: 'register_booked_supplier_invoice',
} as const

export function bulkActionKey(op: PendingOperation): string {
  const ledger = registerBookedLedgerOf(op.operation_type, op.params)
  return ledger ? REGISTER_BOOKED_BULK_KEYS[ledger] : labelledType(op.operation_type, op.params)
}

/** The label of a bulkActionKey: a registration's key names its label (type_<key>). */
export function bulkActionKeyLabel(key: string, t: (key: string) => string): string {
  return (Object.values(REGISTER_BOOKED_BULK_KEYS) as string[]).includes(key) ? t(`type_${key}`) : operationLabel(key, t)
}

/** How many of the operations each bulkActionKey has, in the order the keys first appear. */
export function countByActionKey(ops: readonly PendingOperation[]): Array<[string, number]> {
  const counts = new Map<string, number>()
  for (const op of ops) counts.set(bulkActionKey(op), (counts.get(bulkActionKey(op)) ?? 0) + 1)
  return Array.from(counts.entries())
}

// Terse per-key lines of what a bulk approval does, in the 'pending'
// namespace, phrased to read under "Godkänn N förslag?". The registrations
// of already-booked invoices (bulkActionKey, crm#1094) say that they cannot
// be undone: with the row's sentence, that is what tells a bulk approver.
const BULK_LINE_KEYS: Readonly<Record<string, string>> = {
  create_transaction: 'bulk_line_create_transaction',
  create_customer: 'bulk_line_create_customer',
  create_invoice: 'bulk_line_create_invoice',
  categorize_transaction: 'bulk_line_categorize_transaction',
  match_transaction_invoice: 'bulk_line_match_transaction_invoice',
  attach_document_to_transaction: 'bulk_line_attach_document_to_transaction',
  uncategorize_transaction: 'bulk_line_uncategorize_transaction',
  [REGISTER_BOOKED_BULK_KEYS.customer]: 'bulk_line_register_booked_invoice',
  [REGISTER_BOOKED_BULK_KEYS.supplier]: 'bulk_line_register_booked_supplier_invoice',
}

/** What approving `count` proposals of one bulkActionKey does, as one line. */
export function bulkActionLabel(key: string, count: number, t: BulkT): string {
  const lineKey = BULK_LINE_KEYS[key]
  if (lineKey) return t(lineKey, { count })
  return `${count} × ${operationLabel(key, t)}.`
}

// The shared acknowledgment's title and amount labels per what it covers:
// bank samlingsverifikat (crm#1489), webshop orders (I12), webshop days, or
// more than one of them.
export const SHARED_ACK_LABEL_KEYS = {
  bank: { title: 'shared_ack_title', incoming: 'shared_ack_incoming', outgoing: 'shared_ack_outgoing' },
  webshop: { title: 'shared_ack_title_webshop', incoming: 'shared_ack_orders', outgoing: 'shared_ack_refunds' },
  webshop_day: { title: 'shared_ack_title_webshop_day', incoming: 'shared_ack_orders', outgoing: 'shared_ack_refunds' },
  mixed: { title: 'shared_ack_title_mixed', incoming: 'shared_ack_amount_in', outgoing: 'shared_ack_amount_out' },
} as const

export const SHARED_ACK_LABEL_KIND: Record<SharedAcknowledgmentGroup, keyof typeof SHARED_ACK_LABEL_KEYS> = {
  bulk_book_create_new: 'bank',
  webshop_order_book: 'webshop',
  webshop_day_book: 'webshop_day',
}

/** The spot check's reason line per pick (spot-check.ts), in the 'pending' namespace. */
export const SPOT_CHECK_REASON_KEY: Record<SpotCheckReason, string> = {
  warning: 'spot_reason_warning',
  largest: 'spot_reason_largest',
  raised_risk: 'spot_reason_raised_risk',
  random: 'spot_reason_random',
}

/** Where a bulk approval is pressed: the bulk bar (the selection) or the top bar's approve-all (all that can go together). */
export type BulkOrigin = 'bar' | 'top'

/** The set an open bulk panel belongs to: another set (a new selection, a refetch) closes it. */
export function bulkKeyOf(ops: readonly Pick<PendingOperation, 'id'>[]): string {
  return ops
    .map((op) => op.id)
    .sort()
    .join(',')
}

/**
 * The routine high-risk groups the press on the armed button acknowledges
 * (crm#1489): the panel it answered named their count, dates, totals and
 * accounts. The route re-derives every group.
 */
export function acknowledgedGroupsOf(ops: readonly PendingOperation[]): SharedAcknowledgmentGroup[] {
  return [...new Set(ops.map(sharedAcknowledgmentGroup).filter((g): g is SharedAcknowledgmentGroup => g != null))]
}

/** The ids in the order they are committed: oldest staged first across the request-sized chunks too, whatever the list is sorted by (crm#1815). */
export function bulkCommitOrder(ops: readonly PendingOperation[]): string[] {
  return oldestStagedFirst(
    ops.map((op) => op.id),
    new Map(ops.map((op) => [op.id, op])),
  )
}

// The outcome line of a bulk approval, in this order.
const BULK_SUMMARY_KEYS: ReadonlyArray<[BulkCommitItemStatus, string]> = [
  ['committed', 'bulk_summary_committed'],
  ['running', 'bulk_summary_running'],
  ['failed', 'bulk_summary_failed'],
  ['rejected', 'bulk_summary_rejected'],
  ['unconfirmed', 'bulk_summary_unconfirmed'],
  ['not_started', 'bulk_summary_not_started'],
  ['skipped', 'bulk_summary_skipped'],
]

/** The way on the outcome's toast offers: the invoice drafts to book, or the first proposal left out to review on its own. */
export type BulkOutcomeCta = { kind: 'invoice_drafts' } | { kind: 'review_one'; id: string } | null

export interface BulkOutcome {
  title: string
  description: string
  /** What approvals that went through left to look at, in the server's words. */
  warnings: AnswerWarning[]
  /** What the run left undone, per proposal, as its row says it (approval-results.ts). */
  failures: Array<{ id: string; failure: ApprovalFailure }>
  cta: BulkOutcomeCta
}

/**
 * What a finished bulk approval says, from each proposal's real outcome
 * (lib/pending-operations/bulk-commit-run.ts). `ops` is every proposal the
 * list read, the ones a filter hides included: what was left out of the run
 * on purpose is counted from them.
 */
export function bulkOutcome({
  results,
  ops,
  t,
  invoiceDraftsCtaUseful,
}: {
  results: readonly BulkCommitItemResult[]
  ops: readonly PendingOperation[]
  t: BulkT
  /** Bulk Bokför on /invoices selects drafts only when the company books at issue: elsewhere the drafts CTA is a dead end. */
  invoiceDraftsCtaUseful: boolean
}): BulkOutcome {
  const counts = countBulkResults(results)
  const parts = BULK_SUMMARY_KEYS.filter(([status]) => counts[status] > 0).map(([status, key]) => t(key, { count: counts[status] }))

  // Committed create_invoice ops land as unnumbered DRAFTS: point the
  // user at the draft view where bulk Bokför finishes the job.
  const committedIds = new Set(results.filter((r) => r.status === 'committed').map((r) => r.id))
  const committedInvoiceDrafts = ops.some((op) => committedIds.has(op.id) && bulkActionKey(op) === 'create_invoice')

  // What the bulk approval leaves out on purpose (isBulkSelectable: high
  // risk outside an acknowledged group, a missing field, a closed period, a
  // skipped duplicate check) still waits after it. The note beside the
  // selection is easy to miss, and a person who approved "all" then reads the
  // rows that stay as an approval that did not take: the answer says they
  // wait, and leads to the walk through them one at a time.
  const waitingApart = ops.filter((op) => op.status === 'pending' && !committedIds.has(op.id) && !isBulkSelectable(op))
  const waitingApartLine = waitingApart.length > 0 ? t('bulk_waiting_apart', { count: waitingApart.length }) : null

  // Why a proposal was left undone. The route's own reason (already mapped
  // to the user's words there) wins; the outcomes a lookup found after a
  // lost answer carry none of their own.
  const reasonOf = (r: BulkCommitItemResult): string => {
    if (r.status === 'running') return t('bulk_outcome_running')
    if (r.status === 'unconfirmed') return t('bulk_outcome_unconfirmed')
    if (r.error) return r.error
    switch (r.status) {
      case 'not_started':
        return t('bulk_not_attempted')
      case 'rejected':
        return t('bulk_outcome_closed')
      case 'failed':
        return t('bulk_outcome_unsettled')
      default:
        return t('bulk_outcome_no_reason')
    }
  }

  // What the run left undone says why on its own row, as a refused single
  // approval does, and in the review's bar (crm#1488): the toast only counts.
  // A refusal is the server's sentence; a proposal never tried, or whose
  // answer was lost, can be approved again. One still running settles on the
  // refetch, and one closed leaves the list for Historik with its reason.
  const undone = results.filter((r) => r.status !== 'committed')
  const failures = undone
    .filter((r) => r.status !== 'running' && r.status !== 'rejected')
    .map((r) => ({
      id: r.id,
      failure:
        (r.status === 'failed' || r.status === 'skipped') && r.error
          ? { kind: 'refused' as const, message: r.error }
          : { kind: 'network' as const, message: reasonOf(r) },
    }))

  const draftsHint = committedInvoiceDrafts && invoiceDraftsCtaUseful
  const cta: BulkOutcomeCta = draftsHint
    ? { kind: 'invoice_drafts' }
    : waitingApart.length > 0
      ? { kind: 'review_one', id: waitingApart[0]!.id }
      : null
  const unclearPayslips = results.reduce((sum, r) => sum + (r.unconfirmed_payslips ?? 0), 0)
  return {
    title: undone.length > 0 ? t('bulk_partial_title') : t('bulk_done_title'),
    description: [
      parts.join(', '),
      unclearPayslips > 0 ? t('payslips_unclear_description', { count: unclearPayslips }) : null,
      draftsHint ? t('bulk_invoice_drafts_hint') : null,
      undone.length > 0 ? t('bulk_undone_on_rows') : null,
      waitingApartLine,
    ]
      .filter((line): line is string => Boolean(line))
      .map((line) => line.replace(/\.$/, ''))
      .join('. '),
    warnings: oncePerText(results.flatMap((r) => r.warnings ?? [])),
    failures,
    cta,
  }
}

/** What a bulk rejection's chunks answered, added up. */
export interface BulkRejectSummary {
  rejected: number
  skipped: number
  failed: number
}

/** What a finished bulk rejection says in its toast. */
export function bulkRejectToast(
  summary: BulkRejectSummary | undefined,
  t: BulkT,
): { title: string; description?: string; variant?: 'destructive' | 'default' } {
  if (!summary) return { title: t('bulk_reject_done_title') }
  const parts: string[] = []
  if (summary.rejected > 0) parts.push(t('bulk_summary_rejected', { count: summary.rejected }))
  if (summary.skipped > 0) parts.push(t('bulk_summary_skipped', { count: summary.skipped }))
  if (summary.failed > 0) parts.push(t('bulk_summary_failed', { count: summary.failed }))
  return {
    title: summary.failed > 0 ? t('bulk_reject_done_with_errors') : t('bulk_reject_done_title'),
    description: parts.join(', '),
    variant: summary.failed > 0 ? 'destructive' : 'default',
  }
}
