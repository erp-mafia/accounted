'use client'

import { Fragment, useState, useEffect, useCallback, useId, useRef, useSyncExternalStore, type ComponentProps, type ComponentType } from 'react'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { isInboxMailProposal, isInboxProposal } from '@/lib/pending-operations/inbox-proposal-actor'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useParams, usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Checkbox } from '@/components/ui/checkbox'
import { DataListEmpty, DataListLoading } from '@/components/ui/data-list'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/ui/page-header'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { AnchoredPanel } from '@/components/ui/anchored-panel'
import { Kbd } from '@/components/ui/count-tile'
import { ContextPicker } from '@/components/common/ContextPicker'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { RowSelectCheckbox, HOVER_REVEAL_CLASS, LIST_BLEED_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import {
  SlideOver,
  SlideOverContent,
  SlideOverHeader,
  SlideOverBody,
  SlideOverFooter,
} from '@/components/ui/slide-over'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { cn, formatAmount, formatCurrency, formatDate } from '@/lib/utils'
import { BULK_SEND_FAILURES_NAMED, bulkSendFailureLines } from '@/lib/invoices/bulk-send'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { createClient } from '@/lib/supabase/client'
import { subscribeAsUser } from '@/lib/supabase/realtime-subscribe'
import { refreshWorklistBadges } from '@/lib/hooks/use-worklist-badges'
import { collectPages } from '@/lib/lists/collect-pages'
import { booksInvoicesOnIssue } from '@/lib/bookkeeping/booking-mode'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import {
  ArrowsUpDownIcon,
  ChatBubbleLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  ClipboardDocumentCheckIcon,
  ExclamationTriangleIcon,
  LockClosedIcon,
  SpinnerIcon,
} from '@/components/icons'
import type {
  PendingOperation,
  PendingOperationRejectionCategory,
} from '@/types'
import {
  AccountNamesContext,
  useComplianceWarningText,
} from '@/components/pending-operations/OperationPreview'
import { useAccountNamesSource } from '@/components/pending-operations/use-account-names'
import { ApprovalHoverPreview } from '@/components/pending-operations/ApprovalHoverPreview'
import { SigningStep, signingUrlOf } from '@/components/pending-operations/SigningStep'
import { SalaryPayeeList, stagedSalaryPayees } from '@/components/salary/SalaryPayeeList'
import {
  complianceWarningOf,
  operationLabel,
  registerBookedInvoiceBulkLine,
  registerBookedSupplierInvoiceBulkLine,
  approvesInReview,
  rowConsentSentence,
  singleActionWarning,
  REJECTION_CATEGORY_LABELS,
  rejectionCategoryLabel,
} from '@/components/pending-operations/vocabulary'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { pickSpotCheck, SPOT_CHECK_SIZE, type SpotCheckReason } from '@/components/pending-operations/spot-check'
import {
  ProposalReviewDrawerBody,
  REVIEW_DRAWER_CLASS,
  REVIEW_DRAWER_WIDE_CLASS,
  ReviewActionButtons,
  ReviewRejectChips,
  ReviewFinalChip,
  ReviewWalk,
  ReviewWalkLoading,
  drawerSetsUnderlagBeside,
  useIrreversiblePrimary,
  useReviewGate,
  type RejectFeedback,
  type ReviewPrimary,
} from '@/components/pending-operations/ProposalReview'
import { headlineAmount, isAutoExpired, missingFields, stepAfterLeaving, stepPosition } from '@/components/pending-operations/review-model'
import { ProposalNumber, proposalNumberLabel } from '@/components/pending-operations/ProposalNumber'
import { factLabelText } from '@/components/pending-operations/preview-parts'
import {
  NO_APPROVAL_RESULTS,
  clearFailure,
  failedIds,
  failureKindOf,
  failureOf,
  parseStoredResults,
  recordFailure,
  recordFailures,
  type ApprovalFailure,
  type ApprovalResults,
} from '@/components/pending-operations/approval-results'
import { describeRetrievedSkills } from '@/lib/agent-skills/retrieved-skills'
import { useAttribution, type ActorRef } from '@/lib/attribution/use-attribution'
import type { AttributionOptions } from '@/lib/attribution/format-actor'
import {
  chunkIds,
  sharedAcknowledgmentGroup,
  summarizeSharedAcknowledgment,
  type SharedAcknowledgmentGroup,
} from '@/lib/pending-operations/shared-acknowledgment'
import { oldestStagedFirst } from '@/lib/pending-operations/commit-order'
import { SECOND_PRESS_HELD, SECOND_PRESS_IDLE, pressSecond, type SecondPressState } from '@/lib/pending-operations/second-press'
import { cannotBeUndone } from '@/lib/pending-operations/risk-tiers'
import {
  countBulkResults,
  runBulkCommit,
  type BulkCommitItemResult,
  type BulkCommitItemStatus,
} from '@/lib/pending-operations/bulk-commit-run'
import { closedByRefusalReason, readApprovalRefusal, type ApprovalRefusal } from '@/lib/pending-operations/approval-refusal'
import { fixableRefusalFor } from '@/lib/pending-operations/fixable-refusals'
import VoucherWarningsDialog from '@/components/bookkeeping/VoucherWarningsDialog'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { registerBookedLedgerOf } from '@/lib/invoices/register-booked-invoice-mode'
import { COLLECTIONS_BATCH_TYPE } from '@/lib/collections/batch'
import { BATCH_REVIEW_QUERY, batchRowKey, runItems, wantsBatchReview } from '@/lib/collections/batch-dialog'
import { capitalizeFirst } from '@/components/collections/collections-client'
import type { ReminderBatchDialog as ReminderBatchDialogType } from '@/components/reminders/ReminderBatchDialog'
import { REMINDER_BATCH_TYPE } from '@/lib/reminders/batch'
import { reminderRunItems, wantsReminderBatchReview } from '@/lib/reminders/batch-dialog'
import { dailyBatchTypeOf, pendingDailyBatchTypeOf, type DailyBatchType } from '@/lib/pending-operations/daily-batches'
import { HANDLED_ELSEWHERE_REASON, HANDLED_ELSEWHERE_TEXT, handledElsewhereReason, isHandledElsewhere } from '@/lib/pending-operations/handled-elsewhere'
import { AVTAL_ACCEPTED_PREFIX, KONTROLL_WARNINGS_CONFIRMED } from '@/lib/bokslut/arsredovisning/bolagsverket-filing-types'
import { matchedRuleId, walkDecisionOf, walkStreak } from '@/lib/pending-operations/walk-streak'
import {
  readWalkDecisions,
  serverWalkDecisions,
  storeWalkDecision,
  subscribeWalkDecisions,
} from '@/components/pending-operations/walk-decisions-store'
import DuplicateBookingDialog from '@/components/transactions/DuplicateBookingDialog'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'

// Terse per-type labels used in the bulk confirmation dialog list. Phrased so
// they read naturally under the heading "Genom att bekräfta utförs följande:".
const bulkActionDescriptions: Record<string, (count: number) => string> = {
  create_transaction: (n) =>
    n === 1 ? 'En transaktion skapas.' : `${n} transaktioner skapas.`,
  create_customer: (n) => (n === 1 ? 'En ny kund skapas.' : `${n} nya kunder skapas.`),
  create_invoice: (n) =>
    n === 1 ? 'Ett fakturautkast skapas (skickas inte).' : `${n} fakturautkast skapas (skickas inte).`,
  // Registrations of already-booked invoices (bulkActionKey).
  register_booked_invoice: registerBookedInvoiceBulkLine,
  register_booked_supplier_invoice: registerBookedSupplierInvoiceBulkLine,
  categorize_transaction: (n) =>
    n === 1 ? 'En transaktion kategoriseras och bokförs.' : `${n} transaktioner kategoriseras och bokförs.`,
  match_transaction_invoice: (n) =>
    n === 1 ? 'En transaktion matchas mot en faktura.' : `${n} transaktioner matchas mot fakturor.`,
  attach_document_to_transaction: (n) =>
    n === 1 ? 'Ett dokument bifogas en transaktion.' : `${n} dokument bifogas transaktioner.`,
  uncategorize_transaction: (n) =>
    n === 1 ? 'En kategorisering tas bort.' : `${n} kategoriseringar tas bort.`,
}

/**
 * The grouping key of the bulk dialog and the "all of this type" shortcuts. A
 * registration of an already-booked invoice shares create_invoice's pending
 * type (or, for a supplier invoice, create_supplier_invoice_from_inbox's) but
 * creates no draft and posts nothing (crm#1094), so it gets its own line and
 * its own shortcut instead of being counted with them.
 */
const REGISTER_BOOKED_BULK_KEYS = {
  customer: 'register_booked_invoice',
  supplier: 'register_booked_supplier_invoice',
} as const

// What the person fixes, per refusal code of lib/pending-operations/
// fixable-refusals.ts (the list of codes lives there; the words live here).
// The toast says the refusal's own sentence (it names the numbers) unless
// noteInToast: Skatteverket's "Sessionen har gått ut. Logga in med BankID
// igen." names neither Skatteverket nor where to log in, the unfinished
// SIE import's registry sentence ends "Försök sedan igen.", where here the
// way on is approving the same proposal again, and NO_OPEN_PERIOD_FOR_DATE's
// registry sentence speaks of "det valda datumet", where for a salary
// booking no date was chosen: it is the run's utbetalningsdag.
const FIXABLE_REFUSAL_COPY: Record<string, { note: string; link: string; noteInToast?: boolean }> = {
  NO_OPEN_PERIOD_FOR_DATE: { note: 'refusal_fix_salary_fiscal_year', link: 'refusal_fix_fiscal_years_link', noteInToast: true },
  SKATTEVERKET_NOT_CONNECTED: { note: 'refusal_fix_skatteverket', link: 'refusal_fix_skatteverket_link', noteInToast: true },
  INVOICE_NUMBER_SERIES_BEHIND: { note: 'refusal_fix_invoice_series', link: 'refusal_fix_invoicing_link' },
  INVOICE_SEND_PAYMENT_ACCOUNT_MISSING: { note: 'refusal_fix_payment_details', link: 'refusal_fix_invoicing_link' },
  INVOICE_SEND_VAT_NUMBER_MISSING: { note: 'refusal_fix_vat_number', link: 'refusal_fix_tax_link' },
  SIE_IMPORT_UNFINISHED: { note: 'refusal_fix_sie_import', link: 'refusal_fix_sie_import_link', noteInToast: true },
  SIE_IMPORT_PERIOD_LOCKED: { note: 'refusal_fix_sie_locked', link: 'refusal_fix_bookkeeping_link' },
  CASH_ACCOUNT_DISABLED_PAYEE: { note: 'refusal_fix_disabled_payee', link: 'refusal_fix_bookkeeping_link' },
  ARSREDOVISNING_FILING_PERSONNUMMER_MISSING: { note: 'refusal_fix_filing_personnummer', link: 'refusal_fix_security_link', noteInToast: true },
  ARSREDOVISNING_FILING_NOT_CERTIFICATE_SIGNER: { note: 'refusal_fix_filing_signer', link: 'refusal_fix_security_link' },
}

function bulkActionKey(op: PendingOperation): string {
  const ledger = registerBookedLedgerOf(op.operation_type, op.params)
  return ledger ? REGISTER_BOOKED_BULK_KEYS[ledger] : op.operation_type
}

/**
 * Reads the chart again after approvals that may have added accounts to it,
 * so a proposal still waiting no longer says it adds one that is there.
 */
function refreshChartAfter(approved: readonly PendingOperation[]): void {
  if (approved.some((op) => Array.isArray(op.preview_data?.will_activate_accounts))) void invalidateReferenceData('ref:accounts')
}

/** The label of a bulkActionKey: a registration's key names its label (type_<key>). */
function bulkActionKeyLabel(key: string, t: (key: string) => string): string {
  return (Object.values(REGISTER_BOOKED_BULK_KEYS) as string[]).includes(key) ? t(`type_${key}`) : operationLabel(key, t)
}

/** How many of the operations each bulkActionKey has, in the order the keys first appear. */
function countByActionKey(ops: PendingOperation[]): Array<[string, number]> {
  const counts = new Map<string, number>()
  for (const op of ops) counts.set(bulkActionKey(op), (counts.get(bulkActionKey(op)) ?? 0) + 1)
  return Array.from(counts.entries())
}

function bulkActionLabel(operationType: string, count: number, t: (key: string) => string): string {
  const fn = bulkActionDescriptions[operationType]
  if (fn) return fn(count)
  return `${count} × ${operationLabel(operationType, t)}.`
}

// The daily batches (lib/pending-operations/daily-batches) on a pending row:
// what its approve button says (it opens the batch's review dialog, it does
// not approve).
const DAILY_BATCH_REVIEW_LABEL_KEY: Record<DailyBatchType, string> = {
  collections_daily_batch: 'review_collections_batch',
  reminder_daily_batch: 'review_reminder_batch',
}
// The two review dialogs open on a click ("Granska"): loaded then, not with the list.
const HandoverBatchDialog = dynamic(() => import('@/components/collections/HandoverBatchDialog').then((m) => m.HandoverBatchDialog))
const ReminderBatchDialog = dynamic(() => import('@/components/reminders/ReminderBatchDialog').then((m) => m.ReminderBatchDialog))
const DAILY_BATCH_DIALOG: Record<DailyBatchType, ComponentType<ComponentProps<typeof ReminderBatchDialogType>>> = {
  collections_daily_batch: HandoverBatchDialog,
  reminder_daily_batch: ReminderBatchDialog,
}

// The lock that stops a waiting proposal's approval, attached to
// preview_data by the list route when the date the approval posts on is
// locked now (StagedPeriodLock, lib/pending-operations/period-lock.ts). Read
// on every list load, never stored: unlocking makes the proposal approvable.
interface PeriodStatusShape {
  period_id: string | null
  status: 'open' | 'locked' | 'closed'
  /** The company lock date ("låst t.o.m."); null when the year's own lock or closing stops it. */
  lock_date: string | null
  /** The date the approval would post on. */
  date: string | null
}

function getPeriodStatus(op: PendingOperation): PeriodStatusShape | null {
  const raw = (op.preview_data as Record<string, unknown>)?.period_status
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const status = obj.status
  if (status !== 'open' && status !== 'locked' && status !== 'closed') return null
  return {
    period_id: typeof obj.period_id === 'string' ? obj.period_id : null,
    status,
    lock_date: typeof obj.lock_date === 'string' ? obj.lock_date : null,
    date: typeof obj.date === 'string' ? obj.date : null,
  }
}

/** Why a proposal in a locked or closed period cannot be approved, as its row's one line. */
function periodLockRowText(
  period: PeriodStatusShape,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  if (period.status === 'closed') return t('period_row_closed')
  return period.lock_date ? t('period_row_locked_through', { date: formatDate(period.lock_date) }) : t('period_row_locked')
}

/**
 * Whether an operation may join a bulk approval: pending, in an open period,
 * and not high risk unless it belongs to a group one acknowledgment covers
 * (lib/pending-operations/shared-acknowledgment.ts, crm#1489). The bulk
 * dialog asks for that acknowledgment; without it those rows are left out.
 * A proposal that lacks a required field is approved nowhere (the review
 * template's rule, review-model.ts missingFields), so it joins no bulk either.
 */
function isBulkSelectable(op: PendingOperation): boolean {
  if (op.status !== 'pending') return false
  if (missingFields(op).length > 0) return false
  if (op.risk_level === 'high' && sharedAcknowledgmentGroup(op) == null) return false
  const period = getPeriodStatus(op)
  return !(period && period.status !== 'open')
}

// The shared acknowledgment's title and amount labels per what it covers:
// bank samlingsverifikat (crm#1489), webshop orders (I12), webshop days, or
// more than one of them.
const SHARED_ACK_LABEL_KEYS = {
  bank: { title: 'shared_ack_title', incoming: 'shared_ack_incoming', outgoing: 'shared_ack_outgoing' },
  webshop: { title: 'shared_ack_title_webshop', incoming: 'shared_ack_orders', outgoing: 'shared_ack_refunds' },
  webshop_day: { title: 'shared_ack_title_webshop_day', incoming: 'shared_ack_orders', outgoing: 'shared_ack_refunds' },
  mixed: { title: 'shared_ack_title_mixed', incoming: 'shared_ack_amount_in', outgoing: 'shared_ack_amount_out' },
} as const

const SHARED_ACK_LABEL_KIND: Record<SharedAcknowledgmentGroup, keyof typeof SHARED_ACK_LABEL_KEYS> = {
  bulk_book_create_new: 'bank',
  webshop_order_book: 'webshop',
  webshop_day_book: 'webshop_day',
}

/** Where a bulk approval is pressed: the bulk bar (the selection) or the top bar's approve-all (all that can go together). */
type BulkOrigin = 'bar' | 'top'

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

const SORT_ORDER_STORAGE_KEY = 'pending.sortOrder'
const APPROVAL_RESULTS_STORAGE_KEY = 'pending.approvalResults'
const SHOW_PROPOSAL_EVENT = 'pending:show-proposal'
// Operations per page of a status stream, and the most the list API returns
// per request (PendingOperationsQuerySchema).
const LIST_PAGE_SIZE = 50
const PENDING_API_MAX_LIMIT = 100

/**
 * Human origin line for a staged operation. Many reviewers never used the AI
 * chat themselves (a colleague or consultant did), so the raw actor_label is
 * not enough context: name the agent and the person it worked for ("Claude
 * åt Jonas Ek", lib/attribution), never the credential it came through.
 * A connector arrives as actor_type='mcp_oauth' (api_key on rows staged before
 * 2026-11-01) with its client's label; op.user_id is the person (a service
 * account's sponsor, whoever chatted).
 */
function originLabel(
  op: PendingOperation,
  t: (key: string, values?: Record<string, string>) => string,
  attribute: (actor: ActorRef, options?: AttributionOptions) => string,
): string | null {
  switch (op.actor_type) {
    case 'agent_chat':
    case 'mcp_oauth':
    case 'api_key':
    case 'service_account':
      return t('origin_agent', {
        who: attribute({ actorType: op.actor_type, actorLabel: op.actor_label, userId: op.user_id }, { inline: true }),
      })
    case 'cron':
      return t('origin_cron')
    // A suggestion a detector staged on its own (lib/suggestions), or the
    // inbox's ready proposal from its reading of the document or from a mailed
    // SIE file.
    case 'system':
      if (isInboxMailProposal(op)) return t('origin_inbox_mail')
      return isInboxProposal(op) ? t('origin_inbox_reading') : t('origin_system')
    default:
      return null
  }
}

/**
 * failed_partial rows (issue #842): the executor posted an irreversible
 * voucher/credit note and then failed a later step. The dispatcher persisted
 * the ids of what WAS posted in result_data.posted_ids; render them so the
 * reviewer can locate the orphaned entity.
 */
function failedPartialPostedIds(op: PendingOperation): string | null {
  const rd = op.result_data as { posted_ids?: Record<string, string> } | null
  const entries = Object.entries(rd?.posted_ids ?? {})
  if (entries.length === 0) return null
  return entries.map(([key, value]) => `${key}: ${value}`).join(', ')
}

/**
 * What a failed_partial row says. A batch of reconciliation links that the
 * stuck-approval sweep closed part way (lib/pending-operations/
 * recover-stuck-committing.ts) booked nothing: it says how many of its pairs
 * stand linked, not that a posting was made.
 */
function failedPartialText(op: PendingOperation, t: (key: string, values?: Record<string, number>) => string): string {
  const recovery = (op.result_data as { recovery?: Record<string, unknown> } | null)?.recovery
  const linked = recovery?.linked_pair_count
  const total = recovery?.pair_count
  return recovery?.evidence === 'reconciliation_pairs_partly_linked' && typeof linked === 'number' && typeof total === 'number'
    ? t('failed_partial_links_detail', { linked, total })
    : t('failed_partial_detail')
}

/**
 * What an 'unknown' row says. The stuck-approval sweep names the verifikat
 * posted while the approval ran that carry what the voucher was staged with:
 * the person checks those before anything is staged again.
 */
function unknownText(op: PendingOperation, t: (key: string, values?: Record<string, string>) => string): string {
  const posted = (op.result_data as { recovery?: { verifikat_posted_meanwhile?: Array<{ voucher: string; matches?: boolean }> } } | null)
    ?.recovery?.verifikat_posted_meanwhile
  const vouchers = (posted ?? []).filter((entry) => entry.matches).map((entry) => entry.voucher)
  return vouchers.length > 0 ? t('unknown_voucher_detail', { vouchers: vouchers.join(', ') }) : t('unknown_detail')
}

function formatRelativeTime(dateStr: string, t: (key: string, values?: Record<string, number>) => string): string {
  const now = new Date()
  const date = new Date(dateStr)
  const diffMs = now.getTime() - date.getTime()
  const diffMin = Math.floor(diffMs / 60000)

  if (diffMin < 1) return t('time_just_now')
  if (diffMin < 60) return t('time_minutes_ago', { count: diffMin })
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return t('time_hours_ago', { count: diffHours })
  return t('time_days_ago', { count: Math.floor(diffHours / 24) })
}

/**
 * Account number -> account name, for the proposal previews.
 *
 * A preview line showed the account number next to the line's own description,
 * so "5890 Utlägg Norwegian" hid the fact that 5890 is Övriga resekostnader.
 * The number alone is not readable and the description is not the account, so
 * approving meant trusting a label that never named what was being debited.
 *
 * Owned by the page rather than a module-level cache: the map is per company,
 * and a cache that outlives the page would keep serving one company's account
 * names after a switch. A failed fetch leaves the map empty, which shows the
 * bare number rather than a wrong name, and retries on the next mount.
 */

/**
 * Inline period-lock banner. Renders when the date the approval would post
 * on is locked or closed: the server's commit-time trigger will reject it, so
 * we tell the approver up front rather than letting them click and see the
 * proposal closed by the refusal. The help names where that lock is lifted:
 * the company lock date under Inställningar, Bokföring; a year's own lock
 * under Inställningar, Räkenskapsår; a closed year nowhere.
 */
function PeriodLockBanner({ period }: { period: PeriodStatusShape }) {
  const t = useTranslations('pending')
  const lockedThrough = period.lock_date ? formatDate(period.lock_date) : null
  const help =
    period.status === 'closed'
      ? t('period_closed_help')
      : lockedThrough && period.date
        ? t('period_locked_through_help', { date: formatDate(period.date) })
        : t('period_locked_help')
  return (
    <div className="flex items-start gap-2 text-[13px]" role="note">
      <LockClosedIcon className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-strong">
          {period.status === 'closed'
            ? t('period_closed_title')
            : lockedThrough
              ? t('period_locked_through', { date: lockedThrough })
              : t('period_locked_title')}
        </p>
        <p className="text-xs text-muted-foreground">{help}</p>
      </div>
    </div>
  )
}

/**
 * The amount a proposal names, in the list's amount column: plain figures as
 * in every list row (no "kr"), another currency with its code. An empty cell
 * of the same width where it names none, so the columns stay in line.
 */
function RowAmount({ op }: { op: PendingOperation }) {
  const amount = headlineAmount(op)
  return (
    <span className="w-28 shrink-0 whitespace-nowrap text-right text-[13px] tabular-nums text-strong max-sm:w-auto" data-ph-mask="">
      {amount
        ? amount.currency && !isLedgerCurrency(amount.currency)
          ? formatCurrency(amount.value, amount.currency)
          : formatAmount(amount.value)
        : null}
    </span>
  )
}

/**
 * A staged title as the list reads it, in the viewer's language: its leading
 * type ("Manuell verifikation:") and the part that identifies the item. A
 * title with no such prefix is all name. `full` is the whole title.
 */
function splitRowTitle(title: string): { type: string | null; name: string; full: string } {
  const cut = title.indexOf(': ')
  return cut > 0 && cut <= 30 && cut + 2 < title.length
    ? { type: title.slice(0, cut + 1), name: title.slice(cut + 2), full: title }
    : { type: null, name: title, full: title }
}

type SourceFilter = 'all' | 'agent' | 'final'

// Concept scene 11: two views. Historik merges committed + rejected,
// distinguished per row by a status chip.
type ViewTab = 'pending' | 'history'

// The spot check before "Godkänn alla" (Att göra V8): /pending?vy=stickprov.
const SPOT_CHECK_QUERY = 'vy'
const SPOT_CHECK_VALUE = 'stickprov'
const SPOT_CHECK_REASON_KEY: Record<SpotCheckReason, string> = {
  warning: 'spot_reason_warning',
  largest: 'spot_reason_largest',
  raised_risk: 'spot_reason_raised_risk',
  random: 'spot_reason_random',
}

/** The calendar day a proposal was staged (its run), yyyy-MM-dd in local time. */
function stagedDay(op: PendingOperation): string {
  const d = new Date(op.created_at)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export default function PendingOperationsPage() {
  const t = useTranslations('pending')
  // A proposal's title in the viewer's language (lib/pending-operations/staged-title.ts).
  const proposalTitle = useProposalTitle()
  const tCollections = useTranslations('collections')
  const tReminders = useTranslations('reminders')
  const tSkills = useTranslations('skills_registry')
  const tCommon = useTranslations('common')
  const tSigning = useTranslations('skv_signing')
  // A read-only member reads the queue; every approve and reject control is locked.
  const { canWrite, lockedTitle } = useViewerLock()
  const { format: attribute } = useAttribution()
  const complianceWarningText = useComplianceWarningText()
  const router = useRouter()
  const accountNames = useAccountNamesSource()
  const [operations, setOperations] = useState<PendingOperation[]>([])
  const [isLoading, setIsLoading] = useState(true)
  // The last fetch failed: 'initial' when no rows of this tab are on screen
  // (the list says so in their place), 'refresh' when this tab's rows stay
  // and one line above them says the refresh failed.
  const [loadError, setLoadError] = useState<'initial' | 'refresh' | null>(null)
  const [activeTab, setActiveTab] = useState<ViewTab>('pending')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  // Queue order. Newest first by default; a bokslut batch is approved oldest
  // first, so the choice is remembered per browser.
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc')
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(SORT_ORDER_STORAGE_KEY)
      if (stored === 'asc' || stored === 'desc') setSortOrder(stored)
    } catch {
      // Storage blocked: keep the default.
    }
  }, [])
  const toggleSortOrder = () => {
    setSortOrder((prev) => {
      const next = prev === 'desc' ? 'asc' : 'desc'
      try {
        window.localStorage.setItem(SORT_ORDER_STORAGE_KEY, next)
      } catch {
        // Storage blocked: the toggle still applies for this session.
      }
      return next
    })
  }
  const [conversationFilter, setConversationFilter] = useState<string | null>(null)
  const [pendingCount, setPendingCount] = useState<number | null>(null)
  // The spot check (Rutin, Att göra V8): "Godkänn N förslag" first shows a few
  // of them to look at, with the approval of all in the top bar above them.
  const [spotCheck, setSpotCheckState] = useState(false)
  const setSpotCheck = (on: boolean) => {
    setSpotCheckState(on)
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (on) url.searchParams.set(SPOT_CHECK_QUERY, SPOT_CHECK_VALUE)
    else url.searchParams.delete(SPOT_CHECK_QUERY)
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}`)
  }
  // Detail slide-over (convention 13): id rather than the row object, so the
  // panel tracks realtime refetches and closes itself when the op leaves the
  // current list (approved elsewhere, tab switch, filter change).
  const [detailOpId, setDetailOpId] = useState<string | null>(null)
  // The full-page review of one proposal (/pending/[id]): this same page,
  // walking the queue one proposal at a time on the review template. The
  // step is state, mirrored into the address with replaceState: a route
  // change would remount the page and drop the approvals still in its queue.
  const routeParams = useParams<{ id?: string }>()
  const reviewMode = typeof routeParams?.id === 'string'
  const [reviewId, setReviewId] = useState<string | null>(routeParams?.id ?? null)
  // The linked proposal is not waiting any more (approved or rejected elsewhere).
  const [reviewGone, setReviewGone] = useState(false)
  // The queue's order while the proposal on screen was still in it: where
  // the walk goes once it leaves.
  const reviewOrderRef = useRef<string[]>([])
  // The address follows the step. replaceState with no state of its own is
  // the call the router listens to (handing back history.state, which
  // carries the router's own marks, is taken for one of its own calls and
  // ignored): otherwise the next router.refresh() puts back the address of
  // the proposal that was just resolved. An effect on the path, so a refresh
  // already under way when the step moved cannot leave the old address.
  const pathname = usePathname()
  useEffect(() => {
    if (!reviewMode || !reviewId || typeof window === 'undefined') return
    const wanted = `/pending/${reviewId}`
    if (pathname !== wanted) window.history.replaceState(null, '', `${wanted}${window.location.search}`)
  }, [reviewMode, reviewId, pathname])
  // Approvals given but not yet answered. The row leaves the list on the
  // click and the approvals run one at a time in click order, so the next
  // row's Godkänn answers at once instead of waiting on this one (one shared
  // in-flight flag used to disable every row's button meanwhile, and the
  // clicks on it went nowhere). A refused approval brings its row back.
  const [approvingIds, setApprovingIds] = useState<ReadonlySet<string>>(new Set())
  const approvalChain = useRef<Promise<void>>(Promise.resolve())
  const approvalsLeft = useRef(0)
  // Approvals the booking's duplicate guard stopped: the proposal is still
  // pending, and the person answers the possible duplicate here (match it,
  // book anyway, or leave it). One dialog at a time, in the order they came.
  const [duplicatePrompts, setDuplicatePrompts] = useState<
    Array<{ op: PendingOperation; candidate: BookedDuplicateCandidate }>
  >([])
  // Radix' onCheckedChange carries no mouse event: the preceding click records
  // whether shift was held, for range selection.
  const shiftHeld = useRef(false)
  const [isBulkCommitting, setIsBulkCommitting] = useState(false)
  // The button the running bulk approval was pressed on: it shows the progress.
  const [bulkRunFrom, setBulkRunFrom] = useState<BulkOrigin | null>(null)
  // Proposals with an outcome so far in a running bulk approval.
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null)
  // The panel a bulk decision opens on the spot (AnchoredPanel), never a
  // dialog: an approval armed by its first press, with what it does beside
  // the button, or the reasons of a rejection. It belongs to the proposals it
  // was opened for (`key`): another selection, or a refetch that changes
  // them, closes it, so the second press never approves what it did not show.
  const [bulkPanel, setBulkPanel] = useState<
    | { kind: 'approve'; from: BulkOrigin; key: string; press: SecondPressState }
    | { kind: 'reject'; from: 'bar'; key: string }
    | null
  >(null)
  const bulkBarRef = useRef<HTMLDivElement>(null)
  const topApproveRef = useRef<HTMLButtonElement>(null)
  const bulkPanelTitleId = useId()
  // Reject dialog state: separate from the generic destructive-confirm so we
  // can ask for a category + free-text reason that feeds back to the agent.
  // A daily batch row uses it; one proposal is rejected in the drawer's
  // footer, a selection in the panel over the bulk bar.
  const [rejectTarget, setRejectTarget] = useState<PendingOperation | null>(null)
  const [rejectPreset, setRejectPreset] = useState<PendingOperationRejectionCategory | null>(null)
  // The reasons, open in the drawer's footer for the proposal it shows.
  const [drawerReject, setDrawerReject] = useState<{ opId: string; preset: PendingOperationRejectionCategory | null } | null>(null)
  // The daily batches (the collections run, the reminders) are reviewed in
  // their own dialog (items to untick, the ones left out, what was sent),
  // never through the generic approval card. Att göra links here with
  // ?review=<type> to open one.
  const [batchReview, setBatchReview] = useState<{ id: string; type: DailyBatchType } | null>(null)
  const batchReviewRequested = useRef<DailyBatchType | null>(null)
  const [isRejecting, setIsRejecting] = useState(false)
  // An approved Skatteverket filing is locked there, not filed: its BankID
  // signing link opens in a dialog right after the approval (crm#1478).
  const [signingPrompt, setSigningPrompt] = useState<{ title: string; url: string } | null>(null)
  // An approval refused for something the person fixes around the proposal:
  // the proposal is still pending. The row says what to fix (by refusal
  // code) until the approval goes through; a create_voucher refused for its
  // booking-time warnings shows them for the person to confirm.
  const [fixNotes, setFixNotes] = useState<Record<string, string>>({})
  // Approvals that did not go through, per proposal (approval-results.ts):
  // the proposal still waits, and its row, its place in the queue and the
  // review's bar say what the server answered. It is said once to a screen
  // reader by the toast (a live region that names the proposal and the
  // sentence), which lives outside this page and so outlasts its remounts.
  const [approvalResults, setApprovalResults] = useState<ApprovalResults>(NO_APPROVAL_RESULTS)
  // Kept for the tab: the list and the review are two mounts of this page,
  // and a refusal must still be on its proposal after going from one to the other.
  useEffect(() => {
    try {
      const kept = parseStoredResults(window.sessionStorage.getItem(APPROVAL_RESULTS_STORAGE_KEY))
      if (Object.keys(kept).length > 0) setApprovalResults((prev) => ({ ...kept, ...prev }))
    } catch {
      // Storage blocked: the record lives for this mount only.
    }
  }, [])
  const approvalResultsRead = useRef(false)
  useEffect(() => {
    // Not on the first pass: it would write the empty start over what the tab kept.
    if (!approvalResultsRead.current) {
      approvalResultsRead.current = true
      return
    }
    try {
      window.sessionStorage.setItem(APPROVAL_RESULTS_STORAGE_KEY, JSON.stringify(approvalResults))
    } catch {
      // Storage blocked.
    }
  }, [approvalResults])
  function noteFailure(op: Pick<PendingOperation, 'id' | 'title'>, failure: ApprovalFailure) {
    setApprovalResults((prev) => recordFailure(prev, op.id, failure))
  }
  // The toast's way to the proposal: the walk steps to it, the list opens the
  // walk on it. Asked for through an event, not a closure: the walk's step to
  // the next proposal can remount this page while the toast is still up, and
  // the toast must reach the page that is mounted when it is pressed.
  useEffect(() => {
    const onShow = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      if (typeof id !== 'string') return
      if (reviewMode) {
        setReviewGone(false)
        setReviewId(id)
      } else {
        router.push(`/pending/${id}`)
      }
    }
    window.addEventListener(SHOW_PROPOSAL_EVENT, onShow)
    return () => window.removeEventListener(SHOW_PROPOSAL_EVENT, onShow)
  }, [reviewMode, router])
  const showInWalk = (id: string) => window.dispatchEvent(new CustomEvent(SHOW_PROPOSAL_EVENT, { detail: id }))
  // One dialog at a time, in the order the approvals answered: the queue can
  // bring a second one while the first is being read.
  const [voucherConfirms, setVoucherConfirms] = useState<Array<{ op: PendingOperation; warnings: VoucherWarning[] }>>([])
  // A salary run's bank payments where the pay may already have left
  // (SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED): the person answers here,
  // never the agent that staged it, and the approval goes again with the
  // answer. One prompt at a time, in the order the approvals answered.
  const [unpaidPayConfirms, setUnpaidPayConfirms] = useState<PendingOperation[]>([])
  const [unpaidPayChecked, setUnpaidPayChecked] = useState(false)
  // Filing the årsredovisning with Bolagsverket (file_arsredovisning): the
  // terms Bolagsverket asks the person filing to accept, and the warnings of
  // its kontroll. Only the person approving answers them, here; the approval
  // goes again with the answer. One prompt at a time.
  const [filingTerms, setFilingTerms] = useState<Array<{ op: PendingOperation; text: string; changed: string }>>([])
  const [filingTermsChecked, setFilingTermsChecked] = useState(false)
  const [filingWarnings, setFilingWarnings] = useState<Array<{ op: PendingOperation; utfall: Array<{ kod: string; text: string; typ: string }> }>>([])
  const [filingWarningsChecked, setFilingWarningsChecked] = useState(false)
  const { toast } = useToast()
  // Whether the "Bokför utkasten" toast CTA leads anywhere: bulk Bokför on
  // /invoices only selects drafts when the company books at issue. Under
  // kontantmetoden or deferred booking (#967) the CTA would be a dead end,
  // so it stays suppressed (false until settings load: suppressing is the
  // safe direction, the neutral hint sentence still shows).
  // Derived from the session-cached settings row (lib/reference-data); false
  // until the row is available, suppressing being the safe direction.
  const { settings: companySettings } = useCompanySettings()
  const companyId = useCompanyOptional()?.company?.id ?? null
  const invoiceDraftsCtaUseful = companySettings ? booksInvoicesOnIssue(companySettings) : false
  // What the person approved and rejected, newest last, for this company:
  // the walk's streak reads it (lib/pending-operations/walk-streak.ts). In
  // memory for the tab only (walk-decisions-store.ts), shared by every mount.
  const walkDecisions = useSyncExternalStore(
    subscribeWalkDecisions,
    () => readWalkDecisions(companyId),
    serverWalkDecisions,
  )
  function recordWalkDecision(op: PendingOperation, approved: boolean) {
    const decision = walkDecisionOf(op, approved)
    if (!decision || !companyId) return
    storeWalkDecision(companyId, decision)
  }
  // The rule of a counterparty whose run is long enough to name it, by the
  // run's key (null when none matched), found once per counterparty.
  const [streakRules, setStreakRules] = useState<Readonly<Record<string, string | null>>>({})

  // Read ?conversation= once on mount so deep-links from the agent context
  // strip filter the list automatically.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    const conv = url.searchParams.get('conversation')
    if (conv) setConversationFilter(conv)
    if (url.searchParams.get(SPOT_CHECK_QUERY) === SPOT_CHECK_VALUE) setSpotCheckState(true)
    const review = wantsBatchReview(url.search)
      ? COLLECTIONS_BATCH_TYPE
      : wantsReminderBatchReview(url.search)
        ? REMINDER_BATCH_TYPE
        : null
    if (review) {
      batchReviewRequested.current = review
      // Once: a reload or the back button should not reopen the dialog.
      url.searchParams.delete(BATCH_REVIEW_QUERY)
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}`)
    }
  }, [])

  // Which tab the rows in `operations` belong to, and whether anything is on
  // screen: lets refetches decide between the first-load takeover and a
  // background reconcile without making row state a useCallback dependency
  // (which would re-subscribe the realtime channel on every data change).
  const loadedTabRef = useRef<ViewTab | null>(null)
  const hasRowsRef = useRef(false)
  // The rows as they are now, for an approval that answers after the list
  // has moved on (the queue outlives the render that started it).
  const operationsRef = useRef<PendingOperation[]>([])
  useEffect(() => {
    hasRowsRef.current = operations.length > 0
    operationsRef.current = operations
  }, [operations])
  // Background reconcile in flight: drives the quiet toolbar cue.
  const [isRefreshing, setIsRefreshing] = useState(false)
  // Monotonic request sequence: a fetch kicked off for a previous tab (or an
  // older realtime echo) can resolve after the current one. Only the latest
  // request may touch rows, counts, refs, toasts, or loading cues; stale
  // responses bail out and leave the newer request's state alone.
  const fetchSequenceRef = useRef(0)

  // Rows loaded per status stream. "Ladda fler" grows it; a refetch (an
  // approval, a realtime echo) reloads the whole grown window in chunks so it
  // never collapses back to the first page. A new tab or sort order starts
  // from one page again: the window belongs to the view it was grown in.
  const viewKey = `${activeTab}:${sortOrder}`
  const [listWindow, setListWindow] = useState({ viewKey, size: LIST_PAGE_SIZE })
  const windowSize = listWindow.viewKey === viewKey ? listWindow.size : LIST_PAGE_SIZE
  const [hasMore, setHasMore] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const loadMore = () => {
    setIsLoadingMore(true)
    setListWindow({ viewKey, size: windowSize + LIST_PAGE_SIZE })
  }

  const fetchOperations = useCallback(async () => {
    const sequence = ++fetchSequenceRef.current
    const isCurrent = () => sequence === fetchSequenceRef.current
    // The list-for-spinner swap is reserved for a first load or a tab whose
    // rows aren't on screen yet. Approving/rejecting a row (and its realtime
    // echo) used to run list → spinner → list → spinner → list: a whole-page
    // layout collapse plus a full stagger-enter replay, twice, for a
    // single-row change.
    const takeover = !hasRowsRef.current || loadedTabRef.current !== activeTab
    if (takeover) setIsLoading(true)
    else setIsRefreshing(true)
    try {
      // One status stream, collected up to the window in chunks the API
      // accepts. The tab counts ride along on every page.
      const tabCounts: { pending: number | null } = { pending: null }
      const loadStream = (status: 'pending' | 'committed' | 'rejected', order: 'asc' | 'desc') =>
        collectPages<PendingOperation>(
          async (offset, limit) => {
            const res = await fetch(
              `/api/pending-operations?status=${status}&order=${order}&limit=${limit}&offset=${offset}`,
            )
            // A JSON error body parses fine but carries no data: without this
            // check a failed refresh would blank the list and zero the badge
            // instead of keeping current rows and surfacing the error toast.
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const json = await res.json()
            if (typeof json.counts?.pending === 'number') tabCounts.pending = json.counts.pending
            return { data: (json.data ?? []) as PendingOperation[], count: json.count ?? null }
          },
          { want: windowSize, chunkSize: PENDING_API_MAX_LIMIT },
        )
      const moreThanLoaded = (stream: { data: unknown[]; count: number | null }) =>
        stream.count !== null && stream.count > stream.data.length

      if (activeTab === 'pending') {
        const pending = await loadStream('pending', sortOrder)
        if (!isCurrent()) return
        setOperations(pending.data)
        setPendingCount(pending.count ?? pending.data.length)
        setHasMore(moreThanLoaded(pending))
        loadedTabRef.current = 'pending'
      } else {
        // The API is single-status per fetch: Historik merges godkända and
        // avvisade, newest resolution first.
        const [committed, rejected] = await Promise.all([
          loadStream('committed', 'desc'),
          loadStream('rejected', 'desc'),
        ])
        if (!isCurrent()) return
        const merged = [...committed.data, ...rejected.data].sort(
          (a, b) => (b.resolved_at ?? b.created_at).localeCompare(a.resolved_at ?? a.created_at),
        )
        setOperations(merged)
        if (tabCounts.pending !== null) setPendingCount(tabCounts.pending)
        setHasMore(moreThanLoaded(committed) || moreThanLoaded(rejected))
        loadedTabRef.current = 'history'
      }
      setLoadError(null)
    } catch {
      if (!isCurrent()) return
      // The rows on screen belong to another tab (or no load has succeeded
      // yet): those foreign rows must not render under this tab's header as
      // if they were its content, so the load error takes their place.
      // Otherwise this tab's rows stay and a line above them says so.
      setLoadError(loadedTabRef.current !== activeTab ? 'initial' : 'refresh')
    }
    if (!isCurrent()) return
    setIsLoading(false)
    setIsRefreshing(false)
    setIsLoadingMore(false)
  }, [activeTab, sortOrder, windowSize])

  useEffect(() => {
    fetchOperations()
  }, [fetchOperations])

  // The Att göra row's deep link: open the pending batch once the pending
  // list has loaded (or drop the request when there is none any more).
  useEffect(() => {
    const wanted = batchReviewRequested.current
    if (!wanted || loadedTabRef.current !== 'pending') return
    batchReviewRequested.current = null
    const batch = operations.find((op) => pendingDailyBatchTypeOf(op) === wanted)
    if (batch) setBatchReview({ id: batch.id, type: wanted })
  }, [operations])

  /** A row's review surface: the batch dialog for a pending daily batch, else the detail slide-over. */
  function openReview(op: PendingOperation) {
    const type = pendingDailyBatchTypeOf(op)
    if (type) setBatchReview({ id: op.id, type })
    else setDetailOpId(op.id)
  }

  /**
   * A pending daily batch's row in its own words, with what it does as the
   * hover text; the staged title when its items cannot be read.
   */
  function dailyBatchRow(type: DailyBatchType, op: PendingOperation): { title: string; detail: string } {
    if (type === REMINDER_BATCH_TYPE) {
      const count = reminderRunItems(op.params).length
      return { title: count > 0 ? tReminders('batch_row', { count }) : proposalTitle(op), detail: tReminders('batch_run_detail') }
    }
    const items = runItems(op.params)
    return {
      title: items.length > 0 ? capitalizeFirst(tCollections(batchRowKey(items), { count: items.length })) : proposalTitle(op),
      detail: tCollections('batch_run_detail'),
    }
  }

  // Realtime subscription: refetch when ANY pending_operations row changes for
  // the active company. The filter is required: realtime applies the SELECT
  // policy, which is membership-wide, so without it a user in two companies
  // got the other company's events too. We refetch the whole list (rather than patching state
  // in-place) so server-side filtering, sorting, and computed fields stay in
  // sync with whatever the API route returned, including all tab counts.
  // Trailing debounce: bulk actions emit one event per row, which previously
  // stampeded 4 requests per event (list + 3 counts); the burst now collapses
  // into a single refetch after the last event.
  useEffect(() => {
    if (!companyId) return
    const supabase = createClient()
    let debounce: ReturnType<typeof setTimeout> | null = null
    const channel = supabase
      .channel(`pending_operations:list:${companyId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'pending_operations',
          filter: `company_id=eq.${companyId}`,
        },
        () => {
          if (debounce) clearTimeout(debounce)
          debounce = setTimeout(() => {
            fetchOperations()
            // The Granskning badge has no channel of its own any more.
            refreshWorklistBadges()
          }, 400)
        }
      )
    const stopJoin = subscribeAsUser(supabase, channel)
    return () => {
      if (debounce) clearTimeout(debounce)
      stopJoin()
      void supabase.removeChannel(channel)
    }
  }, [companyId, fetchOperations])

  // Resolving operations changes what Att göra counts, and Att göra is a
  // server render the client router keeps (staleTimes.dynamic in
  // next.config.ts, and every back/forward restore): without this the user
  // walked back to the counts from before the approvals and had to hard-reload
  // (crm#1003). router.refresh() drops those cached renders, the contract the
  // 30 s router cache was introduced under for every mutation flow. This list
  // reconciles through fetchOperations. The sidebar count is asked for here
  // too: this page's realtime channel also asks, but while the channel is
  // down the menu kept the old number until its 60 s poll. With the channel
  // up this is at most one more read per approval run.
  function afterResolve() {
    router.refresh()
    fetchOperations()
    refreshWorklistBadges()
  }
  // The queue's last approval calls the current one: the tab or sort order
  // may have changed since the click that started it.
  const afterResolveRef = useRef(afterResolve)
  useEffect(() => {
    afterResolveRef.current = afterResolve
  })

  // An approved row leaves the list now, not when the refetch lands (seconds
  // on a long queue). Until then it stayed clickable: approving rows one by
  // one, the next click hit the row just approved again and got a 409 toast
  // for an approval that went through. The refetch reconciles.
  function dropFromList(id: string) {
    if (!operationsRef.current.some((o) => o.id === id)) return
    setOperations((prev) => prev.filter((o) => o.id !== id))
    setPendingCount((n) => (n === null ? n : Math.max(0, n - 1)))
  }

  // One approval, as the server answers it. Never throws: it runs inside the
  // queue, and what went wrong is said in a toast that names the proposal
  // (its row may be far from where the person is by then). What the person
  // answered after a first refusal rides along: the possible duplicate they
  // book over, or the booking-time warnings they confirmed.
  async function sendApproval(
    op: PendingOperation,
    expectedDuplicateJournalEntryId?: string,
    acknowledgedWarnings?: string[],
  ) {
    try {
      const res = await fetch(`/api/pending-operations/${op.id}/commit`, {
        method: 'POST',
        // The approval is given: leaving the page must not drop it.
        keepalive: true,
        ...(expectedDuplicateJournalEntryId || acknowledgedWarnings
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...(expectedDuplicateJournalEntryId
                  ? { expected_duplicate_journal_entry_id: expectedDuplicateJournalEntryId }
                  : {}),
                ...(acknowledgedWarnings ? { acknowledged_warnings: acknowledgedWarnings } : {}),
              }),
            }
          : {}),
      })
      const json = await res.json().catch(() => ({}))
      refreshChartAfter([op])
      const code = json?.error?.code
      // A batch a company switch in another tab stopped (bulk_send_invoices),
      // part-way or before anything went out: the tab guard checks which
      // company is active and raises its dialog, as for the bulk approval.
      noteActiveCompanyChanged(json?.data?.stopped ?? code)
      // Already approved (another tab, or a second click), rejected, or being
      // approved right now: nothing ran and nothing failed. Say that, not
      // "Misslyckades", and let the row go.
      if (res.status === 409 && code === 'PENDING_OPERATION_NOT_PENDING') {
        toast({ title: t('already_resolved'), description: getErrorMessage(json, { statusCode: res.status }) })
        setApprovalResults((prev) => clearFailure(prev, op.id))
        dropFromList(op.id)
        return
      }
      // The ledger already seems to hold this affärshändelse. The proposal is
      // still pending; the person decides in the duplicate dialog.
      const candidate = json?.error?.details?.candidate as BookedDuplicateCandidate | undefined
      if (res.status === 409 && code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' && candidate) {
        setDuplicatePrompts((prev) => [...prev.filter((prompt) => prompt.op.id !== op.id), { op, candidate }])
        return
      }
      // A refusal that closed the proposal: said on its way out of the list.
      const refusal = res.ok ? null : readApprovalRefusal(json, res.status)
      if (refusal?.closed) return closeRefusedRow(op, refusal)
      // Still pending, and the person can fix it: the warnings to confirm,
      // or what to fix on the row.
      if (refusal && askToFixRefusal(op, refusal)) return
      // getErrorMessage handles both `{ error: string }` and the structured
      // `{ error: { code, message } }` envelope (the latter would otherwise
      // toast "[object Object]") and never surfaces raw English.
      if (!res.ok) throw new Error(getErrorMessage(json, { statusCode: res.status }))
      // A batch send answers per draft (commitBulkSendInvoices): the row
      // leaving the list says the batch ran, so the drafts that did not go
      // out are said here, or nobody would know.
      const sendSummary = op.operation_type === 'bulk_send_invoices' ? json.data?.summary : undefined
      if (typeof sendSummary?.failed === 'number' && sendSummary.failed > 0) {
        toast({
          title: t('bulk_send_partial_title'),
          description: [
            t('bulk_send_partial_description', {
              sent: typeof sendSummary.sent === 'number' ? sendSummary.sent : 0,
              failed: sendSummary.failed,
            }),
            ...bulkSendFailureLines(op.preview_data, json.data?.results, {
              amount: (total, currency) => formatCurrency(total, currency),
              reason: (error) => getErrorMessage(error, { context: 'invoice' }),
            }),
            sendSummary.failed > BULK_SEND_FAILURES_NAMED
              ? t('bulk_send_failed_more', { count: sendSummary.failed - BULK_SEND_FAILURES_NAMED })
              : '',
          ]
            .filter(Boolean)
            .join(' '),
          variant: 'destructive',
        })
      }
      // The row leaving the list is the confirmation: no "Godkänd" toast. One
      // opened top-right, over the next row's Godkänn and Avvisa, and a
      // pointer resting there paused its timer, so approving rows in a row
      // meant closing a toast before each click (crm#1618). A filing that
      // still needs a BankID signature opens its signing step instead.
      const signingUrl = signingUrlOf(json.data)
      if (signingUrl) setSigningPrompt({ title: proposalTitle(op), url: signingUrl })
      setApprovalResults((prev) => clearFailure(prev, op.id))
      dropFromList(op.id)
      recordWalkDecision(op, true)
    } catch (err) {
      // The proposal still waits. What the server answered (or that no
      // answer came) stays on it, and the toast leads to it.
      const kind = failureKindOf(err)
      const message = kind === 'network' ? t('bulk_request_failed') : err instanceof Error ? getErrorMessage(err) : 'Okänt fel'
      noteFailure(op, { kind, message })
      toast({
        title: t('approve_failed', { title: proposalTitle(op) }),
        description: message,
        variant: 'destructive',
        action: (
          <ToastAction altText={t('refused_show')} onClick={() => showInWalk(op.id)}>
            {t('refused_show')}
          </ToastAction>
        ),
      })
    }
  }

  // Shared by the row's Godkänn and the slide-over. The Granskning row
  // already states source, title and amount and offers Detaljer, so for a
  // booking the click IS the deliberate approval; one approved in its review
  // (approvesInReview) goes through the drawer, whose sentence carries
  // information the row does not. The row leaves the list now; the returned
  // promise settles when the server has answered.
  function queueApproval(
    op: PendingOperation,
    expectedDuplicateJournalEntryId?: string,
    acknowledgedWarnings?: string[],
  ): Promise<void> {
    approvalsLeft.current += 1
    setApprovingIds((prev) => new Set(prev).add(op.id))
    selection.deselect([op.id])
    const run = approvalChain.current
      .then(() => sendApproval(op, expectedDuplicateJournalEntryId, acknowledgedWarnings))
      .finally(() => {
        setApprovingIds((prev) => {
          const next = new Set(prev)
          next.delete(op.id)
          return next
        })
        approvalsLeft.current -= 1
        // One reconcile for the whole run of clicks, not one per row.
        if (approvalsLeft.current === 0) afterResolveRef.current()
      })
    approvalChain.current = run
    return run
  }

  const voucherConfirm = voucherConfirms[0] ?? null
  const closeVoucherConfirm = () => setVoucherConfirms((prev) => prev.slice(1))
  const unpaidPayConfirm = unpaidPayConfirms[0] ?? null
  const unpaidPayees = unpaidPayConfirm ? stagedSalaryPayees(unpaidPayConfirm.preview_data) : null
  // The next prompt starts unticked.
  const closeUnpaidPayConfirm = () => {
    setUnpaidPayChecked(false)
    setUnpaidPayConfirms((prev) => prev.slice(1))
  }
  const filingTermsPrompt = filingTerms[0] ?? null
  const closeFilingTerms = () => {
    setFilingTermsChecked(false)
    setFilingTerms((prev) => prev.slice(1))
  }
  const filingWarningsPrompt = filingWarnings[0] ?? null
  const closeFilingWarnings = () => {
    setFilingWarningsChecked(false)
    setFilingWarnings((prev) => prev.slice(1))
  }
  const duplicatePrompt = duplicatePrompts[0] ?? null
  const closeDuplicatePrompt = () => setDuplicatePrompts((prev) => prev.slice(1))
  const duplicatePromptTransactionId =
    typeof duplicatePrompt?.op.params?.transaction_id === 'string' ? duplicatePrompt.op.params.transaction_id : null

  /**
   * Approve a selection, request after request until every proposal has an
   * answer (lib/pending-operations/bulk-commit-run.ts). The route takes at
   * most 100 ids per request (crm#1488) and starts proposals only while its
   * time budget lasts, answering the rest 'not_started' for the next request.
   * A request whose answer never comes is looked up per proposal: done,
   * still running, or still waiting. What was left undone is listed per
   * operation with its reason.
   */
  async function handleBulkCommit(ids: string[], acknowledgedGroups: SharedAcknowledgmentGroup[]) {
    if (ids.length === 0) return
    setIsBulkCommitting(true)
    setBulkProgress({ done: 0, total: ids.length })
    const results = await runBulkCommit({
      ids,
      send: async (chunk) => {
        try {
          const res = await fetch('/api/pending-operations/bulk-commit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ids: chunk,
              ...(acknowledgedGroups.length > 0 ? { acknowledged_groups: acknowledgedGroups } : {}),
            }),
          })
          const json = await res.json().catch(() => ({}))
          // A run a company switch in another tab stopped: the tab guard
          // checks which company is active and raises its dialog.
          noteActiveCompanyChanged(json.data?.stopped ?? json.error?.code)
          if (res.ok) return { ok: true, results: (json.data?.results ?? []) as BulkCommitItemResult[] }
          // A 4xx (bar a timeout) turned the request away before any proposal started.
          const refused = res.status >= 400 && res.status < 500 && res.status !== 408
          return { ok: false, error: getErrorMessage(json, { statusCode: res.status }), refused }
        } catch {
          return { ok: false, error: t('bulk_request_failed'), refused: false }
        }
      },
      readStatuses: async (chunk) => {
        if (!companyId) return null
        const { data, error } = await createClient()
          .from('pending_operations')
          .select('id, status')
          .eq('company_id', companyId)
          .in('id', chunk)
        if (error || !data) return null
        return new Map(data.map((row) => [row.id as string, row.status as PendingOperation['status']]))
      },
      onProgress: (done, total) => setBulkProgress({ done, total }),
    })

    const approved = new Set(ids)
    refreshChartAfter(operations.filter((op) => approved.has(op.id)))

    const counts = countBulkResults(results)
    const parts = BULK_SUMMARY_KEYS.filter(([status]) => counts[status] > 0).map(([status, key]) =>
      t(key, { count: counts[status] }),
    )

    // Committed create_invoice ops land as unnumbered DRAFTS: point the
    // user at the draft view where bulk Bokför finishes the job.
    const committedIds = new Set(results.filter((r) => r.status === 'committed').map((r) => r.id))
    const committedInvoiceDrafts = operations.some(
      (op) => committedIds.has(op.id) && bulkActionKey(op) === 'create_invoice',
    )

    // What the bulk approval leaves out on purpose (isBulkSelectable: high
    // risk outside an acknowledged group, a missing field, a closed period)
    // still waits after it. The note beside the selection is easy to miss,
    // and a person who approved "all" then reads the rows that stay as an
    // approval that did not take: the answer says they wait, and leads to
    // the walk through them one at a time.
    const waitingApart = operations.filter((op) => op.status === 'pending' && !committedIds.has(op.id) && !isBulkSelectable(op))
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
    setApprovalResults((prev) =>
      recordFailures(
        prev,
        undone
          .filter((r) => r.status !== 'running' && r.status !== 'rejected')
          .map((r) => ({
            id: r.id,
            failure:
              (r.status === 'failed' || r.status === 'skipped') && r.error
                ? { kind: 'refused' as const, message: r.error }
                : { kind: 'network' as const, message: reasonOf(r) },
          })),
      ),
    )
    const draftsCta = committedInvoiceDrafts && invoiceDraftsCtaUseful
      ? {
          action: (
            <ToastAction
              altText={t('bulk_invoice_drafts_cta')}
              onClick={() => router.push('/invoices?status=draft')}
            >
              {t('bulk_invoice_drafts_cta')}
            </ToastAction>
          ),
        }
      : waitingApart.length > 0
        ? {
            action: (
              <ToastAction altText={t('review_one_by_one')} onClick={() => router.push(`/pending/${waitingApart[0]!.id}`)}>
                {t('review_one_by_one')}
              </ToastAction>
            ),
          }
        : {}
    toast({
      title: undone.length > 0 ? t('bulk_partial_title') : t('bulk_done_title'),
      description: [
        parts.join(', '),
        committedInvoiceDrafts && invoiceDraftsCtaUseful ? t('bulk_invoice_drafts_hint') : null,
        undone.length > 0 ? t('bulk_undone_on_rows') : null,
        waitingApartLine,
      ]
        .filter((line): line is string => Boolean(line))
        .map((line) => line.replace(/\.$/, ''))
        .join('. '),
      ...draftsCta,
    })

    setBulkRunFrom(null)
    selection.clear()
    // The spot check led here: the approval is given, back to the list.
    if (spotCheck) setSpotCheck(false)
    afterResolve()
    setIsBulkCommitting(false)
    setBulkProgress(null)
  }

  // An approval the executor refused in a way that closed the proposal
  // (tracker #206): say so and let the row go, so a second Godkänn is not
  // offered on it (it answered "Redan hanterad"). Historik keeps the
  // proposal with the reason. Runs inside the approval queue, which
  // deselects the row, closes the confirm dialog and refetches once drained.
  function closeRefusedRow(op: PendingOperation, refusal: ApprovalRefusal) {
    toast({ title: t('refusal_closed_title'), description: refusal.message, variant: 'destructive' })
    dropFromList(op.id)
  }

  // An approval refused for something the person fixes around the proposal
  // (fixable-refusals.ts): the proposal is still pending. A voucher's
  // booking-time warnings open for the person to confirm; anything else is
  // said on the row with the link to the fix. False when the refusal is not
  // one of those: the caller then reports it as a plain failure.
  function askToFixRefusal(op: PendingOperation, refusal: ApprovalRefusal): boolean {
    const fix = fixableRefusalFor(op.operation_type, refusal.code)
    if (!fix || !refusal.code) return false
    const warnings = refusal.details.warnings
    if (refusal.code === 'VOUCHER_NEEDS_CONFIRMATION' && Array.isArray(warnings) && warnings.length > 0) {
      const prompt = { op, warnings: warnings as VoucherWarning[] }
      setVoucherConfirms((prev) => [...prev.filter((waiting) => waiting.op.id !== op.id), prompt])
      return true
    }
    if (refusal.code === 'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED') {
      setUnpaidPayConfirms((prev) => [...prev.filter((waiting) => waiting.id !== op.id), op])
      return true
    }
    const { avtalstext, avtalstext_andrad: avtalChanged, utfall } = refusal.details
    if (refusal.code === 'BOLAGSVERKET_AVTAL_REQUIRED' && typeof avtalstext === 'string' && typeof avtalChanged === 'string') {
      const prompt = { op, text: avtalstext, changed: avtalChanged }
      setFilingTerms((prev) => [...prev.filter((waiting) => waiting.op.id !== op.id), prompt])
      return true
    }
    if (refusal.code === KONTROLL_WARNINGS_CONFIRMED && Array.isArray(utfall)) {
      const prompt = { op, utfall: utfall as Array<{ kod: string; text: string; typ: string }> }
      setFilingWarnings((prev) => [...prev.filter((waiting) => waiting.op.id !== op.id), prompt])
      return true
    }
    const copy = FIXABLE_REFUSAL_COPY[refusal.code]
    if (!copy) return false
    setFixNotes((prev) => ({ ...prev, [op.id]: refusal.code as string }))
    noteFailure(op, { kind: 'refused', message: copy.noteInToast ? t(copy.note) : refusal.message, fixCode: refusal.code })
    toast({
      title: t('refusal_fix_title'),
      description: copy.noteInToast ? t(copy.note) : refusal.message,
      ...(fix.fixHref
        ? {
            action: (
              <ToastAction altText={t(copy.link)} onClick={() => router.push(fix.fixHref as string)}>
                {t(copy.link)}
              </ToastAction>
            ),
          }
        : {}),
    })
    return true
  }

  function openRejectDialog(target: PendingOperation, preset: PendingOperationRejectionCategory | null = null) {
    setRejectPreset(preset)
    setRejectTarget(target)
  }

  /**
   * Rejecting one proposal starts in the drawer: Avvisa opens the reasons in
   * its footer. A daily batch keeps its own dialog, so its rejection does too.
   */
  function openReasons(op: PendingOperation) {
    if (pendingDailyBatchTypeOf(op)) {
      openRejectDialog(op)
      return
    }
    setDetailOpId(op.id)
    setDrawerReject({ opId: op.id, preset: null })
  }

  async function handleReject(feedback: RejectFeedback) {
    if (!rejectTarget) return
    await rejectWith(rejectTarget, feedback)
  }

  async function rejectWith(target: PendingOperation | 'bulk', feedback: RejectFeedback) {
    setIsRejecting(true)
    try {
      if (target === 'bulk') {
        // Same 100-id cap as bulk approval (crm#1488): send request-sized
        // chunks and add up their summaries.
        let summary: { rejected: number; skipped: number; failed: number } | undefined
        for (const chunk of chunkIds(Array.from(selection.selectedIds))) {
          const res = await fetch('/api/pending-operations/bulk-reject', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: chunk, ...feedback }),
          })
          const json = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(getErrorMessage(json, { statusCode: res.status }))
          const part = json.data?.summary as { rejected: number; skipped: number; failed: number } | undefined
          if (part) {
            summary = {
              rejected: (summary?.rejected ?? 0) + part.rejected,
              skipped: (summary?.skipped ?? 0) + part.skipped,
              failed: (summary?.failed ?? 0) + part.failed,
            }
          }
        }
        if (summary) {
          const parts: string[] = []
          if (summary.rejected > 0) parts.push(`${summary.rejected} avvisade`)
          if (summary.skipped > 0) parts.push(`${summary.skipped} hoppades över`)
          if (summary.failed > 0) parts.push(`${summary.failed} misslyckades`)
          toast({
            title: summary.failed > 0 ? 'Klart med fel' : 'Avvisade',
            description: parts.join(', '),
            variant: summary.failed > 0 ? 'destructive' : 'default',
          })
        } else {
          toast({ title: 'Avvisade' })
        }
        setBulkPanel(null)
        selection.clear()
      } else {
        const res = await fetch(`/api/pending-operations/${target.id}/reject`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(feedback),
        })
        if (!res.ok) {
          const json = await res.json().catch(() => ({}))
          throw new Error(getErrorMessage(json, { statusCode: res.status }))
        }
        recordWalkDecision(target, false)
        toast({ title: 'Avvisad', description: proposalTitle(target) })
      }

      setRejectTarget(null)
      setDrawerReject(null)
      afterResolve()
    } catch (err) {
      toast({
        title: 'Kunde inte avvisa',
        description: err instanceof Error ? getErrorMessage(err) : 'Okänt fel',
        variant: 'destructive',
      })
    }
    setIsRejecting(false)
  }

  const matchingOperations = operations.filter((op) => {
    // Approved on the click: gone until the server says otherwise.
    if (approvingIds.has(op.id)) return false
    if (conversationFilter && op.agent_metadata?.conversation_id !== conversationFilter) {
      return false
    }
    switch (sourceFilter) {
      case 'agent':
        return (
          op.actor_type === 'api_key' ||
          op.actor_type === 'mcp_oauth' ||
          op.actor_type === 'service_account' ||
          op.actor_type === 'cron' ||
          op.actor_type === 'agent_chat' ||
          op.actor_type === 'system'
        )
      case 'final':
        return cannotBeUndone(op.operation_type, op.risk_level)
      case 'all':
      default:
        return true
    }
  })

  // Väntar reads per run: the proposals one source staged on one day sit
  // together under a band with their count. Runs keep the order their first
  // proposal has in the chosen sort; within a run the sort order stands.
  // Everything below (selection ranges, the bulk order) follows this order.
  // Who staged a proposal, when it was not the person: the attribution line,
  // else the actor's own label (originOf), else its bare type (stagerOf).
  const originOf = (op: PendingOperation) =>
    op.actor_type && op.actor_type !== 'user' ? (originLabel(op, t, attribute) ?? op.actor_label ?? null) : null
  const stagerOf = (op: PendingOperation) => originOf(op) ?? (op.actor_type && op.actor_type !== 'user' ? op.actor_type : null)
  const runKeyOf = (op: PendingOperation) => `${stagerOf(op) ?? ''}|${stagedDay(op)}`
  /** A run's band: who staged it and which day. */
  const runLabel = (first: PendingOperation) =>
    `${originOf(first) ?? t('run_manual')}${stagedDay(first) ? `, ${formatDate(stagedDay(first))}` : ''}`
  /** Who a run's band names, once and short: the agent and the person it worked for, without "Föreslaget av". */
  const runWho = (first: PendingOperation) => {
    switch (first.actor_type) {
      case 'agent_chat':
      case 'mcp_oauth':
      case 'api_key':
      case 'service_account':
        return attribute({ actorType: first.actor_type, actorLabel: first.actor_label, userId: first.user_id })
      default:
        return originOf(first) ?? t('run_manual')
    }
  }
  const runs: Array<{ key: string; ops: PendingOperation[] }> = []
  if (activeTab === 'pending') {
    const byKey = new Map<string, PendingOperation[]>()
    for (const op of matchingOperations) {
      const key = runKeyOf(op)
      const run = byKey.get(key)
      if (run) run.push(op)
      else {
        const ops = [op]
        byKey.set(key, ops)
        runs.push({ key, ops })
      }
    }
  }
  const filteredOperations = activeTab === 'pending' ? runs.flatMap((run) => run.ops) : matchingOperations
  const runStarts = new Map(runs.map((run) => [run.ops[0].id, run]))

  const showBulkControls = activeTab === 'pending'
  // Pending ops that meet two criteria: not high risk (bar the groups one
  // acknowledgment covers) AND the period covering them is open. We exclude
  // locked/closed periods from bulk because they will be rejected at commit
  // time anyway: silently letting the user "select all" and watching some
  // fail is a worse UX than excluding them up front.
  const bulkEligible = filteredOperations.filter(isBulkSelectable)
  // The selection holds only bulk-eligible operations of the current view: a
  // tab, filter or refetch that hides one (approved elsewhere, its period
  // locked) drops it, so the bar and the bulk calls never carry it.
  const selection = useBulkSelection(bulkEligible.map((op) => op.id))
  const selectedIds = selection.selectedIds

  const pendingTotal = filteredOperations.filter((op) => op.status === 'pending').length
  const excludedFromBulk = pendingTotal - bulkEligible.length

  // "Approve all of this type": find bulk-eligible ops with the same bulkActionKey
  function selectAllOfType(key: string) {
    selection.selectOnly(bulkEligible.filter((op) => bulkActionKey(op) === key).map((op) => op.id))
  }

  // What approving everything does, from the proposals a bulk approval
  // takes (never from the selection); the quick "all of this type" links
  // show for a type with two or more.
  const eligibleBreakdown = countByActionKey(bulkEligible)
  const typeCounts = eligibleBreakdown.filter(([, count]) => count >= 2)

  const selectedCount = selectedIds.size

  const spotCheckOpen = spotCheck && activeTab === 'pending' && bulkEligible.length > 0
  // The spot check's sample, from the same proposals.
  const spotSample = spotCheckOpen ? pickSpotCheck(bulkEligible, (op) => complianceWarningOf(op) != null) : []

  // The proposals a bulk decision is about: the selection, from the bulk bar;
  // everything that can be approved together, from the top bar's approve-all.
  // The key is the set the open panel belongs to.
  const selectedOps = bulkEligible.filter((op) => selectedIds.has(op.id))
  const bulkOpsFrom = (from: BulkOrigin) => (from === 'bar' ? selectedOps : bulkEligible)
  const bulkKeyOf = (from: BulkOrigin) =>
    bulkOpsFrom(from)
      .map((op) => op.id)
      .sort()
      .join(',')
  // A panel whose proposals changed under it closes (see bulkPanel). Reset in
  // render, so it is never shown for a moment over the new set.
  const livePanel = bulkPanel && bulkPanel.key === bulkKeyOf(bulkPanel.from) ? bulkPanel : null
  if (bulkPanel && !livePanel) setBulkPanel(null)
  const armedFrom = livePanel?.kind === 'approve' && !isBulkCommitting ? livePanel.from : null
  const bulkRejectOpen = livePanel?.kind === 'reject'

  /**
   * A press on a bulk Godkänn (the bar's, or the top bar's approve-all). The
   * first press arms the button in place and opens what the approval does
   * beside it; the second press on the same button, or Enter, approves
   * (second-press.ts: never on a double click, and held while it is read).
   */
  function pressBulkApprove(from: BulkOrigin) {
    const key = bulkKeyOf(from)
    const armed = livePanel?.kind === 'approve' && livePanel.from === from ? livePanel.press : SECOND_PRESS_IDLE
    const next = pressSecond(armed, Date.now(), SECOND_PRESS_HELD)
    if (!next.approve) {
      setBulkPanel({ kind: 'approve', from, key, press: next.state })
      return
    }
    setBulkPanel(null)
    const ops = bulkOpsFrom(from)
    // The press on the armed button is the one acknowledgment the routine
    // high-risk groups take (crm#1489): the panel it answered named their
    // count, dates, totals and accounts. The route re-derives every group.
    const groups = [...new Set(ops.map(sharedAcknowledgmentGroup).filter((g): g is SharedAcknowledgmentGroup => g != null))]
    // Oldest staged first across the request-sized chunks too, whatever the
    // list is sorted by (crm#1815).
    const ids = oldestStagedFirst(
      ops.map((op) => op.id),
      new Map(ops.map((op) => [op.id, op])),
    )
    setBulkRunFrom(from)
    void handleBulkCommit(ids, groups)
  }
  // Enter approves an armed bulk button wherever the focus is, bar on a
  // control (whose own Enter it is) or held down: a click does not leave the
  // focus on a button in every browser.
  const pressBulkRef = useRef(pressBulkApprove)
  useEffect(() => {
    pressBulkRef.current = pressBulkApprove
  })
  useEffect(() => {
    if (!armedFrom) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest('button, a, input, textarea, select, summary, [role="button"], [contenteditable="true"]')) return
      event.preventDefault()
      pressBulkRef.current(armedFrom)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [armedFrom])
  /** A bulk Godkänn's words: its progress while it runs, the second press's while armed. */
  const bulkApproveLabel = (from: BulkOrigin, idle: string, count: number) => (
    <ReservedLabel
      shown={
        isBulkCommitting && bulkRunFrom === from && bulkProgress
          ? t('bulk_progress', { done: bulkProgress.done, total: bulkProgress.total })
          : armedFrom === from
            ? t('approve_count_confirm', { count })
            : idle
      }
      reserve={t('approve_count_confirm', { count })}
    />
  )
  /** The top bar's approve-all, in the list and in the spot check. */
  const topApproveButton = (idle: string, onPress: () => void) => (
    <Button
      ref={topApproveRef}
      size="toolbar"
      disabled={!canWrite || isBulkCommitting || isRejecting}
      loading={isBulkCommitting && bulkRunFrom === 'top'}
      title={lockedTitle}
      aria-expanded={armedFrom === 'top'}
      aria-keyshortcuts={armedFrom === 'top' ? 'Enter' : undefined}
      onClick={onPress}
    >
      {bulkApproveLabel('top', idle, bulkEligible.length)}
    </Button>
  )

  // The instructions the agent retrieved, by the names the Instruktioner page uses: never raw slugs or uuids.
  const retrievedNames = (slugs: readonly string[]) => [...new Set(describeRetrievedSkills(slugs).map((item) => {
    if (item.kind === 'workflow') return tSkills(`skills.${item.id}.name`)
    if (item.kind === 'own') return tSkills('retrieved_own')
    const key = item.kind === 'knowledge' ? `knowledge_names.${item.id.split('/')[1]}` : item.kind === 'analysis' ? `analyses.${item.slug}.name` : null
    return key && tSkills.has(key) ? tSkills(key) : item.kind === 'knowledge' ? item.id.split('/')[1] : item.slug
  }))].join(', ')

  // Source/kicker line for a row and the detail panel: the proposal's own
  // number (which one it is), operation type, origin (when an agent staged
  // it) and relative age.
  const sourceLine = (op: PendingOperation) =>
    [
      proposalNumberLabel(op, t),
      operationLabel(op.operation_type, t, op.params),
      stagerOf(op),
      op.agent_metadata?.skills_loaded?.length ? t('skills_retrieved', { skills: retrievedNames(op.agent_metadata.skills_loaded) }) : null,
      formatRelativeTime(op.created_at, t),
    ]
      .filter(Boolean)
      .join(' · ')

  const detailOp = detailOpId
    ? filteredOperations.find((op) => op.id === detailOpId) ?? null
    : null
  const detailPeriod = detailOp ? getPeriodStatus(detailOp) : null
  const detailPeriodLocked = detailPeriod != null && detailPeriod.status !== 'open'
  const detailConversationId = detailOp?.agent_metadata?.conversation_id ?? null
  // The open daily batch's own review dialog (the same props for each).
  const BatchReviewDialog = batchReview ? DAILY_BATCH_DIALOG[batchReview.type] : null

  // What the review template needs of a proposal, in this page's words: who
  // staged it, the instructions the agent retrieved, and what its primary
  // does. The approval is the drawer's own: a daily batch opens its review
  // dialog, one that cannot be taken back asks for a second press, the rest
  // are approved on the click.
  const retrievedOf = (op: PendingOperation) =>
    op.agent_metadata?.skills_loaded?.length ? retrievedNames(op.agent_metadata.skills_loaded) : null
  const consequenceOf = (op: PendingOperation | null) =>
    op && op.status === 'pending' ? singleActionWarning(op.operation_type, op.params, t, op.preview_data) : ''
  // The proposals that wait and are on screen (one on its way to the server
  // is not among them), and the ones whose last approval did not go through.
  const waitingIds = new Set(filteredOperations.filter((op) => op.status === 'pending').map((op) => op.id))
  const refusedIds = failedIds(approvalResults, waitingIds)
  // A refusal is the server's sentence after "Nekades"; a request that got
  // no answer was not refused, and says only that it did not get there.
  const failureText = (failure: ApprovalFailure) =>
    failure.kind === 'network' ? failure.message : t('refused_row', { message: failure.message })
  const queueMarks = new Map(
    [...refusedIds].map((id) => [id, t(approvalResults[id].kind === 'network' ? 'refused_marker_network' : 'refused_marker')]),
  )
  /** A failed approval as the bar and the drawer footer state it: the sentence, and where to fix it when the refusal names a place. */
  const failureNoteOf = (op: PendingOperation | null) => {
    const failure = failureOf(approvalResults, op?.id, waitingIds)
    if (!op || !failure) return null
    const fixHref = failure.fixCode ? fixableRefusalFor(op.operation_type, failure.fixCode)?.fixHref : undefined
    const copy = failure.fixCode ? FIXABLE_REFUSAL_COPY[failure.fixCode] : undefined
    return {
      message: failureText(failure),
      action:
        fixHref && copy ? (
          <Link href={fixHref} className="underline underline-offset-2">
            {t(copy.link)}
          </Link>
        ) : undefined,
    }
  }
  const reviewPrimaryOf = (op: PendingOperation): ReviewPrimary => {
    const batchType = dailyBatchTypeOf(op.operation_type)
    const period = getPeriodStatus(op)
    const locked = period != null && period.status !== 'open'
    return {
      // After a request that got no answer, the same approval is a retry.
      label: batchType
        ? t(DAILY_BATCH_REVIEW_LABEL_KEY[batchType])
        : failureOf(approvalResults, op.id, waitingIds)?.kind === 'network'
          ? tCommon('retry')
          : t('approve'),
      disabled: locked,
      title: locked ? t('period_locked_short') : undefined,
      // A proposal that cannot be undone gets here on the second press of the
      // same button (useIrreversiblePrimary), not through a dialog.
      onClick: () => {
        if (batchType) {
          setDetailOpId(null)
          setBatchReview({ id: op.id, type: batchType })
        } else {
          void queueApproval(op)
        }
      },
    }
  }
  const detailGate = useReviewGate(detailOp, consequenceOf(detailOp))
  const detailFailure = failureNoteOf(detailOp)
  const detailPending = detailOp?.status === 'pending' ? detailOp : null
  const detailGated = useIrreversiblePrimary(detailPending, detailPending ? reviewPrimaryOf(detailPending) : null)
  const detailRejecting = detailPending != null && drawerReject?.opId === detailPending.id ? drawerReject : null

  // The walk (/pending/[id]): the queue is the list's own order, run by run.
  const reviewQueueKey = reviewMode ? filteredOperations.map((op) => op.id).join(',') : ''
  const reviewOp = reviewMode && reviewId ? filteredOperations.find((op) => op.id === reviewId) ?? null : null
  const reviewPosition = stepPosition(reviewQueueKey ? reviewQueueKey.split(',') : [], reviewOp?.id ?? null)
  const reviewPeriod = reviewOp ? getPeriodStatus(reviewOp) : null
  const reviewGate = useReviewGate(reviewOp, consequenceOf(reviewOp))
  // A locked or closed period stops the approval: the bar says so in place of
  // the consequence sentence, which would promise a booking that cannot happen.
  const reviewLocked = reviewPeriod != null && reviewPeriod.status !== 'open'
  const detailLocked = detailPeriodLocked && detailOp?.status === 'pending'
  const reviewConversationId = reviewOp?.agent_metadata?.conversation_id ?? null
  // The run of approvals the counterparty on screen has, and its rule once
  // the run is long enough to name it: the matcher the booking flows use
  // (GET /api/settings/counterparty-templates?counterparty=) finds it.
  const reviewStreak = reviewOp ? walkStreak(walkDecisions, reviewOp) : null
  const ruleLookup = reviewStreak?.namesRule && !(reviewStreak.key in streakRules) ? reviewStreak : null
  const ruleLookupKey = ruleLookup?.key ?? null
  const ruleLookupName = ruleLookup?.name ?? null
  useEffect(() => {
    if (!ruleLookupKey || !ruleLookupName) return
    const controller = new AbortController()
    fetch(`/api/settings/counterparty-templates?counterparty=${encodeURIComponent(ruleLookupName)}`, { signal: controller.signal })
      .then(async (res) => {
        const ruleId = res.ok ? matchedRuleId(await res.json()) : null
        setStreakRules((prev) => ({ ...prev, [ruleLookupKey]: ruleId }))
      })
      .catch(() => {
        if (!controller.signal.aborted) setStreakRules((prev) => ({ ...prev, [ruleLookupKey]: null }))
      })
    return () => controller.abort()
  }, [ruleLookupKey, ruleLookupName])
  const reviewStreakRule = reviewStreak?.namesRule ? (streakRules[reviewStreak.key] ?? null) : null
  // The proposal on screen left the queue (approved, rejected, handled
  // elsewhere): on to the next one that is still waiting. A proposal linked
  // to but not loaded yet is looked for in the older pages first.
  useEffect(() => {
    if (!reviewMode || !reviewId || isLoading || loadError === 'initial') return
    const ids = reviewQueueKey ? reviewQueueKey.split(',') : []
    if (ids.includes(reviewId)) {
      reviewOrderRef.current = ids
      return
    }
    if (reviewOrderRef.current.includes(reviewId)) {
      setReviewId(stepAfterLeaving(reviewOrderRef.current, reviewId, new Set(ids)))
    } else if (hasMore) {
      if (!isLoadingMore) {
        setIsLoadingMore(true)
        setListWindow((current) => ({ viewKey, size: (current.viewKey === viewKey ? current.size : LIST_PAGE_SIZE) + LIST_PAGE_SIZE }))
      }
    } else if (approvingIds.size === 0) {
      setReviewGone(true)
    }
  }, [reviewMode, reviewId, reviewQueueKey, isLoading, loadError, hasMore, isLoadingMore, viewKey, approvingIds])

  // Proposals still waiting: the server's count less the approvals on their way.
  const waitingCount = Math.max(0, (pendingCount ?? 0) - approvingIds.size)
  const sourceFilters: Record<SourceFilter, string> = { all: t('tab_all'), agent: t('tab_agent'), final: t('tab_final') }

  return (
    <AccountNamesContext.Provider value={accountNames}>
    <div className="space-y-8">
      {reviewMode ? (
        <>
          <PageHeader title={t('review_title')} parent={{ label: t('title_rutin'), href: '/pending' }} />
          {isLoading || (reviewId && !reviewOp && !reviewGone && loadError !== 'initial') ? (
            <ReviewWalkLoading />
          ) : loadError === 'initial' ? (
            <LoadError title={t('load_failed_title')} onRetry={() => void fetchOperations()} />
          ) : (
            <ReviewWalk
              groups={runs.map((run) => ({ key: run.key, label: runLabel(run.ops[0]), ops: run.ops }))}
              op={reviewOp}
              // "N av M" counts every proposal that waits, not only the page
              // of the queue that is loaded (the place is the same in both).
              position={
                sourceFilter === 'all' && !conversationFilter
                  ? { ...reviewPosition, count: Math.max(reviewPosition.count, waitingCount) }
                  : reviewPosition
              }
              kicker={reviewOp ? sourceLine(reviewOp) : ''}
              origin={reviewOp ? originOf(reviewOp) : null}
              retrieved={reviewOp ? retrievedOf(reviewOp) : null}
              banner={
                reviewPeriod && reviewPeriod.status !== 'open' ? <PeriodLockBanner period={reviewPeriod} /> : undefined
              }
              historyTrailing={
                reviewConversationId ? (
                  <Link href={`/pending?conversation=${reviewConversationId}`} className={QUIET_LINK_CLASS}>
                    {t('show_conversation')}
                  </Link>
                ) : undefined
              }
              note={reviewLocked ? t('period_locked_short') : reviewGate.note}
              failure={reviewLocked || reviewGate.blocked ? null : failureNoteOf(reviewOp)}
              queueMarks={queueMarks}
              blocked={reviewGate.blocked || reviewLocked}
              primary={reviewOp ? reviewPrimaryOf(reviewOp) : null}
              onReject={(feedback) => {
                if (reviewOp) void rejectWith(reviewOp, feedback)
              }}
              rejectDisabled={isRejecting}
              onStep={setReviewId}
              remaining={filteredOperations.length}
              gone={reviewGone}
              streak={
                reviewStreak
                  ? {
                      name: reviewStreak.name,
                      count: reviewStreak.count,
                      ruleHref: reviewStreakRule ? `/rules/${reviewStreakRule}` : null,
                    }
                  : null
              }
            />
          )}
        </>
      ) : (
        <>
      {/* The top bar: Rutin and its one primary. From the list it leads to the
          spot check (when there are more proposals than the sample holds);
          in the spot check it approves all, once the person has looked. */}
      {spotCheckOpen ? (
        <PageHeader
          title={t('spot_title')}
          parent={{ label: t('title_rutin'), href: '/pending' }}
          action={
            topApproveButton(t('approve_all_count', { count: bulkEligible.length }), () => pressBulkApprove('top'))
          }
        />
      ) : (
        <PageHeader
          title={t('title_rutin')}
          action={
            activeTab === 'pending' && filteredOperations.length > 0 ? (
              <span className="flex items-center gap-2">
                {/* The walk through the queue, one proposal on the review template at a time. */}
                <Button size="toolbar" variant="outline" asChild>
                  <Link href={`/pending/${filteredOperations[0].id}`}>{t('review_one_by_one')}</Link>
                </Button>
                {bulkEligible.length > 0 &&
                  topApproveButton(t('approve_proposals', { count: bulkEligible.length }), () => {
                    if (bulkEligible.length > SPOT_CHECK_SIZE) setSpotCheck(true)
                    else pressBulkApprove('top')
                  })}
              </span>
            ) : undefined
          }
        />
      )}

      {/* What the top bar's approve-all does, under it while it is armed. */}
      <AnchoredPanel
        anchorRef={topApproveRef}
        open={armedFrom === 'top'}
        side="bottom"
        align="end"
        onDismiss={() => setBulkPanel(null)}
        labelledBy={bulkPanelTitleId}
        className="w-[440px]"
      >
        <BulkApproveSummary ops={bulkEligible} titleId={bulkPanelTitleId} />
      </AnchoredPanel>

      {spotCheckOpen && (
        <section className="stagger-enter" aria-label={t('spot_title')}>
          <h2 className="text-xl text-strong">
            {t('spot_headline', { sample: spotSample.length, count: bulkEligible.length })}
          </h2>
          <p className="mt-1 text-[13px] text-muted-foreground">
            {eligibleBreakdown.map(([type, count]) => bulkActionLabel(type, count, t)).join(' ')}
          </p>
          <div className={cn(LIST_BLEED_CLASS, 'mt-4 border-t-hairline')}>
            {spotSample.map(({ op, reason }) => {
              const warning = complianceWarningOf(op)
              return (
                <div key={op.id} className="border-b-hairline px-2 py-3">
                  <div className="flex min-w-0 items-baseline gap-3">
                    {/* data-ph-mask: the title carries counterparty and amount. */}
                    <p className="min-w-0 flex-1 break-words text-[13px] font-medium text-strong" data-ph-mask="">
                      {pendingDailyBatchTypeOf(op) ? dailyBatchRow(pendingDailyBatchTypeOf(op)!, op).title : proposalTitle(op)}
                    </p>
                    {!pendingDailyBatchTypeOf(op) && <ReviewFinalChip op={op} />}
                    <RowAmount op={op} />
                  </div>
                  <p className="mt-0.5 break-words text-xs text-muted-foreground">
                    {t(SPOT_CHECK_REASON_KEY[reason])} · {sourceLine(op)}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <p className="min-w-0 flex-1 basis-64 break-words text-[13px]" data-ph-mask="">
                      {warning ? complianceWarningText(warning) : (op.agent_reason ?? '')}
                    </p>
                    <span className="-mr-2 flex shrink-0 items-center gap-1">
                      {/* The full-page review; a daily batch keeps its own dialog. */}
                      {pendingDailyBatchTypeOf(op) ? (
                        <Button variant="ghost" onClick={() => openReview(op)}>
                          {tCommon('open')}
                        </Button>
                      ) : (
                        <Button variant="ghost" asChild>
                          <Link href={`/pending/${op.id}`}>{tCommon('open')}</Link>
                        </Button>
                      )}
                      <Button variant="ghost" disabled={!canWrite || isRejecting} title={lockedTitle} onClick={() => openReasons(op)}>
                        {t('reject')}
                      </Button>
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
          <p className="mt-3 text-xs text-muted-foreground">{t('spot_note', { sample: spotSample.length })}</p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button variant="ghost" onClick={() => setSpotCheck(false)}>
              {t('spot_back')}
            </Button>
          </div>
        </section>
      )}

      {/* The headline's line while the queue is read, so the toolbar and the
          list stand where they will stay. */}
      {!spotCheckOpen && activeTab === 'pending' && isLoading && (pendingCount === null || waitingCount > 0) && (
        <div className="flex h-7 items-center" aria-hidden="true">
          <Skeleton className="animate-late h-5 w-64 max-w-full" />
        </div>
      )}

      {/* On Historik too: it is still true there, and the tabs stay where they were pressed. */}
      {!spotCheckOpen && (activeTab !== 'pending' || (!isLoading && loadError !== 'initial')) && waitingCount > 0 && (
        <div>
          <h2 className="text-xl text-strong">{t('rutin_headline', { count: waitingCount })}</h2>
          {/* Why the top bar's number is lower than the headline's. */}
          {bulkEligible.length > 0 && excludedFromBulk > 0 && (
            <p className="mt-1 text-[13px] text-muted-foreground">
              {t('rutin_bulk_split', { together: bulkEligible.length, apart: excludedFromBulk })}
            </p>
          )}
        </div>
      )}

      {!spotCheckOpen && conversationFilter && (
        <div className="flex items-center justify-between rounded-lg px-3 py-2 text-sm bg-control shadow-raised">
          <div className="flex items-center gap-2">
            <ChatBubbleLeftIcon className="h-4 w-4 text-muted-foreground" />
            <span>
              {t('conversation_filter_label')}{' '}
              <span className="font-mono">#{conversationFilter.slice(0, 8)}</span>
            </span>
          </div>
          <Button
            variant="ghost"
            onClick={() => {
              setConversationFilter(null)
              if (typeof window !== 'undefined') {
                const url = new URL(window.location.href)
                url.searchParams.delete('conversation')
                window.history.replaceState({}, '', url.toString())
              }
            }}
          >
            {t('conversation_filter_clear')}
          </Button>
        </div>
      )}

      {/* Toolbar (concept): status seg left, source picker (convention 8)
          far right. The count chip rides only on Väntar: it is the queue. */}
      <div className={cn('flex flex-wrap items-center gap-2', spotCheckOpen && 'hidden')}>
        <SegmentedControl
          value={activeTab}
          onChange={setActiveTab}
          options={[
            // The count stays whichever tab is open, as on every segmented
            // control: the headline stands on both tabs, so dropping it on
            // Väntar only made the number blink with the tab. Not known
            // until the server has counted: a 0 then would be a claim.
            { value: 'pending', label: t('tab_pending'), count: pendingCount === null ? undefined : waitingCount },
            { value: 'history', label: t('tab_history') },
          ]}
        />
        {activeTab === 'pending' && (
          <Button
            size="toolbar"
            variant="ghost"
            className="gap-1.5 text-muted-foreground"
            onClick={toggleSortOrder}
            aria-pressed={sortOrder === 'asc'}
            title={sortOrder === 'asc' ? t('sort_oldest_first') : t('sort_newest_first')}
          >
            <ArrowsUpDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {sortOrder === 'asc' ? t('sort_oldest_first') : t('sort_newest_first')}
          </Button>
        )}
        {/* Quiet cue that a background reconcile is running (post-action or
            realtime): the list itself never swaps to a spinner for it. */}
        {(isRefreshing || approvingIds.size > 0) && !isLoading && (
          <SpinnerIcon
            className="h-3.5 w-3.5 animate-spin text-muted-foreground"
            aria-label={approvingIds.size > 0 ? t('approving_count', { count: approvingIds.size }) : t('refreshing')}
          />
        )}
        <div className="ml-auto">
          <ContextPicker
            value={sourceFilter}
            onChange={(id) => setSourceFilter(id as SourceFilter)}
            triggerLabel={sourceFilters[sourceFilter]}
            items={Object.entries(sourceFilters).map(([id, label]) => ({ id, label }))}
          />
        </div>
      </div>

      <div className={cn(spotCheckOpen && 'hidden')}>
        {/* Bulkbar (concept): hidden until at least one operation is selected
            via the hover checkboxes, then it pops in with the count, the batch
            actions, and the selection shortcuts as quiet links. */}
        {showBulkControls && (
          <BulkSelectionBar
            selection={selection}
            selectableCount={bulkEligible.length}
            countLabel={t('bulkbar_selected', { count: selectedCount })}
            selectAllLabel={t('select_all_count', { count: bulkEligible.length })}
            clearLabel={t('deselect')}
            busy={isBulkCommitting || isRejecting}
            barRef={bulkBarRef}
          >
            {/* Both decisions open on the spot, over the bar: Godkänn arms
                in place with what it does above it, and is pressed again;
                Avvisa opens the reasons, one press each. */}
            <Button
              disabled={!canWrite || isBulkCommitting || isRejecting}
              loading={isBulkCommitting && bulkRunFrom === 'bar'}
              title={lockedTitle}
              aria-expanded={armedFrom === 'bar'}
              aria-keyshortcuts={armedFrom === 'bar' ? 'Enter' : undefined}
              onClick={() => pressBulkApprove('bar')}
            >
              {bulkApproveLabel('bar', t('approve_count', { count: selectedCount }), selectedCount)}
            </Button>
            <Button
              variant="outline"
              disabled={!canWrite || isRejecting || isBulkCommitting}
              title={lockedTitle}
              aria-expanded={bulkRejectOpen}
              onClick={() => setBulkPanel(bulkRejectOpen ? null : { kind: 'reject', from: 'bar', key: bulkKeyOf('bar') })}
            >
              {t('reject_count', { count: selectedCount })}
            </Button>
            {/* One menu for the per-type picks and the note on what a bulk
                cannot take, so the bar stays one short row at any count of types. */}
            {(typeCounts.length >= 2 || excludedFromBulk > 0) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={QUIET_LINK_CLASS}>
                    {t('select_by_type')}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" side="top">
                  {typeCounts.length >= 2 &&
                    typeCounts.map(([type, count]) => (
                      <DropdownMenuItem key={type} onSelect={() => selectAllOfType(type)}>
                        {bulkActionKeyLabel(type, t)} ({count})
                      </DropdownMenuItem>
                    ))}
                  {excludedFromBulk > 0 && (
                    <DropdownMenuLabel className="font-normal text-muted-foreground">
                      {t('bulk_excluded_note', { count: excludedFromBulk })}
                    </DropdownMenuLabel>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </BulkSelectionBar>
        )}
        <AnchoredPanel
          anchorRef={bulkBarRef}
          open={armedFrom === 'bar' && !spotCheckOpen}
          side="top"
          onDismiss={() => setBulkPanel(null)}
          labelledBy={bulkPanelTitleId}
          className="w-[440px]"
        >
          <BulkApproveSummary ops={selectedOps} titleId={bulkPanelTitleId} />
        </AnchoredPanel>
        <AnchoredPanel
          anchorRef={bulkBarRef}
          open={bulkRejectOpen && !spotCheckOpen}
          side="top"
          onDismiss={() => setBulkPanel(null)}
          labelledBy={bulkPanelTitleId}
          initialFocus
          className="w-[440px]"
        >
          <div className="space-y-3 p-4">
            <p id={bulkPanelTitleId} className="text-[15px] font-medium text-strong">
              {t('reject_bulk_title', { count: selectedCount })}
            </p>
            <ReviewRejectChips
              preset={null}
              busy={isRejecting}
              onReject={(feedback) => void rejectWith('bulk', feedback)}
              onCancel={() => setBulkPanel(null)}
            />
          </div>
        </AnchoredPanel>

        {loadError === 'refresh' && !isLoading && (
          <AttnLine className="mb-3" action={{ label: tCommon('retry'), onClick: () => void fetchOperations() }}>
            {tCommon('refresh_failed')}
          </AttnLine>
        )}

        {isLoading ? (
          <LateReveal>
            <DataListLoading />
          </LateReveal>
        ) : loadError === 'initial' ? (
          <LoadError title={t('load_failed_title')} onRetry={() => void fetchOperations()} />
        ) : filteredOperations.length === 0 ? (
          activeTab === 'pending' ? (
            /* Concept empty state: the queue is the good news. */
            <EmptyState
              tone="done"
              icon={CheckIcon}
              title={t('empty_pending_title')}
              description={t('empty_pending_description')}
            />
          ) : (
            <DataListEmpty
              icon={<ClipboardDocumentCheckIcon className="h-6 w-6" />}
              title={t('empty_history_title')}
              description={t('empty_finished_description')}
            />
          )
        ) : (
          <div className="stagger-enter">
            {filteredOperations.map((op) => {
              const period = getPeriodStatus(op)
              const periodLocked = period != null && period.status !== 'open'
              // The same stop as the review's Godkänn: a required field is missing.
              const rowMissing = missingFields(op).map((label) => factLabelText(label, t))
              const canBulkSelect = showBulkControls && isBulkSelectable(op)
              const isSelected = selectedIds.has(op.id)
              const batchType = dailyBatchTypeOf(op.operation_type)
              // A daily batch (the collections run, the reminders) is the
              // company's own morning run, not an agent proposal: no agent
              // mark, no risk chip, its own words
              // (lib/pending-operations/daily-batches).
              const runType = pendingDailyBatchTypeOf(op)
              const isRun = runType !== null
              const runRow = runType ? dailyBatchRow(runType, op) : null
              // A proposal approved in its review, and a registration of an
              // already-booked invoice (it cannot be undone): the consent
              // sentence its review shows beside the approval.
              const rowConsent = rowConsentSentence(op, t)
              const complianceWarning = complianceWarningOf(op)

              if (op.status !== 'pending') {
                // Historik row (concept k-row): status chip + text + sub line.
                const resolvedAt = op.resolved_at ?? op.created_at
                const sub = [
                  proposalNumberLabel(op, t),
                  formatRelativeTime(resolvedAt, t),
                  operationLabel(op.operation_type, t, op.params),
                  originLabel(op, t, attribute),
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <div
                    key={op.id}
                    role="button"
                    tabIndex={0}
                    aria-label={proposalTitle(op)}
                    onClick={() => setDetailOpId(op.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setDetailOpId(op.id)
                      }
                    }}
                    className={cn(
                      'group flex cursor-pointer items-start gap-3 border-b-hairline px-1 py-3 transition-colors duration-150',
                      detailOpId === op.id ? 'bg-secondary/25' : 'hover:bg-secondary/35',
                    )}
                  >
                    {/* Chips mark exceptions: an approved operation is the
                        normal outcome and reads as muted text. */}
                    {op.status === 'committed' && signingUrlOf(op.result_data) ? (
                      // Approved but locked at Skatteverket until signed (crm#1478).
                      <Badge variant="warning" className="mt-0.5 shrink-0 font-normal">{tSigning('sent_badge')}</Badge>
                    ) : op.status === 'committed' && !isAutoExpired(op) ? (
                      <span className="mt-0.5 shrink-0 text-xs text-muted-foreground">{t('badge_approved')}</span>
                    ) : isHandledElsewhere(op) ? (
                      // Closed by the system, nobody's verdict: muted text like the normal outcome.
                      <span className="mt-0.5 shrink-0 text-xs text-muted-foreground">
                        {t(HANDLED_ELSEWHERE_TEXT[handledElsewhereReason(op) ?? HANDLED_ELSEWHERE_REASON].badge)}
                      </span>
                    ) : (
                      <Badge
                        variant={
                          isAutoExpired(op)
                            ? 'secondary'
                            : op.status === 'failed_partial' || op.status === 'unknown'
                              ? 'warning'
                              : 'destructive'
                        }
                        className="mt-0.5 shrink-0 font-normal"
                      >
                        {isAutoExpired(op)
                          ? t('badge_auto_expired')
                          : op.status === 'failed_partial'
                            ? t('badge_failed_partial')
                            : op.status === 'unknown'
                              ? t('badge_unknown')
                              : op.rejection_category === 'failed'
                                ? t('badge_closed_by_refusal')
                                : t('badge_rejected')}
                      </Badge>
                    )}
                    <div className="min-w-0 flex-1">
                      {/* break-words: titles carry file names with no space to
                          wrap at, which ran out of the row (crm#1003). */}
                      <div className="break-words text-[13px] leading-snug">{proposalTitle(op)}</div>
                      <div className="mt-0.5 break-words text-xs text-muted-foreground">
                        {sub}
                        {op.status === 'rejected' && op.rejection_reason
                          ? ` · ${t('history_reason', { reason: op.rejection_reason })}`
                          : ''}
                      </div>
                      {op.status === 'failed_partial' && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {failedPartialText(op, t)}
                          {failedPartialPostedIds(op) && (
                            <span className="font-mono"> ({failedPartialPostedIds(op)})</span>
                          )}
                        </p>
                      )}
                      {op.status === 'unknown' && (
                        <p className="mt-1 text-xs text-muted-foreground">{unknownText(op, t)}</p>
                      )}
                      {/* Closed by a refused approval, nobody's verdict: why,
                          in words for a person. data-ph-mask: may name a
                          counterparty or an invoice. */}
                      {closedByRefusalReason(op) && (
                        <p className="mt-1 break-words text-xs text-muted-foreground" data-ph-mask="">
                          {t('closed_by_refusal_detail', { reason: closedByRefusalReason(op) ?? '' })}
                        </p>
                      )}
                    </div>
                    <ChevronRightIcon
                      className={cn(
                        'mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-opacity',
                        detailOpId === op.id ? 'opacity-100' : HOVER_REVEAL_CLASS,
                      )}
                    />
                  </div>
                )
              }

              // One line per operation (convention 4): who staged it, the
              // title, its age, a risk chip only when it deviates, and the
              // two decisions as hover-revealed icon buttons; under the title,
              // the agent's reason as one muted line when it gave one. The
              // kicker (type, origin, retrieved instructions) and the consent
              // sentence live in the slide-over the row opens.
              const approveLabel = batchType ? t(DAILY_BATCH_REVIEW_LABEL_KEY[batchType]) : t('approve')
              const approveLockedReason =
                lockedTitle ??
                (periodLocked
                  ? t('period_locked_short')
                  : rowMissing.length > 0
                    ? t('review_missing_named', { fields: rowMissing.join(', ') })
                    : undefined)
              const approveDisabled = !canWrite || periodLocked || rowMissing.length > 0 || isBulkCommitting
              const rowTitle = splitRowTitle(proposalTitle(op))
              const fixCopy = FIXABLE_REFUSAL_COPY[fixNotes[op.id]]
              // A locked or closed period disables Godkänn on the row, so the
              // line says why before anything else staged with it (crm#1923).
              const rowLine: { text: string; attention: boolean; refused?: boolean; fixHref?: string; fixLabel?: string } | null = fixCopy
                ? {
                    text: t(fixCopy.note),
                    attention: true,
                    fixHref: fixableRefusalFor(op.operation_type, fixNotes[op.id])?.fixHref,
                    fixLabel: t(fixCopy.link),
                  }
                : refusedIds.has(op.id)
                  ? { text: failureText(approvalResults[op.id]), attention: true, refused: true }
                  : periodLocked && period
                    ? { text: periodLockRowText(period, t), attention: true }
                    : isRun
                      ? null
                      : complianceWarning
                        ? { text: complianceWarningText(complianceWarning), attention: true }
                        : op.agent_reason
                          ? { text: op.agent_reason, attention: false }
                          : null
              // The first proposal of a run carries the run's band: who
              // staged them, which day, and how many.
              const run = runStarts.get(op.id)
              return (
                <Fragment key={op.id}>
                {run && (
                  // The band: who proposed, which day, how many, each once.
                  <p className="flex items-end border-b-hairline px-1 pb-1.5 pt-5 text-xs text-muted-foreground first:pt-0" title={runLabel(op)}>
                    <span className="min-w-0 truncate font-medium" data-ph-mask="">
                      {runWho(op)}
                    </span>
                    {/* .date-figures sets white-space: nowrap, which drops a
                        plain space at the start of the span; a no-break space
                        keeps the gap before the first dot. */}
                    <span className="date-figures shrink-0">
                      {[stagedDay(op) ? formatDate(stagedDay(op)) : null, t('run_count', { count: run.ops.length })]
                        .filter(Boolean)
                        .map((part) => ` · ${part}`)
                        .join('')}
                    </span>
                  </p>
                )}
                <div
                  role="button"
                  tabIndex={0}
                  aria-label={rowTitle.full}
                  onClick={() => openReview(op)}
                  onKeyDown={(e) => {
                    // Only the row itself: Enter or Space on the checkbox or
                    // an icon button inside it is that control's own.
                    if (e.target !== e.currentTarget) return
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      openReview(op)
                    }
                  }}
                  className={cn(
                    'group flex min-h-11 cursor-pointer items-center gap-3 border-b-hairline px-1 py-2 transition-colors duration-150',
                    detailOpId === op.id ? 'bg-secondary/25' : 'hover:bg-secondary/35',
                    isSelected && 'bg-secondary/40',
                  )}
                >
                  {/* Always-visible selection checkbox (concept .cb) */}
                  <span
                    className="flex w-[18px] shrink-0 select-none items-center"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {canBulkSelect && (
                      <RowSelectCheckbox
                        checked={isSelected}
                        onClick={(e) => {
                          shiftHeld.current = e.shiftKey
                        }}
                        onCheckedChange={() => selection.toggle(op.id, shiftHeld.current)}
                        aria-label={t('select_operation_aria')}
                      />
                    )}
                  </span>
                  {/* Line 1: what it is. The type ("Kategorisera:") is quiet and
                      gives way first (a phone leaves it out); the part that
                      identifies the item keeps the width. Line 2: ONE line, why it needs a person: a
                      refused approval, else the period lock that stops the
                      approval, else the staged warning (it must not
                      pass unseen, crm#1003), else the agent's reason. The
                      review has each in full; when it was staged is the
                      band's date, and in the hover text. */}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span
                      className="flex min-w-0 items-baseline gap-1 text-[13px]"
                      title={runRow?.detail ?? `${rowTitle.full} · ${formatRelativeTime(op.created_at, t)}`}
                      data-ph-mask=""
                    >
                      {/* Which proposal this is: its own number, the same
                          before and after the ones around it are approved. */}
                      <ProposalNumber op={op} />
                      {!runRow && rowTitle.type && (
                        <span className="min-w-0 shrink-[100] truncate text-muted-foreground max-sm:hidden">{rowTitle.type}</span>
                      )}
                      <span className="min-w-0 truncate text-strong">{runRow?.title ?? rowTitle.name}</span>
                    </span>
                    {rowLine && (
                      <span
                        className={cn('flex min-w-0 items-start gap-1 text-xs', rowLine.attention ? 'text-attn' : 'text-muted-foreground')}
                        {...(rowLine.refused ? { 'data-refused': '' } : {})}
                      >
                        {rowLine.attention && <ExclamationTriangleIcon className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />}
                        {/* line-clamp, not truncate: the cut falls between words. */}
                        <span className="line-clamp-1 min-w-0 break-words" title={rowLine.text} data-ph-mask="">
                          {rowLine.text}
                        </span>
                        {rowLine.fixHref && (
                          <a href={rowLine.fixHref} className="shrink-0 underline underline-offset-2" onClick={(e) => e.stopPropagation()}>
                            {rowLine.fixLabel}
                          </a>
                        )}
                      </span>
                    )}
                  </span>
                  {/* Only a proposal that cannot be taken back is marked, in one fixed place. */}
                  <span className="flex w-[7rem] shrink-0 justify-end max-sm:w-auto">{!isRun && <ReviewFinalChip op={op} />}</span>
                  <RowAmount op={op} />
                  {/* The two decisions, in a fixed place: shown on row hover
                      and keyboard focus with a pointer, always on touch
                      (HOVER_REVEAL_CLASS), so nothing shifts. On a phone the
                      row opens the review, where both sit in the fixed footer. */}
                  <span className={cn('flex shrink-0 items-center justify-end gap-1 max-sm:hidden', HOVER_REVEAL_CLASS)}>
                    {/* What the click books, shown before it on hover and
                        keyboard focus, led by the reason a locked button is
                        locked. A daily batch's button opens its own review
                        dialog: no card, and its reason stays its title. */}
                    <ApprovalHoverPreview
                      op={op}
                      lockedReason={approveLockedReason}
                      disabled={approveDisabled}
                      off={batchType !== null}
                    >
                      <Button
                        variant="row-primary"
                        title={batchType ? approveLockedReason : undefined}
                        disabled={approveDisabled}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (periodLocked || rowMissing.length > 0) return
                          if (batchType) {
                            setBatchReview({ id: op.id, type: batchType })
                          } else if (approvesInReview(op) || rowConsent) {
                            // One that cannot be taken back or changes a
                            // setting, and a registration of an already-booked
                            // invoice, is approved in the drawer, whose footer
                            // carries the consent sentence the row does not show.
                            openReview(op)
                          } else {
                            // Everything else, a booking included: the row's
                            // button is the approval.
                            void queueApproval(op)
                          }
                        }}
                      >
                        {approveLabel}
                      </Button>
                    </ApprovalHoverPreview>
                    <Button
                      variant="row"
                      title={lockedTitle}
                      disabled={!canWrite || isRejecting}
                      onClick={(e) => {
                        e.stopPropagation()
                        openReasons(op)
                      }}
                    >
                      {t('reject')}
                    </Button>
                  </span>
                </div>
                </Fragment>
              )
            })}
          </div>
        )}

        {/* The list is paged: keep the way to older operations reachable
            whenever the server holds more than the loaded window. */}
        {!isLoading && hasMore && (
          <div className="flex justify-center pt-3">
            <Button variant="outline" onClick={loadMore} loading={isLoadingMore}>
              {tCommon('load_more')}
            </Button>
          </div>
        )}
      </div>

        </>
      )}

      {/* Detail slide-over (convention 13): the review surface. Derived from
          the live list, so a realtime refetch that resolves the op closes it. */}
      <SlideOver
        open={detailOp != null}
        onOpenChange={(open) => {
          if (!open) setDetailOpId(null)
        }}
      >
        {/* 640px, the width the Arkiv document review uses: at the 480px
            default the previews' two-column rows squeezed file names and
            texts into a column a word wide (crm#1003). A proposal that rests
            on an underlag gets the width to show it beside the proposal, as
            wide as the booking dialog with its document; the panel's own max
            width keeps it on a smaller screen. */}
        <SlideOverContent
          aria-describedby={undefined}
          className={detailOp && drawerSetsUnderlagBeside(detailOp) ? REVIEW_DRAWER_WIDE_CLASS : REVIEW_DRAWER_CLASS}
        >
          {detailOp && (
            <>
              <SlideOverHeader kicker={sourceLine(detailOp)} title={proposalTitle(detailOp)} />
              {/* The fixed review template (ProposalReview): the amount, the
                  one attention line, the proposal as typed fields and the
                  verifikat it posts, the underlag as the file, how a resolved
                  proposal ended, and the history behind a disclosure. */}
              <SlideOverBody>
                <ProposalReviewDrawerBody
                  key={detailOp.id}
                  op={detailOp}
                  origin={originOf(detailOp)}
                  retrieved={retrievedOf(detailOp)}
                  banner={
                    detailPeriodLocked && detailPeriod && detailOp.status === 'pending' ? (
                      <PeriodLockBanner period={detailPeriod} />
                    ) : undefined
                  }
                  historyTrailing={
                    detailConversationId ? (
                      <button
                        type="button"
                        className={QUIET_LINK_CLASS}
                        onClick={() => {
                          setConversationFilter(detailConversationId)
                          setDetailOpId(null)
                        }}
                      >
                        {t('show_conversation')}
                      </button>
                    ) : undefined
                  }
                  outcome={
                    detailOp.status === 'pending' ? undefined : (
                      <div className="space-y-2 text-[13px]">
                        {isHandledElsewhere(detailOp) && (
                          <p className="text-muted-foreground">
                            {t(HANDLED_ELSEWHERE_TEXT[handledElsewhereReason(detailOp) ?? HANDLED_ELSEWHERE_REASON].detail)}
                          </p>
                        )}
                        {detailOp.status === 'rejected' && detailOp.rejection_category && detailOp.rejection_category !== 'expired' && !isHandledElsewhere(detailOp) && (
                          <p className="break-words text-muted-foreground" data-ph-mask="">
                            Avvisad: {rejectionCategoryLabel(detailOp.rejection_category)}
                            {detailOp.rejection_reason ? `, "${detailOp.rejection_reason}"` : ''}
                          </p>
                        )}
                        {detailOp.status === 'committed' && signingUrlOf(detailOp.result_data) && (
                          <SigningStep url={signingUrlOf(detailOp.result_data)!} afterwards />
                        )}
                        {isAutoExpired(detailOp) && (
                          <p className="text-muted-foreground">{t('auto_expired_detail')}</p>
                        )}
                        {detailOp.status === 'failed_partial' && (
                          <p className="text-muted-foreground">
                            {failedPartialText(detailOp, t)}
                            {failedPartialPostedIds(detailOp) && (
                              <span className="font-mono"> ({failedPartialPostedIds(detailOp)})</span>
                            )}
                          </p>
                        )}
                        {detailOp.status === 'unknown' && (
                          <p className="text-muted-foreground">{unknownText(detailOp, t)}</p>
                        )}
                      </div>
                    )
                  }
                />
              </SlideOverBody>
              {/* The fixed footer: what the approval does (or which required
                  field is missing), Avvisa and the one primary. Avvisa turns
                  the footer into the reasons; a proposal that cannot be
                  undone approves on the second press of the primary. */}
              {detailPending && (
                <SlideOverFooter className="flex-wrap">
                  {detailRejecting ? (
                    <ReviewRejectChips
                      key={`${detailRejecting.opId}:${detailRejecting.preset ?? ''}`}
                      preset={detailRejecting.preset}
                      busy={isRejecting}
                      onReject={(feedback) => void rejectWith(detailPending, feedback)}
                      onCancel={() => setDrawerReject(null)}
                    />
                  ) : (
                    <>
                      {detailFailure && !detailLocked && !detailGate.blocked ? (
                        <p className="mr-auto min-w-0 flex-1 basis-full break-words text-xs text-attn sm:basis-48" data-ph-mask="">
                          {detailFailure.message} {detailFailure.action}
                        </p>
                      ) : (
                        (detailLocked || detailGate.note || detailGated.armed) && (
                          <p
                            className={cn(
                              'mr-auto min-w-0 flex-1 basis-full text-xs sm:basis-48',
                              detailLocked || detailGate.blocked || detailGated.armed ? 'text-attn' : 'text-muted-foreground',
                            )}
                          >
                            {detailLocked
                              ? t('period_locked_short')
                              : [detailGate.note, detailGated.armed ? t('approve_irreversible_again') : null]
                                  .filter(Boolean)
                                  .join(' ')}
                          </p>
                        )
                      )}
                      <ReviewActionButtons
                        primary={detailGated.primary ?? reviewPrimaryOf(detailPending)}
                        blocked={detailGate.blocked}
                        onReject={() => setDrawerReject({ opId: detailPending.id, preset: null })}
                        rejectDisabled={isRejecting}
                        armed={detailGated.armed}
                      />
                    </>
                  )}
                </SlideOverFooter>
              )}
            </>
          )}
        </SlideOverContent>
      </SlideOver>

      {BatchReviewDialog && batchReview && (
        <BatchReviewDialog
          key={batchReview.id}
          operationId={batchReview.id}
          open
          onOpenChange={(open) => {
            if (!open) setBatchReview(null)
          }}
          onCommitted={() => {
            void fetchOperations()
          }}
        />
      )}

      {/* After approving a Skatteverket filing: the declaration is locked
          there and filed only once someone signs with BankID (crm#1478). */}
      <Dialog open={signingPrompt != null} onOpenChange={(open) => { if (!open) setSigningPrompt(null) }}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{tSigning('sign_action')}</DialogTitle>
            <DialogDescription data-ph-mask="">{signingPrompt?.title}</DialogDescription>
          </DialogHeader>
          {signingPrompt && <SigningStep url={signingPrompt.url} />}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSigningPrompt(null)}>{tCommon('close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* A possible duplicate stopped an approval: the proposal waits while
          the person matches the bank row to the verifikat that is already
          there, books anyway, or leaves it. Matching books the row, and the
          next read of the queue then closes the proposal as handled. */}
      <DuplicateBookingDialog
        candidate={duplicatePrompt?.candidate ?? null}
        subject={duplicatePrompt ? proposalTitle(duplicatePrompt.op) : undefined}
        onCancel={closeDuplicatePrompt}
        onBookAnyway={() => {
          if (!duplicatePrompt) return
          closeDuplicatePrompt()
          void queueApproval(duplicatePrompt.op, duplicatePrompt.candidate.journal_entry_id)
        }}
        matchTransaction={duplicatePromptTransactionId ? { id: duplicatePromptTransactionId } : null}
        onMatched={(_transactionId, _journalEntryId, voucherLabel) => {
          closeDuplicatePrompt()
          toast({ title: t('duplicate_matched', { voucher: voucherLabel }) })
          afterResolve()
        }}
      />

      {/* An approved verifikat the booking-time guard stopped: the proposal
          waits while the person reads the warnings. "Bokför ändå" sends the
          same approval again with these codes confirmed; the guard runs
          again, and a warning that appeared meanwhile is asked the same way. */}
      <VoucherWarningsDialog
        warnings={voucherConfirm?.warnings ?? null}
        processing={false}
        onCancel={closeVoucherConfirm}
        onConfirm={() => {
          if (!voucherConfirm) return
          const { op, warnings } = voucherConfirm
          closeVoucherConfirm()
          void queueApproval(op, undefined, warnings.map((warning) => warning.code))
        }}
      />

      {/* Salary bank payments for a run that may already be paid: the person
          confirms the pay has not left another way, and the same approval is
          sent again with that answer. Above the box, each payment the
          approval prepares, as the run page's own dialog lists them. The
          title is the dialog's own, not the proposal's: a staged title is
          Swedish in every locale. */}
      <ConfirmationDialog
        open={unpaidPayConfirm !== null}
        onOpenChange={(open) => {
          if (!open) closeUnpaidPayConfirm()
        }}
        title={t('salary_unpaid_title')}
        warningText={t('salary_unpaid_body')}
        confirmLabel={t('approve')}
        confirmDisabled={!unpaidPayChecked}
        isSubmitting={false}
        onConfirm={() => {
          const op = unpaidPayConfirm
          closeUnpaidPayConfirm()
          if (op) void queueApproval(op, undefined, ['SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED'])
        }}
      >
        <div className="space-y-3">
          {unpaidPayees && <SalaryPayeeList payees={unpaidPayees.payees} total={unpaidPayees.total} />}
          <label className="flex items-start gap-2 text-[13px]">
            <Checkbox
              checked={unpaidPayChecked}
              onCheckedChange={(v) => setUnpaidPayChecked(v === true)}
              className="mt-0.5"
            />
            <span>{t('salary_unpaid_label')}</span>
          </label>
        </div>
      </ConfirmationDialog>

      {/* Filing the årsredovisning with Bolagsverket: Bolagsverket's terms
          for filing through Accounted, which the person filing accepts once
          per version of the text, and the warnings of Bolagsverket's
          kontroll. The approval goes again with the answer; a text changed
          meanwhile is asked again. */}
      <ConfirmationDialog
        open={filingTermsPrompt !== null}
        onOpenChange={(open) => {
          if (!open) closeFilingTerms()
        }}
        title={t('filing_terms_title')}
        warningText={t('filing_terms_body')}
        confirmLabel={t('approve')}
        confirmDisabled={!filingTermsChecked}
        isSubmitting={false}
        onConfirm={() => {
          const prompt = filingTermsPrompt
          closeFilingTerms()
          if (prompt) void queueApproval(prompt.op, undefined, [`${AVTAL_ACCEPTED_PREFIX}${prompt.changed}`])
        }}
      >
        <div className="space-y-3">
          <div className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg border p-3 text-[13px]">{filingTermsPrompt?.text}</div>
          <label className="flex items-start gap-2 text-[13px]">
            <Checkbox
              checked={filingTermsChecked}
              onCheckedChange={(v) => setFilingTermsChecked(v === true)}
              className="mt-0.5"
            />
            <span>{t('filing_terms_label')}</span>
          </label>
        </div>
      </ConfirmationDialog>

      <ConfirmationDialog
        open={filingWarningsPrompt !== null}
        onOpenChange={(open) => {
          if (!open) closeFilingWarnings()
        }}
        title={t('filing_warnings_title')}
        warningText={t('filing_warnings_body')}
        confirmLabel={t('approve')}
        confirmDisabled={!filingWarningsChecked}
        isSubmitting={false}
        onConfirm={() => {
          const prompt = filingWarningsPrompt
          closeFilingWarnings()
          if (prompt) void queueApproval(prompt.op, undefined, [KONTROLL_WARNINGS_CONFIRMED])
        }}
      >
        <div className="space-y-3">
          <ul className="max-h-64 list-disc space-y-1 overflow-y-auto pl-5 text-[13px]">
            {filingWarningsPrompt?.utfall.map((item, index) => (
              <li key={`${item.kod}-${index}`}>
                {item.text} <span className="text-muted-foreground">({item.kod})</span>
              </li>
            ))}
          </ul>
          <label className="flex items-start gap-2 text-[13px]">
            <Checkbox
              checked={filingWarningsChecked}
              onCheckedChange={(v) => setFilingWarningsChecked(v === true)}
              className="mt-0.5"
            />
            <span>{t('filing_warnings_label')}</span>
          </label>
        </div>
      </ConfirmationDialog>

      <RejectDialog
        target={rejectTarget}
        preset={rejectPreset}
        busy={isRejecting}
        onClose={() => setRejectTarget(null)}
        onReject={handleReject}
      />

    </div>
    </AccountNamesContext.Provider>
  )
}


/**
 * The reject dialog of a daily batch: a required category plus an optional
 * free-text reason, so every rejection a person makes says what was wrong.
 * The fields are its own state, so typing the reason redraws the dialog and
 * not the list behind it; they start empty each time it opens.
 */
function RejectDialog({
  target,
  preset,
  busy,
  onClose,
  onReject,
}: {
  target: PendingOperation | null
  /** The reason it opens with (the walk's e key: the account is wrong); the note then has the focus, for what it should be. */
  preset: PendingOperationRejectionCategory | null
  busy: boolean
  onClose: () => void
  onReject: (feedback: RejectFeedback) => void
}) {
  const t = useTranslations('pending')
  const tCommon = useTranslations('common')
  const proposalTitle = useProposalTitle()
  const [category, setCategory] = useState<PendingOperationRejectionCategory | ''>('')
  const [reason, setReason] = useState('')
  const [shownTarget, setShownTarget] = useState(target)
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  if (target !== shownTarget) {
    setShownTarget(target)
    if (target) {
      setCategory(preset ?? '')
      setReason('')
    }
  }
  return (
    <Dialog open={target != null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        size="confirm"
        onOpenAutoFocus={(event) => {
          if (!preset) return
          event.preventDefault()
          reasonRef.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('reject_title')}</DialogTitle>
          {/* data-ph-mask: the operation title carries counterparty and amount */}
          <DialogDescription data-ph-mask="">{target ? proposalTitle(target) : null}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium" htmlFor="reject-category">
              {t('reject_category_label')}
            </label>
            <Select value={category} onValueChange={(v) => setCategory(v as PendingOperationRejectionCategory)}>
              <SelectTrigger id="reject-category">
                <SelectValue placeholder={t('reject_category_placeholder')} />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(REJECTION_CATEGORY_LABELS) as PendingOperationRejectionCategory[]).map((cat) => (
                  <SelectItem key={cat} value={cat}>{REJECTION_CATEGORY_LABELS[cat]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium" htmlFor="reject-reason">
              {t('reject_note_label')}
            </label>
            <Textarea
              ref={reasonRef}
              id="reject-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t('reject_note_placeholder')}
              rows={3}
              maxLength={2000}
            />
            <p className="text-xs text-muted-foreground">{t('reject_note_help')}</p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {tCommon('cancel')}
          </Button>
          <Button
            variant="destructive"
            loading={busy}
            disabled={!category}
            onClick={() => category && onReject({ rejection_category: category, ...(reason.trim() ? { rejection_reason: reason.trim() } : {}) })}
          >
            {t('reject')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}


/**
 * A button label that keeps the width of a longer one it changes to, so the
 * button does not move under the pointer between its two presses.
 */
function ReservedLabel({ shown, reserve }: { shown: string; reserve: string }) {
  return (
    <span className="grid justify-items-center">
      <span className="col-start-1 row-start-1">{shown}</span>
      <span aria-hidden className="invisible col-start-1 row-start-1">
        {reserve}
      </span>
    </span>
  )
}

/**
 * What a bulk approval does, in the panel beside its armed button: each kind
 * of proposal with its count, and for the routine high-risk groups the one
 * acknowledgment the second press gives (crm#1489): how many verifikat, their
 * dates, the money in and out, and every account's summed debit and credit.
 * A warning on any of them is counted, so it cannot pass an approver who
 * never scrolled to its row (crm#1003).
 */
function BulkApproveSummary({ ops, titleId }: { ops: PendingOperation[]; titleId: string }) {
  const t = useTranslations('pending')
  const groupOps = ops.filter((op) => op.risk_level === 'high')
  const breakdown = countByActionKey(ops.filter((op) => op.risk_level !== 'high'))
  const group = summarizeSharedAcknowledgment(groupOps)
  // What the acknowledgment names: bank samlingsverifikat, webshop orders, webshop days, or a mix.
  const kinds = [...new Set(groupOps.map(sharedAcknowledgmentGroup))]
  const only = kinds.length === 1 ? kinds[0] : null
  const labels = SHARED_ACK_LABEL_KEYS[only ? SHARED_ACK_LABEL_KIND[only] : 'mixed']
  const warned = ops.filter((op) => complianceWarningOf(op) != null).length
  return (
    <div className="space-y-4 p-4 text-[13px]">
      <p id={titleId} className="text-[15px] font-medium text-strong">
        {t('approve_bulk_title', { count: ops.length })}
      </p>
      {breakdown.length > 0 && (
        <ul className="space-y-1">
          {breakdown.map(([type, count]) => (
            <li key={type} className="break-words">
              {bulkActionLabel(type, count, t)}
            </li>
          ))}
        </ul>
      )}
      {groupOps.length > 0 && (
        <div className="space-y-2">
          <p className="font-medium text-strong">{t(labels.title, { count: group.count })}</p>
          <p className="text-xs text-muted-foreground">{t('shared_ack_body')}</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs tabular-nums">
            {group.date_from && (
              <>
                <dt className="text-muted-foreground">{t('shared_ack_dates_label')}</dt>
                <dd>
                  {group.date_from === group.date_to
                    ? group.date_from
                    : t('shared_ack_dates', { from: group.date_from, to: group.date_to ?? '' })}
                </dd>
              </>
            )}
            {group.incoming > 0 && (
              <>
                <dt className="text-muted-foreground">{t(labels.incoming)}</dt>
                <dd>{formatCurrency(group.incoming)}</dd>
              </>
            )}
            {group.outgoing > 0 && (
              <>
                <dt className="text-muted-foreground">{t(labels.outgoing)}</dt>
                <dd>{formatCurrency(group.outgoing)}</dd>
              </>
            )}
          </dl>
          {group.accounts.length > 0 && (
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="text-muted-foreground">
                  <th className="py-1 text-left font-normal">{t('shared_ack_account')}</th>
                  <th className="py-1 text-right font-normal">{t('shared_ack_debit')}</th>
                  <th className="py-1 text-right font-normal">{t('shared_ack_credit')}</th>
                </tr>
              </thead>
              <tbody>
                {group.accounts.map((account) => (
                  <tr key={account.account_number} className="border-t-hairline">
                    <td className="py-1">
                      <span className="font-mono">{account.account_number}</span>
                      {account.account_name ? ` ${account.account_name}` : ''}
                    </td>
                    <td className="py-1 text-right font-mono">{account.debit > 0 ? formatAmount(account.debit) : ''}</td>
                    <td className="py-1 text-right font-mono">{account.credit > 0 ? formatAmount(account.credit) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {warned > 0 && <AttnLine>{t('bulk_warning_note', { count: warned })}</AttnLine>}
      <div className="flex items-end gap-4 text-xs text-muted-foreground">
        <p className="min-w-0 flex-1">{t('bulk_confirm_footer')}</p>
        {/* The keys, for a pointer and a keyboard: the second press is Enter too. */}
        <p aria-hidden="true" className="hidden shrink-0 items-center gap-3 md:pointer-fine:flex">
          <span className="inline-flex items-center gap-1">
            <Kbd>⏎</Kbd>
            <span className="ml-0.5">{t('review_keys_approve')}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>Esc</Kbd>
            <span className="ml-0.5">{t('bulk_keys_cancel')}</span>
          </span>
        </p>
      </div>
    </div>
  )
}
