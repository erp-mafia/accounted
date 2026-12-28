'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { useDocumentExtraction } from '@/lib/hooks/use-document-extraction'
import ExtractionStatus from '@/components/ui/extraction-status'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { TD_CLASS, RowSelectCheckbox, HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { invoiceNumberOf } from '@/lib/bookkeeping/invoice-number'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { isImportedTransaction } from '@/lib/transactions/origin'
import { canOfferSplitMatch } from '@/lib/transactions/split-match'
import {
  ArrowsRightLeftIcon,
  DocumentMagnifyingGlassIcon,
  EllipsisHorizontalIcon,
  ExclamationCircleIcon,
  EyeSlashIcon,
  LinkIcon,
  LinkSlashIcon,
  PaperClipIcon,
  PencilIcon,
  ScissorsIcon,
  TrashIcon,
} from '@/components/icons'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import dynamic from 'next/dynamic'
import type { DrawerAction } from './TransactionDrawer'

// The drawer, and the document viewer it carries, load on the first expand:
// the list's own chunk stays free of them.
const TransactionDrawer = dynamic(() => import('./TransactionDrawer').then((m) => m.TransactionDrawer), { ssr: false })
import type { TemplateHue } from '@/lib/bookkeeping/template-group-colors'

/** The top suggestion for an unbooked row, shown in the Kategori cell. */
export interface RowProposal {
  label: string
  hue: TemplateHue
  confidence: number
  /** One line on why, the same words the review header uses. */
  why: string
  /** The person set it in the review (lib/transactions/review-choice.ts): theirs, not a recommendation. */
  own?: boolean
  /** The row's button books it on the click (direct booking allows it); otherwise the click opens the review. */
  direct?: boolean
}

// True when the AI tier is active: gates user-facing strings that promise
// AI behavior. On the free build (document-extraction disabled) we keep the
// upload functional but drop the "AI:n läser dokumentet" promise.
const HAS_AI_EXTRACTION = ENABLED_EXTENSION_IDS.has('document-extraction')
import { TransactionAttachmentIndicator } from './TransactionAttachmentIndicator'
import { canDetachDocument } from './detach-underlag'
import { AccountName } from './AccountName'
import { BUTTON_LABEL_CLASS, COLUMN_SHOWN_CLASS, NARROW_LINE_CLASS, ROW_BADGE_CLASS, ROW_NOTE_CLASS } from './list-widths'
import type { TransactionWithInvoice, CategorizeHandler } from './transaction-types'
import type { BatchAllocationPrefill } from '@/lib/transactions/parts-read'
import type { CashAccount } from '@/types'
import type { TxColumnId } from '@/lib/transactions/columns-v2'
import type { GiroCounterparty } from '@/lib/transactions/giro-counterparty'
import type { SalaryRunToBook } from '@/lib/transactions/salary-run-payouts'
import { bankRowTitle } from '@/lib/transactions/row-title'
import { useGiroText } from './use-giro-text'

interface TransactionInboxCardProps {
  transaction: TransactionWithInvoice
  /** When set, this bank tx looks like the bank side of a 1930↔1630
   *  transfer that the user will later see on /skattekonto. */
  skvCounterpartDate?: string
  /** The row was just booked/ignored/deleted and is animating out during the
   *  page's 350ms removal window: .row-exit fades and collapses it, and
   *  pointer events are off. Instant removal under prefers-reduced-motion. */
  isExiting?: boolean
  processingId: string | null
  isSelected: boolean
  /** Row expansion (concept foldout): controlled by the page so only one
   *  row is open at a time, mirroring the verifikat list. */
  isExpanded: boolean
  onToggleExpand: (id: string) => void
  entityType?: string
  onCategorize: CategorizeHandler
  /** Confirm an auto-detected invoice match (1-click shortcut). */
  onOpenMatchDialog: (transaction: TransactionWithInvoice) => void
  /** Open the manual picker: routes to customer or supplier picker by amount sign. */
  onOpenMatchInvoicePicker: (transaction: TransactionWithInvoice) => void
  /** Open the split-payment allocator (1 tx → N invoices): same direction
   *  detection as the single-pick picker. Optional so legacy callers stay
   *  source-compatible. `prefill` carries the allocations the row's Bankgirot
   *  split suggests (the drawer's "Matcha N fakturor"). */
  onOpenSplitMatch?: (transaction: TransactionWithInvoice, prefill?: BatchAllocationPrefill[]) => void
  /** Open the existing-verifikat matcher: link the bank tx to an already-booked
   *  voucher (salary, Fortnox import, manual entry) with no new bokföring. */
  onOpenMatchVoucher?: (transaction: TransactionWithInvoice) => void
  /** Open the utlägg picker: book this outflow as the repayment of chosen
   *  registered claims (sum must equal the row). Passed only while the company
   *  has open claims, so the item never shows for the companies without any. */
  onOpenMatchExpense?: (transaction: TransactionWithInvoice) => void
  /** Open the attach-underlag dialog: pin an inbox document or a fresh upload
   *  to the transaction (the tx→doc mirror of the Documents view's matcher). */
  onOpenAttachDocument?: (transaction: TransactionWithInvoice) => void
  /** Detach the pinned underlag (DELETE attach-document). Unbooked rows only:
   *  once the doc has propagated onto a verifikation the route answers 409. */
  onDetachDocument?: (transaction: TransactionWithInvoice) => void
  /** The page passes the element that asked, so the picker can open beside it. */
  onOpenCategoryDialog: (transaction: TransactionWithInvoice, anchor?: HTMLElement) => void
  onDelete?: (id: string) => void
  /** Mark the transaction as ignored so it leaves the inbox without a journal entry. */
  onIgnore?: (transaction: TransactionWithInvoice) => void
  /** Open the edit-title dialog. Only wired for editable (unbooked/unmatched) rows. */
  onEditTitle?: (transaction: TransactionWithInvoice) => void
  /** Open the move-to-another-cash-account dialog. Only shown when the company
   *  has more than one enabled cash account (see `cashAccounts`). */
  onMoveCashAccount?: (transaction: TransactionWithInvoice) => void
  /** The company's enabled cash accounts (the page's ?enabled_only=true fetch):
   *  gates the move action, which is pointless with a single account. */
  cashAccounts?: CashAccount[]
  onToggleSelect: (id: string, extend?: boolean) => void
  /** Pre-migration history the imported bokföring already explains: dated
   *  inside its coverage, with unlinked vouchers of the same amount within a
   *  week (GET /api/transactions/migration-coverage). The row carries a quiet
   *  marker steering toward matching rather than re-booking. Date alone is
   *  not enough: it marked rows the old system never booked (crm#1239). */
  preMigration?: boolean
  /** The visible columns (lib/transactions/columns-v2, UI v2 PR 4). */
  columns: ReadonlySet<TxColumnId>
  /** Konto column: bank and account, resolved by the page from cashAccounts. */
  accountLabel?: string | null
  /** Kategori column: a match hint; null shows the "Välj kategori" prompt. */
  categoryLabel?: string | null
  /** Brand icon for the Konto cell (bank, Stripe, Skatteverket). */
  accountLogo?: string | null
  /** The top rule or keyword suggestion, shown in the Kategori cell; Bokför uses it. */
  proposal?: RowProposal | null
  /** Book the row with its proposal (opens the review with the template set). */
  onBookProposal?: (transaction: TransactionWithInvoice) => void
  /** With the booking screen switched on: Bokför on a row without a proposal opens the row there instead of the picker. */
  onOpenBookingScreen?: (transaction: TransactionWithInvoice) => void
  /**
   * The period ("2026-10") of a booked salary run that already pays this row
   * out (lib/transactions/salary-run-payouts.ts, crm#1685): the primary
   * action matches the row to the run's verifikat (onOpenMatchVoucher)
   * instead of booking it again.
   */
  salaryRunPeriod?: string | null
  /**
   * The salary run this row pays, paid through the bank and not booked yet:
   * the primary action opens the run, which is booked first.
   */
  salaryRunToBook?: SalaryRunToBook | null
  onOpenSalaryRun?: (run: SalaryRunToBook) => void
  /** Whose giro number a row that names nobody shows (lib/transactions/giro-counterparty, crm#1204). */
  giroCounterparty?: GiroCounterparty | null
}

/**
 * A bank transaction in the inbox, rendered as a dry-table row (concept scene
 * 10): selection checkbox, the visible columns and the primary action as a
 * quiet pill. A click opens the drawer with the row's detail and full action
 * set; the ⋯ overflow menu stays on the row for one-click access to the same
 * actions.
 */
export default function TransactionInboxCard({
  transaction,
  skvCounterpartDate,
  isExiting = false,
  processingId,
  isSelected,
  isExpanded,
  onToggleExpand,
  onOpenMatchDialog,
  onOpenMatchInvoicePicker,
  onOpenSplitMatch,
  onOpenMatchVoucher,
  onOpenMatchExpense,
  onOpenAttachDocument,
  onDetachDocument,
  onOpenCategoryDialog,
  onDelete,
  onIgnore,
  onEditTitle,
  onMoveCashAccount,
  cashAccounts,
  onToggleSelect,
  preMigration = false,
  columns,
  accountLabel = null,
  categoryLabel = null,
  accountLogo = null,
  proposal = null,
  onBookProposal,
  onOpenBookingScreen,
  salaryRunPeriod = null,
  salaryRunToBook = null,
  onOpenSalaryRun,
  giroCounterparty = null,
}: TransactionInboxCardProps) {
  const show = (c: TxColumnId) => columns.has(c)
  const t = useTranslations('tx_inbox_card')
  const giroText = useGiroText()
  const tDetach = useTranslations('tx_detach')
  const tMethod = useTranslations('tx_method')
  // Radix' onCheckedChange carries no mouse event, so the shift state is
  // captured from the click that precedes it (Radix composes our onClick
  // before its own handler) and read back when the toggle fires.
  const shiftHeld = useRef(false)
  // Attaching underlag is a write: hide the affordance from viewers so they
  // don't dead-end on a 403 (mirrors the gate in TransactionHistoryList).
  const { canWrite, lockedTitle } = useViewerLock()
  const isProcessing = processingId === transaction.id
  const isDisabled = processingId !== null && processingId !== transaction.id
  const isIncome = transaction.amount > 0
  // Optimistic override: flips the indicator to "attached" as soon as the
  // upload POST succeeds, without waiting for the parent to refetch. The
  // next parent refresh will sync; in the meantime the user sees the
  // correct visual state immediately. Same hook handles agent-chat uploads
  // via the Accounted:transaction-document-linked window event (AgentChat
  // dispatches it after /api/agent/upload returns).
  const [optimisticDocumentId, setOptimisticDocumentId] = useState<string | null>(null)
  useEffect(() => {
    function onLinked(e: Event) {
      const detail = (e as CustomEvent<{ transaction_id?: string; document_id?: string }>).detail
      if (!detail || detail.transaction_id !== transaction.id || !detail.document_id) return
      setOptimisticDocumentId(detail.document_id)
    }
    // Detach (page handler) drops the override too, or the indicator would
    // keep showing a doc the row no longer carries.
    function onUnlinked(e: Event) {
      const detail = (e as CustomEvent<{ transaction_id?: string }>).detail
      if (!detail || detail.transaction_id !== transaction.id) return
      setOptimisticDocumentId(null)
    }
    window.addEventListener('Accounted:transaction-document-linked', onLinked)
    window.addEventListener('Accounted:transaction-document-unlinked', onUnlinked)
    return () => {
      window.removeEventListener('Accounted:transaction-document-linked', onLinked)
      window.removeEventListener('Accounted:transaction-document-unlinked', onUnlinked)
    }
  }, [transaction.id])
  const attachedDocumentId =
    optimisticDocumentId ?? (transaction as { document_id?: string | null }).document_id ?? null
  // Only poll extraction status for documents the user attached during THIS
  // session. Pre-existing attached docs from prior sessions wouldn't change
  // status during this view, and polling them would be wasted requests.
  // Gated on HAS_AI_EXTRACTION so the free tier doesn't poll an endpoint
  // whose pipeline never runs.
  const extraction = useDocumentExtraction(
    HAS_AI_EXTRACTION ? optimisticDocumentId : null,
  )

  const hasInvoiceMatch = !!transaction.potential_invoice && !transaction.invoice_id
  const hasSupplierInvoiceMatch =
    !!transaction.potential_supplier_invoice && !transaction.supplier_invoice_id
  // Skatteverkets ROT/RUT-utbetalning for one or several open begäran: same
  // 1-click shortcut as an invoice match, confirmed in its own dialog.
  const rotRutRequests = transaction.potential_rot_rut_payout?.requests ?? []
  const hasRotRutPayoutMatch = rotRutRequests.length > 0 && !transaction.journal_entry_id
  // A transfer that repays one person's registered utlägg to the öre: same
  // 1-click shortcut, confirmed in its own dialog.
  const hasExpensePayoutMatch = !!transaction.potential_expense_payout && !transaction.journal_entry_id
  const isUncategorized = transaction.is_business === null && !transaction.journal_entry_id
  const selectable = isUncategorized && canWrite
  // Unbooked rows are still actionable (match, split, edit, categorize): that
  // includes imported bank rows, which are the whole point of the inbox.
  const isUnbooked = !transaction.journal_entry_id
  // ...but only rows the USER created in the app may be deleted. Imported rows
  // (bank sync / CSV) are ignore-only: mirrors the server guard in
  // DELETE /api/transactions/[id]. See lib/transactions/origin.ts.
  const canDelete = isUnbooked && !isImportedTransaction(transaction)
  // Title is editable only on a mutable staging row: not booked and not
  // confirmed-matched. Mirrors the server-side gate in PATCH /api/transactions/[id].
  const isTitleEditable =
    !transaction.journal_entry_id && !transaction.invoice_id && !transaction.supplier_invoice_id
  const originalName = transaction.original_description

  const skvCounterpartLabel = t('skv_counterpart')

  const matchLabel = hasInvoiceMatch
    ? t('match_invoice_btn', { number: invoiceNumberOf(transaction.potential_invoice!) ?? '' })
    : hasSupplierInvoiceMatch
      ? t('match_supplier_invoice_btn', {
          number: transaction.potential_supplier_invoice!.supplier_invoice_number ?? '',
        })
      : hasRotRutPayoutMatch
        ? rotRutRequests.length === 1
          ? t('match_rot_rut_payout_btn', { name: rotRutRequests[0].name })
          : t('match_rot_rut_payout_set_btn', { count: rotRutRequests.length })
        : hasExpensePayoutMatch
          ? t('match_expense_payout_btn', { name: transaction.potential_expense_payout!.claimant_name })
          : null

  // A booked salary run's net pay: matched to the run's verifikat in the
  // existing-verifikat matcher, which opens with it picked; booking the row
  // again would count the salary twice.
  const salaryRunLabel =
    salaryRunPeriod && isUnbooked && onOpenMatchVoucher
      ? t('match_salary_run_btn', { period: salaryRunPeriod })
      : null
  // A run the bank has paid and nobody has booked: booked on its own page,
  // and the row is matched to its verifikat after that.
  const salaryToBookLabel =
    !salaryRunLabel && salaryRunToBook && isUnbooked && onOpenSalaryRun
      ? t('book_salary_run_btn', { period: salaryRunToBook.period })
      : null

  // Primary action: invoice/supplier-invoice match keeps the 1-click
  // shortcut, then a salary run's payout (the run first, when it is not
  // booked yet); otherwise the user opens the template picker, or the
  // booking screen where it is switched on.
  // Rendered as the row-level quiet pill AND as the drawer's leading pill.
  const runPrimary = (anchor?: HTMLElement) => {
    if (matchLabel) onOpenMatchDialog(transaction)
    else if (salaryRunLabel && onOpenMatchVoucher) onOpenMatchVoucher(transaction)
    else if (salaryToBookLabel && salaryRunToBook && onOpenSalaryRun) onOpenSalaryRun(salaryRunToBook)
    else if (proposal && onBookProposal) onBookProposal(transaction)
    else if (onOpenBookingScreen) onOpenBookingScreen(transaction)
    else onOpenCategoryDialog(transaction, anchor)
  }
  // A bare "Bokför" only where the click books; a click that opens the
  // review or the booking screen says so, so nobody fears it.
  const namedLabel = matchLabel ?? salaryRunLabel ?? salaryToBookLabel
  const primaryLabel = namedLabel ?? (proposal?.direct ? t('book') : t('review_and_book'))
  // What the row's button says while the list is too narrow for the whole
  // label; the Kategori cell, the drawer and the click say the rest. The hover
  // does not: the label names people and invoices, and a session replay
  // records a title unmasked.
  // Repaying a person's utlägg books a new verifikat, so it is not "Matcha".
  const repaysExpense = hasExpensePayoutMatch && !hasInvoiceMatch && !hasSupplierInvoiceMatch && !hasRotRutPayoutMatch
  const shortLabel =
    !repaysExpense && (matchLabel || salaryRunLabel) ? t('match') : namedLabel || !proposal?.direct ? t('review') : null
  const labelClass = BUTTON_LABEL_CLASS[matchLabel && !hasInvoiceMatch ? 'long' : 'normal']

  // Manual invoice-match affordance. Hidden once an auto-detected match is
  // already shown as the primary button: having both makes the row noisy.
  const showInvoiceMatchButton =
    isUnbooked && !hasInvoiceMatch && !hasSupplierInvoiceMatch && !hasRotRutPayoutMatch && !hasExpensePayoutMatch

  const invoiceMatchLabel = isIncome
    ? t('match_customer_invoice')
    : t('match_supplier_invoice')

  const splitMatchLabel = isIncome
    ? t('split_income')
    : t('split_expense')

  // Secondary row actions live twice, deliberately: in the drawer and in the
  // row's ⋯ overflow menu for one-click use.
  // "Matcha mot befintlig verifikation": link to an already-booked voucher.
  // Available on any unbooked row (income or expense), independent of whether an
  // invoice match was auto-detected: the user may want to point the bank line at
  // an existing salary/Fortnox/manual voucher instead of confirming a payment.
  const showMatchVoucherItem = isUnbooked && !!onOpenMatchVoucher
  const showMatchExpenseItem = isUnbooked && !isIncome && !!onOpenMatchExpense && !hasExpensePayoutMatch
  // "Matcha mot underlag": pin an inbox doc / fresh upload to the tx. The
  // tx→doc mirror of the Documents view's "Matcha mot transaktion".
  const showAttachDocumentItem = isUnbooked && canWrite && !!onOpenAttachDocument
  // Same gate as attach, plus an actual pin to remove.
  const showDetachDocumentItem =
    showAttachDocumentItem &&
    canDetachDocument({
      isBooked: !isUnbooked,
      canWrite,
      documentId: attachedDocumentId,
      hasHandler: !!onDetachDocument,
    })
  // Not gated on the invoice suggestion: one payment for several invoices is
  // exactly when the matcher still suggests a single one (see split-match.ts).
  const showSplitItem =
    canOfferSplitMatch({ isUnbooked, hasRotRutPayoutMatch, hasExpensePayoutMatch }) && !!onOpenSplitMatch
  const showEditItem = isTitleEditable && !!onEditTitle
  // Moving between cash accounts only makes sense with somewhere to move TO,
  // and only for rows the server would accept: same movable gate as the title
  // (not booked, not confirmed-matched: mirrors PATCH .../cash-account).
  const showMoveAccountItem =
    isTitleEditable && canWrite && (cashAccounts?.length ?? 0) > 1 && !!onMoveCashAccount
  const showIgnoreItem = isUnbooked && isImportedTransaction(transaction) && !!onIgnore
  const showDeleteItem = canDelete && !!onDelete
  // Every item in the menu writes: a read-only member gets no menu.
  const showOverflowMenu =
    canWrite &&
    (showInvoiceMatchButton || showMatchVoucherItem || showMatchExpenseItem || showAttachDocumentItem || showSplitItem || showEditItem || showMoveAccountItem || showIgnoreItem || showDeleteItem)

  // Pre-migration history row the imported bokföring explains: it carries a
  // quiet marker steering toward matching rather than re-booking.
  const isPreMigration = preMigration
  // The Bankgirot split behind the row (bank_transaction_parts), counted by
  // the list fetch: a quiet marker; the parts themselves are in the drawer.
  const partsCount = transaction.parts_count?.[0]?.count ?? 0

  // The overflow actions as data: the row's ⋯ menu and the drawer render
  // the same list, in the same order, from one place.
  const overflowItems: DrawerAction[] = []
  if (showInvoiceMatchButton)
    overflowItems.push({ key: 'invoice', label: invoiceMatchLabel, icon: LinkIcon, onSelect: () => onOpenMatchInvoicePicker(transaction), prominent: true })
  if (showMatchVoucherItem)
    overflowItems.push({ key: 'voucher', label: t('match_voucher_btn'), icon: DocumentMagnifyingGlassIcon, onSelect: () => onOpenMatchVoucher!(transaction) })
  if (showMatchExpenseItem)
    overflowItems.push({ key: 'expense', label: t('match_expense_btn'), icon: DocumentMagnifyingGlassIcon, onSelect: () => onOpenMatchExpense!(transaction) })
  if (showAttachDocumentItem)
    overflowItems.push({ key: 'attach', label: t('attach_document_btn'), icon: PaperClipIcon, onSelect: () => onOpenAttachDocument!(transaction) })
  if (showDetachDocumentItem)
    overflowItems.push({ key: 'detach', label: tDetach('menu_item'), icon: LinkSlashIcon, onSelect: () => onDetachDocument!(transaction) })
  if (showSplitItem) overflowItems.push({ key: 'split', label: splitMatchLabel, icon: ScissorsIcon, onSelect: () => onOpenSplitMatch!(transaction) })
  if (showEditItem) overflowItems.push({ key: 'edit', label: t('edit_title_aria'), icon: PencilIcon, onSelect: () => onEditTitle!(transaction) })
  if (showMoveAccountItem)
    overflowItems.push({ key: 'move', label: t('move_account_btn'), icon: ArrowsRightLeftIcon, onSelect: () => onMoveCashAccount!(transaction) })
  const dangerItems: DrawerAction[] = []
  if (showIgnoreItem) dangerItems.push({ key: 'ignore', label: t('ignore_btn'), icon: EyeSlashIcon, onSelect: () => onIgnore!(transaction) })
  if (showDeleteItem) dangerItems.push({ key: 'delete', label: t('delete_aria'), icon: TrashIcon, onSelect: () => onDelete!(transaction.id), destructive: true })
  const showDangerSeparator =
    (showIgnoreItem || showDeleteItem) && (showMatchVoucherItem || showAttachDocumentItem || showSplitItem || showEditItem || showMoveAccountItem)

  // Every row opens the drawer, which always has something to show. An
  // exiting row's drawer closes with it.
  const expanded = isExpanded && !isExiting

  return (
    <>
      <tr
        data-tx-id={transaction.id}
        className={cn(
          'group transition-colors duration-150',
          'cursor-pointer',
          expanded ? 'bg-secondary/25' : 'hover:bg-secondary/35',
          isSelected && 'bg-secondary/40',
          isDisabled && 'opacity-50',
          isExiting && 'row-exit',
        )}
        // .row-exit only blocks pointer input; `inert` also drops keyboard
        // focus and activation (row expand, Bokför, the ⋯ menu) during the
        // 350ms removal window.
        inert={isExiting || undefined}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => onToggleExpand(transaction.id)}
        onKeyDown={(e) => {
          // Only when the row itself is focused: Enter/Space on a nested
          // control (Bokför, ⋯, checkbox) bubbles here, and preventDefault
          // would cancel the button's keyboard activation.
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggleExpand(transaction.id)
          }
        }}
      >
        {/* Always-visible selection checkbox (concept .cb) in a real first
            column: the full-bleed panel has no margin for it to hang in. */}
        <td
          className={cn(TD_CLASS, 'select-none', 'w-7 !pl-0 !pr-2')}
          onClick={(e) => e.stopPropagation()}
        >
          {selectable && (
            <RowSelectCheckbox
              checked={isSelected}
              onClick={(e) => {
                shiftHeld.current = e.shiftKey
              }}
              onCheckedChange={() => onToggleSelect(transaction.id, shiftHeld.current)}
              aria-label={t('select_aria')}
              className="block"
            />
          )}
        </td>
        {/* Datum, Kategori and Konto show where the list has room for them
            (list-widths.ts); the drawer shows all three, and in the narrowest
            lists the date is a line under the description. */}
        {show('date') && (
          <td className={cn(TD_CLASS, COLUMN_SHOWN_CLASS.date, '!pl-0 whitespace-nowrap date-figures text-muted-foreground')}>
            {formatDate(transaction.date)}
          </td>
        )}
        {/* overflow-hidden: the underlag marker does not truncate, so in a
            list too narrow for it the cell must clip instead of painting
            over the Belopp column. */}
        <td className={cn(TD_CLASS, 'max-w-0 w-full overflow-hidden')}>
          <span className="row-collapsible flex min-w-0 items-center gap-2">
            <span className="truncate">{bankRowTitle(transaction)}</span>
            {/* Derived, beside the bank's text: whose giro the row shows. */}
            {giroCounterparty && (
              <span className={cn(ROW_NOTE_CLASS, 'max-w-[16rem]')} title={giroText.sentence(giroCounterparty)}>
                {giroText.short(giroCounterparty)}
              </span>
            )}
            {/* In a narrow list the marker is on the line below, with the date:
                beside the title it left only a few letters of the description. */}
            <span className="hidden @xl:contents">
              <TransactionAttachmentIndicator documentId={attachedDocumentId} labelClassName="hidden @[62rem]:inline" />
            </span>
            {/* The notes below give way before the name does, and a phone has
                none of them; the drawer says it all (TransactionHistoryList
                draws its notes the same way). */}
            {transaction.title_edited_at && (
              <span
                className={ROW_NOTE_CLASS}
                title={originalName ? t('original_name_tooltip', { name: originalName }) : undefined}
              >
                {t('edited_badge')}
              </span>
            )}
            {skvCounterpartDate && (
              <Badge variant="warning" className={cn(ROW_BADGE_CLASS, 'h-4 gap-1 px-1.5 py-0 text-xs')} title={skvCounterpartLabel}>
                <ExclamationCircleIcon className="h-3 w-3 shrink-0" />
                <span className="truncate">{skvCounterpartLabel}</span>
              </Badge>
            )}
            {/* Quiet pre-migration marker (muted text, not a chip: it is
                context, not an exception state). */}
            {isPreMigration && (
              <span className={ROW_NOTE_CLASS}>{t('pre_migration_marker')}</span>
            )}
            {partsCount > 1 && (
              <span className={ROW_NOTE_CLASS}>{t('parts_hint', { count: partsCount })}</span>
            )}
            {/* A Stripe sale's two countries, kept apart: they can differ. */}
            {(transaction.billing_country || transaction.card_country) && (
              <span className={ROW_NOTE_CLASS} title={t('buyer_countries_title')}>
                {[
                  transaction.billing_country ? t('buyer_country_billing', { code: transaction.billing_country }) : null,
                  transaction.card_country ? t('buyer_country_card', { code: transaction.card_country }) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
            {/* A sale Stripe made as the seller: its VAT is Stripe's, not the buyer country's. */}
            {transaction.stripe_managed_payments && (
              <span className={ROW_NOTE_CLASS} title={t('managed_payments_title')}>
                {t('managed_payments_marker')}
              </span>
            )}
          </span>
          {/* A narrow list has no Datum column: the date and the underlag marker are
              a line under the description, as on the rows under Alla. */}
          <span className={NARROW_LINE_CLASS}>
            {show('date') && <span className="date-figures">{formatDate(transaction.date)}</span>}
            <TransactionAttachmentIndicator documentId={attachedDocumentId} labelClassName="hidden" />
          </span>
        </td>
        {columns.has('category') && (
          <td className={cn(TD_CLASS, COLUMN_SHOWN_CLASS.category, 'whitespace-nowrap')} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={cn(
                'inline-flex max-w-[min(16rem,18cqw)] items-center gap-1.5 rounded-md border border-border px-3 py-0.5 text-xs transition-colors duration-150',
                categoryLabel || proposal
                  ? 'text-foreground hover:bg-secondary/60'
                  : 'text-muted-foreground hover:text-foreground',
              )}
              onClick={(e) => onOpenCategoryDialog(transaction, e.currentTarget)}
              disabled={!canWrite || isProcessing || isDisabled}
              title={
                lockedTitle ??
                (!categoryLabel && proposal
                  ? proposal.own
                    ? proposal.why
                    : t('proposal_title', { label: proposal.label, percent: Math.round(proposal.confidence * 100) })
                  : undefined)
              }
            >
              <span className="truncate">{categoryLabel ?? proposal?.label ?? t('category_pick')}</span>
            </button>
          </td>
        )}
        {columns.has('account') && (
          <td className={cn(TD_CLASS, COLUMN_SHOWN_CLASS.account, 'whitespace-nowrap text-muted-foreground')}>
            <span className="inline-flex items-center gap-2">
              {accountLogo && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={accountLogo} alt="" className="h-4 w-4 shrink-0 rounded-sm object-contain" />
              )}
              <AccountName label={accountLabel} />
            </span>
          </td>
        )}
        {show('amount') && (
          <td
            className={cn(
              TD_CLASS,
              'whitespace-nowrap text-right tabular-nums rr-mask',
              isIncome && 'text-success',
            )}
          >
            {isIncome ? '+' : ''}
            {formatRowAmount(transaction.amount, transaction.currency)}
          </td>
        )}
        <td className={cn(TD_CLASS, 'relative whitespace-nowrap py-2 text-right')}>
          <span className="row-collapsible inline-flex items-center justify-end gap-2">
            {/* Stil v3 polish P1: Bokför is the routine row action, quiet until
                the row is hovered; a match (Matcha faktura 1043) needs a look,
                so it keeps the raised button. */}
            <Button
              variant={matchLabel ? 'outline' : 'row-primary'}
              onClick={(e) => {
                e.stopPropagation()
                runPrimary(e.currentTarget)
              }}
              disabled={!canWrite || isDisabled}
              title={lockedTitle}
              loading={isProcessing}
            >
              {shortLabel ? (
                <>
                  <span className={labelClass.short}>{shortLabel}</span>
                  <span className={labelClass.whole}>{primaryLabel}</span>
                </>
              ) : (
                primaryLabel
              )}
            </Button>
            {/* The ⋯ menu hides on a phone (below sm): a tap on the row
                opens the drawer, which lists the same actions. */}
            {showOverflowMenu && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className={cn('text-muted-foreground hover:text-foreground data-[state=open]:opacity-100', HOVER_REVEAL_CLASS, 'hidden sm:inline-flex')}
                    onClick={(e) => e.stopPropagation()}
                    aria-label={t('more_actions_aria')}
                    title={t('more_actions_aria')}
                    disabled={isProcessing || isDisabled}
                  >
                    <EllipsisHorizontalIcon className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-[14rem]">
                  {overflowItems.map((item) => (
                    <DropdownMenuItem
                      key={item.key}
                      onClick={(e) => {
                        e.stopPropagation()
                        item.onSelect()
                      }}
                    >
                      <item.icon className="h-4 w-4" />
                      {item.label}
                    </DropdownMenuItem>
                  ))}
                  {showDangerSeparator && <DropdownMenuSeparator />}
                  {dangerItems.map((item) => (
                    <DropdownMenuItem
                      key={item.key}
                      className={item.destructive ? 'text-destructive focus:text-destructive' : undefined}
                      onClick={(e) => {
                        e.stopPropagation()
                        item.onSelect()
                      }}
                    >
                      <item.icon className="h-4 w-4" />
                      {item.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </span>
        </td>
      </tr>
      {expanded &&
        createPortal(
          <TransactionDrawer
            transaction={transaction}
            accountLabel={accountLabel}
            categoryLabel={categoryLabel ?? proposal?.label ?? null}
            proposalWhy={!categoryLabel && proposal ? proposal.why : null}
            proposalOwn={!categoryLabel && !!proposal?.own}
            accountLogo={accountLogo}
            primaryLabel={primaryLabel}
            onPrimary={(anchor) => runPrimary(anchor)}
            onOpenCategory={(anchor) => onOpenCategoryDialog(transaction, anchor)}
            actions={canWrite ? [...overflowItems, ...dangerItems] : []}
            methodLabel={transaction.transaction_method ? tMethod(transaction.transaction_method) : null}
            originalName={originalName ?? null}
            skvCounterpartDate={skvCounterpartDate}
            isPreMigration={isPreMigration}
            giroCounterparty={giroCounterparty}
            attachedDocumentId={attachedDocumentId}
            onMatchParts={showSplitItem && canWrite ? (prefill) => onOpenSplitMatch!(transaction, prefill) : undefined}
            extra={
              HAS_AI_EXTRACTION && (extraction.status === 'running' || extraction.status === 'failed') ? (
                <ExtractionStatus status={extraction.status} elapsedMs={extraction.elapsedMs} />
              ) : null
            }
            // The drawer's category, primary and attach controls lock for a read-only member.
            processing={isProcessing || !canWrite}
            onClose={() => onToggleExpand(transaction.id)}
          />,
          document.body,
        )}
    </>
  )
}
