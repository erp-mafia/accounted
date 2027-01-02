'use client'

import { useState } from 'react'
import { RowActionSplit, ROW_ACTION_MIN_WIDTH_CLASS } from './RowActionSplit'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { DataListEmpty } from '@/components/ui/data-list'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { TH_CLASS, TD_CLASS, QUIET_LINK_CLASS, HOVER_REVEAL_CLASS, SortableTh } from '@/components/ui/dry-table'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { invoiceNumberOf } from '@/lib/bookkeeping/invoice-number'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { embeddedVoucherLabel, getLinkedJournalEntryIds } from '@/lib/transactions/is-booked'
import { listedRowVouchers } from '@/lib/transactions/listed-row-vouchers'
import { isImportedTransaction } from '@/lib/transactions/origin'
import { bankRowCategoryLabel } from '@/lib/transactions/row-category-label'
import {
  bankRowMatchesHistoryFilter,
  skattekontoRowMatchesHistoryFilter,
} from '@/lib/transactions/history-filter'
import { bankRowMatchesSearch, rowSearchQuery, skattekontoRowMatchesSearch } from '@/lib/lists/row-search'
import {
  ArrowsRightLeftIcon,
  BuildingLibraryIcon,
  DocumentMagnifyingGlassIcon,
  DocumentTextIcon,
  EllipsisHorizontalIcon,
  LinkIcon,
  LinkSlashIcon,
  PaperClipIcon,
  TrashIcon,
} from '@/components/icons'
import { TransactionAttachmentIndicator } from './TransactionAttachmentIndicator'
import { BUTTON_LABEL_CLASS, NARROW_LINE_CLASS, ROW_BADGE_CLASS, ROW_NOTE_CLASS } from './list-widths'
import { suggestedMatchDialog } from './potential-matches'
import { WithCorrection } from '@/components/bookkeeping/WithCorrection'
import { VoucherPeekLink } from '@/components/bookkeeping/VoucherPeekLink'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { canDetachDocument } from './detach-underlag'
import type { JeUnderlagStatus } from '@/lib/transactions/underlag-status'
import type { TransactionWithInvoice, HistoryFilter, SourceFilter } from './transaction-types'
import type { GiroCounterparty } from '@/lib/transactions/giro-counterparty'
import { bankRowTitle } from '@/lib/transactions/row-title'
import { compareTxRows, type TxSort, type TxSortColumn } from '@/lib/lists/list-sort'
import { useGiroText } from './use-giro-text'
import type {
  SkattekontoTransactionWithSuggestion,
  StoredSkattekontoTransaction,
} from '@/types/skatteverket'

/**
 * A row in a narrow list (below @xl, 576px): a phone, or a tablet beside the
 * two menus. With every column in place the table was wider than its box:
 * Granska, the verifikat link and the menu lay outside the screen, and a marker
 * took the description's whole place. There the date, the status word, the
 * invoice a row may match and the marker are a line under the description, as
 * the date is on the unbooked Skattekonto rows, and the last column holds the
 * actions only (NARROW_LINE_CLASS). The list's own width decides, not the
 * screen's: see list-widths.ts.
 */
const DATE_CELL_CLASS = cn(TD_CLASS, 'hidden !pl-0 whitespace-nowrap date-figures text-muted-foreground @xl:table-cell')
const DESCRIPTION_CELL_CLASS = cn(TD_CLASS, 'max-w-0 w-full overflow-hidden @max-xl:pl-0')

type HistoryRow =
  | { source: 'bank'; date: string; amount: number; data: TransactionWithInvoice }
  | { source: 'skatteverket'; date: string; amount: number; data: SkattekontoTransactionWithSuggestion }

interface TransactionHistoryListProps {
  transactions: TransactionWithInvoice[]
  skvRows?: SkattekontoTransactionWithSuggestion[]
  /** Rows animating out during the page's 350ms removal window (delete):
   *  rendered with .row-exit so the departure is visible, not a hard jump. */
  exitingIds?: Set<string>
  searchTerm?: string
  /** Empties the page's search (the no-hits line's "Rensa sökningen"). */
  onClearSearch?: () => void
  /** The Datum/Belopp sort, held by the page: it also orders the paged window. */
  sort: TxSort
  onSort: (column: TxSortColumn) => void
  /** Page-level source chip selection (the toolbar ContextPicker on
   *  /transactions, shared with the inbox mode). */
  sourceFilter: SourceFilter
  /** The Alla/Företag/Privat/Ignorerade chip. Held by the page so the ignore
   *  toast can open Ignorerade directly. */
  filter: HistoryFilter
  onFilterChange: (filter: HistoryFilter) => void
  /** Restore an ignored bank row (DELETE /api/transactions/[id]/ignore). */
  onUnignore?: (id: string) => void
  /** Underlag status per journal_entry_id (computeJeUnderlagStatus): drives
   *  the per-row "Underlag"/"Underlag saknas" badges on booked rows. */
  jeUnderlagStatus?: Record<string, JeUnderlagStatus>
  /** The verifikat a rule booked on its own: their rows say so where the others say Bokförd. */
  ruleBookedIds?: ReadonlySet<string>
  onOpenMatchDialog: (transaction: TransactionWithInvoice) => void
  onOpenCategoryDialog: (transaction: TransactionWithInvoice) => void
  /** Bokför opens the row on the booking screen, as in Obokförda, when the page hands this (the screen is switched on). */
  onOpenBookingScreen?: (transaction: TransactionWithInvoice) => void
  /** Open the attach-underlag dialog (pin an inbox doc / fresh upload). */
  onOpenAttachDocument?: (transaction: TransactionWithInvoice) => void
  /** Detach the pinned underlag. Unbooked rows only (see canDetachDocument). */
  onDetachDocument?: (transaction: TransactionWithInvoice) => void
  /** Open the match-against-existing-voucher dialog. Unbooked rows can end up
   *  here (not in the inbox) when is_business is already set, e.g. after a
   *  voucher was removed without a full uncategorize; without this item such
   *  rows have no path back to voucher matching. */
  onOpenMatchVoucher?: (transaction: TransactionWithInvoice) => void
  onDelete?: (id: string) => void
  onSkvBokfor?: (row: StoredSkattekontoTransaction) => void
  onSkvMatch?: (row: StoredSkattekontoTransaction) => void
  hasMore?: boolean
  isLoadingMore?: boolean
  /** The last page could not be read: the button says so and becomes the retry. */
  loadMoreFailed?: boolean
  onLoadMore?: () => void
  /** "Sök i alla": pages until every row is loaded, so a search covers them all. */
  onLoadAll?: () => void
  /** The pages for "Sök i alla" are being read. */
  isLoadingAll?: boolean
  /** Whose giro number a row that names nobody shows (lib/transactions/giro-counterparty, crm#1204). */
  giroCounterpartyFor?: (transaction: TransactionWithInvoice) => GiroCounterparty | null
}

/**
 * "Alla" view: every transaction (booked and not), rendered in the same
 * dry-table language as the inbox so the two modes read as one page.
 * Bokförd is the normal state (muted text; a row a rule booked on its own
 * reads Bokförd av regel); an unbooked row shows its
 * action (Bokför, Matcha) and nothing else, one signal per row; an ignored
 * row says Ignorerad and offers Återställ.
 */
export default function TransactionHistoryList({
  transactions,
  skvRows = [],
  exitingIds,
  searchTerm = '',
  onClearSearch,
  sort,
  onSort,
  sourceFilter,
  filter,
  onFilterChange,
  onUnignore,
  jeUnderlagStatus,
  ruleBookedIds,
  onOpenMatchDialog,
  onOpenCategoryDialog,
  onOpenBookingScreen,
  onOpenAttachDocument,
  onDetachDocument,
  onOpenMatchVoucher,
  onDelete,
  onSkvBokfor,
  onSkvMatch,
  hasMore,
  isLoadingMore,
  loadMoreFailed = false,
  onLoadMore,
  onLoadAll,
  isLoadingAll = false,
  giroCounterpartyFor,
}: TransactionHistoryListProps) {
  const t = useTranslations('tx_history')
  const tCommon = useTranslations('common')

  // Which chip shows which row: lib/transactions/history-filter. The search
  // finds a row as the inbox's does (lib/lists/row-search).
  const query = rowSearchQuery(searchTerm)
  const bankFiltered = transactions.filter((tx) => {
    if (
      sourceFilter.startsWith('acct:') &&
      tx.cash_account_id !== sourceFilter.slice('acct:'.length)
    ) {
      return false
    }
    if (sourceFilter === 'bank:other' && tx.cash_account_id != null) return false
    return bankRowMatchesSearch(tx, query) && bankRowMatchesHistoryFilter(tx, filter)
  })

  const skvFiltered = skvRows.filter((r) => {
    if (!skattekontoRowMatchesHistoryFilter(r, filter)) return false
    return skattekontoRowMatchesSearch(r, query)
  })

  const merged: HistoryRow[] = []
  if (sourceFilter !== 'skatteverket') {
    for (const tx of bankFiltered) {
      merged.push({ source: 'bank', date: tx.date, amount: tx.amount, data: tx })
    }
  }
  // Skattekonto rows belong to no cash account: any bank-side narrowing
  // ('bank', 'bank:other', 'acct:<id>') hides them.
  if (sourceFilter === 'all' || sourceFilter === 'skatteverket') {
    for (const r of skvFiltered) {
      merged.push({ source: 'skatteverket', date: r.transaktionsdatum, amount: r.belopp_skatteverket, data: r })
    }
  }
  merged.sort((a, b) => {
    const bySort = compareTxRows(a, b, sort)
    if (bySort !== 0) return bySort
    if (a.source === b.source) return 0
    return a.source === 'bank' ? -1 : 1
  })

  const filtered = merged

  // Older bank rows are still unread (Ladda fler pages them): the scopes
  // the pagination can change. Under a search, the list says what the search
  // covered and offers the rest, instead of "nothing matches" about rows it
  // has not read.
  const pagesLeft = !!hasMore && sourceFilter !== 'skatteverket' && filter !== 'ignored'
  const searchIsPartial = !!query && pagesLeft && !!onLoadAll

  const FILTERS: Array<{ key: HistoryFilter; labelKey: string }> = [
    { key: 'all', labelKey: 'filter_all' },
    { key: 'business', labelKey: 'filter_business' },
    { key: 'private', labelKey: 'filter_private' },
    { key: 'ignored', labelKey: 'filter_ignored' },
  ]

  return (
    <div className="space-y-4">
      {/* Business/private/ignored seg; the source chip lives in the page toolbar. */}
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          value={filter}
          onChange={onFilterChange}
          options={FILTERS.map(({ key, labelKey }) => ({ value: key, label: t(labelKey) }))}
        />
      </div>

      {filtered.length === 0 && searchIsPartial ? null : filtered.length === 0 && query ? (
        // No hits for the search: one muted line in the list, not a block.
        <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
          <span>{t('empty_search')}</span>
          {onClearSearch && (
            <Button variant="link" onClick={onClearSearch}>
              {tCommon('clear_search')}
            </Button>
          )}
        </div>
      ) : filtered.length === 0 ? (
        <DataListEmpty
          icon={<ArrowsRightLeftIcon className="h-5 w-5" />}
          title={t('empty_title')}
          description={filter === 'ignored' ? t('empty_ignored') : t('empty_filter')}
        />
      ) : (
        /* Negative margin + matching padding: keeps the columns flush with
           the page edges (mirrors the inbox table on the transactions page).
           @container: the row's booking label fits itself to the table's width. */
        <div className="@container -mx-4 overflow-x-auto px-2 md:-mx-6 md:px-4">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={cn(TH_CLASS, 'w-0 !p-0')} aria-hidden="true"></th>
                {/* In a narrow list this heads the description, whose second line is the date. */}
                <SortableTh
                  label={t('th_date')}
                  direction={sort.column === 'date' ? sort.direction : null}
                  onSort={() => onSort('date')}
                  className="!pl-0"
                />
                <th className={cn(TH_CLASS, 'hidden w-full @xl:table-cell')}>{t('th_description')}</th>
                <SortableTh
                  label={t('th_amount')}
                  direction={sort.column === 'amount' ? sort.direction : null}
                  onSort={() => onSort('amount')}
                  className="text-right"
                  align="right"
                />
                <th className={cn(TH_CLASS, 'text-right !pr-0')}>{t('th_status')}</th>
              </tr>
            </thead>
            <tbody className="stagger-enter">
              {filtered.map((item) =>
                item.source === 'bank' ? (
                  <BankHistoryRow
                    key={`bank-${item.data.id}`}
                    transaction={item.data}
                    isExiting={exitingIds?.has(item.data.id) ?? false}
                    jeUnderlagStatus={jeUnderlagStatus}
                    ruleBookedIds={ruleBookedIds}
                    onOpenMatchDialog={onOpenMatchDialog}
                    onOpenCategoryDialog={onOpenCategoryDialog}
                    onOpenBookingScreen={onOpenBookingScreen}
                    onOpenAttachDocument={onOpenAttachDocument}
                    onDetachDocument={onDetachDocument}
                    onOpenMatchVoucher={onOpenMatchVoucher}
                    onDelete={onDelete}
                    onUnignore={onUnignore}
                    giroCounterparty={giroCounterpartyFor?.(item.data) ?? null}
                  />
                ) : (
                  <SkattekontoHistoryRow
                    key={`skv-${item.data.id}`}
                    row={item.data}
                    onBokfor={onSkvBokfor}
                    onMatch={onSkvMatch}
                  />
                ),
              )}
            </tbody>
          </table>
        </div>
      )}

      {searchIsPartial && (
        // Where the first row would be when nothing matched, under the hits
        // otherwise: one muted line, as the no-hits line.
        <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
          <span className="tabular-nums" role={loadMoreFailed && !isLoadingAll ? 'alert' : undefined}>
            {loadMoreFailed && !isLoadingAll
              ? t('load_more_failed')
              : filtered.length === 0
                ? t('search_partial_none', { count: transactions.length })
                : t('search_partial', { count: transactions.length })}
          </span>
          <Button variant="link" onClick={onLoadAll} loading={isLoadingAll}>
            {isLoadingAll ? t('loading_more') : loadMoreFailed ? tCommon('retry') : t('search_all')}
          </Button>
          {filtered.length === 0 && onClearSearch && (
            <Button variant="link" onClick={onClearSearch}>
              {tCommon('clear_search')}
            </Button>
          )}
        </div>
      )}

      {/* Pagination pages BANK rows: keep it reachable whenever more exist,
          even when the current page has no rows matching an acct:/bank:other
          scope (filtered.length would hide the only way to older matches),
          and drop it for the skattekonto scope and under Ignorerade (the page
          loads every ignored row of the period) where it cannot change the
          visible list. Under a search, Sök i alla above stands in for it. */}
      {pagesLeft && onLoadMore && !query && (
        <div className="flex flex-col items-center gap-2">
          {loadMoreFailed && !isLoadingMore && (
            <p role="alert" className="text-[13px] text-muted-foreground">
              {t('load_more_failed')}
            </p>
          )}
          <Button variant="outline" onClick={onLoadMore} loading={isLoadingMore}>
            {isLoadingMore ? t('loading_more') : loadMoreFailed ? tCommon('retry') : t('load_more')}
          </Button>
        </div>
      )}
    </div>
  )
}

function BankHistoryRow({
  transaction,
  isExiting = false,
  jeUnderlagStatus,
  ruleBookedIds,
  onOpenMatchDialog,
  onOpenCategoryDialog,
  onOpenBookingScreen,
  onOpenAttachDocument,
  onDetachDocument,
  onOpenMatchVoucher,
  onDelete,
  onUnignore,
  giroCounterparty = null,
}: {
  transaction: TransactionWithInvoice
  giroCounterparty?: GiroCounterparty | null
  isExiting?: boolean
  jeUnderlagStatus?: Record<string, JeUnderlagStatus>
  ruleBookedIds?: ReadonlySet<string>
  onOpenMatchDialog: (transaction: TransactionWithInvoice) => void
  onOpenCategoryDialog: (transaction: TransactionWithInvoice) => void
  onOpenBookingScreen?: (transaction: TransactionWithInvoice) => void
  onOpenAttachDocument?: (transaction: TransactionWithInvoice) => void
  onDetachDocument?: (transaction: TransactionWithInvoice) => void
  onOpenMatchVoucher?: (transaction: TransactionWithInvoice) => void
  onDelete?: (id: string) => void
  onUnignore?: (id: string) => void
}) {
  const t = useTranslations('tx_history')
  const tDetach = useTranslations('tx_detach')
  // The repayment labels are the Obokförda button's own words.
  const tCard = useTranslations('tx_inbox_card')
  const giroText = useGiroText()
  // Viewers must not see write affordances. CorrectionAffordance opens a
  // dialog that stages a storno + correction journal entry; the API path
  // already 403s for viewers but rendering the trigger creates a confusing
  // dead end.
  const { canWrite } = useCanWrite()
  const { lockedTitle } = useViewerLock()
  const isIncome = transaction.amount > 0
  // The pointer alone misses a row split over several verifikat (#1553): its
  // journal_entry_id is NULL and the anchors sit in transaction_voucher_links,
  // so it rendered "Ej bokförd" with a Bokför button (crm#48).
  const linkedEntryIds = getLinkedJournalEntryIds(transaction)
  const isBooked = linkedEntryIds.length > 0
  const primaryEntryId = linkedEntryIds[0] ?? null
  const isBookedByRule = primaryEntryId !== null && ruleBookedIds?.has(primaryEntryId) === true
  const [allVouchers, setAllVouchers] = useState(false)
  const listed = listedRowVouchers(linkedEntryIds, allVouchers)
  const voucherLinks = (transaction.transaction_voucher_links ?? []).filter(
    (link) => (link.role ?? 'bank_line') === 'bank_line',
  )
  // Only user-created rows are deletable; imported (bank sync / CSV) rows are
  // ignore-only. Mirrors the server guard in DELETE /api/transactions/[id].
  const canDelete = !isBooked && !isImportedTransaction(transaction)
  const isLinkedToInvoice = !!transaction.invoice_id
  // Ignored: neither booked nor waiting. It says so and offers Återställ
  // instead of Bokför (crm#1612); booking or matching it starts by restoring.
  const isIgnored = transaction.is_ignored === true && !isBooked
  const hasInvoiceMatch =
    !isLinkedToInvoice && !!transaction.potential_invoice && !isBooked && !isIgnored
  // A transfer that repays a person's registered utlägg, or Skatteverket's
  // ROT/RUT payout, is confirmed in its own dialog, as under Obokförda: that
  // dialog books it and settles the utlägg or the begäran. The booking screen
  // would book the same lines and leave them owed. An invoice wins, as on the
  // Obokförda button; Alla offers it in the badge and the menu.
  const isPrivate = transaction.is_business === false
  const repaymentDialog = isBooked || isIgnored || isPrivate ? null : suggestedMatchDialog(transaction)
  const rotRutRequests = transaction.potential_rot_rut_payout?.requests ?? []
  const repaymentLabel =
    repaymentDialog === 'expense_payout'
      ? tCard('match_expense_payout_btn', { name: transaction.potential_expense_payout!.claimant_name })
      : repaymentDialog === 'rot_rut' && rotRutRequests.length > 0
        ? rotRutRequests.length === 1
          ? tCard('match_rot_rut_payout_btn', { name: rotRutRequests[0].name })
          : tCard('match_rot_rut_payout_set_btn', { count: rotRutRequests.length })
        : null
  // The short word, as under Obokförda: a ROT/RUT payout is matched, a utlägg
  // repayment books a new verifikat.
  const repaymentShortLabel = repaymentDialog === 'rot_rut' ? tCard('match') : t('review')
  // The matcher pairs on the amount alone, so an unrelated transfer can carry
  // the suggestion: the menu keeps the booking screen for it.
  const showBookItem = !!repaymentLabel && canWrite

  // Underlag status: see computeJeUnderlagStatus. Unknown/not-yet-loaded JE
  // renders neither badge (no false "saknas" flash while the enrichment loads).
  const jeStatus = primaryEntryId ? jeUnderlagStatus?.[primaryEntryId] : undefined
  const hasJeDoc = jeStatus === 'has'
  const missingUnderlag = isBooked && !transaction.document_id && jeStatus === 'missing'
  // An imported verifikat's underlag is kept in the earlier system.
  const underlagInEarlierSystem = isBooked && !transaction.document_id && jeStatus === 'imported'
  const showAttachItem = canWrite && !!onOpenAttachDocument
  // Detach is narrower than attach: only unbooked rows, and only with a pin.
  const showDetachItem = canDetachDocument({
    isBooked,
    canWrite,
    documentId: transaction.document_id,
    hasHandler: !!onDetachDocument,
  })
  // Same affordance as the inbox card: an unbooked row may need to be linked
  // to an already-booked voucher (e.g. the other leg of a transfer).
  const showMatchVoucherItem = canWrite && !isBooked && !isIgnored && !!onOpenMatchVoucher
  const correctionEntryId = isBooked && canWrite ? primaryEntryId : null
  const showOverflowMenu =
    hasInvoiceMatch || showBookItem || (canDelete && !!onDelete) || (isBooked && canWrite) || showAttachItem || showDetachItem || showMatchVoucherItem

  const categoryLabel = bankRowCategoryLabel(transaction)
  const matchText = hasInvoiceMatch
    ? t('possible_match_invoice', { number: invoiceNumberOf(transaction.potential_invoice!) ?? '' })
    : null
  const underlagMarker = (
    <TransactionAttachmentIndicator
      documentId={transaction.document_id}
      journalEntryId={primaryEntryId}
      hasJeDoc={hasJeDoc}
      missing={missingUnderlag}
      earlierSystem={underlagInEarlierSystem}
      onAttach={
        showAttachItem ? () => onOpenAttachDocument!(transaction) : undefined
      }
    />
  )

  // An unbooked business row has its own button; booked, ignored and private rows do not.
  const primaryAction = isBooked || isIgnored || isPrivate
    ? null
    : (splitClass: string) => (
        <Button
          variant="outline"
          className={splitClass}
          onClick={() => (repaymentLabel ? onOpenMatchDialog : (onOpenBookingScreen ?? onOpenCategoryDialog))(transaction)}
          disabled={!canWrite}
          title={lockedTitle}
        >
          {repaymentLabel ? (
            // The long label gives way to the short word until the list has room, as under Obokförda.
            // data-ph-mask: the label names a person, so a session replay masks it.
            <>
              <span className={BUTTON_LABEL_CLASS.long.short}>{repaymentShortLabel}</span>
              <span className={BUTTON_LABEL_CLASS.long.whole} data-ph-mask="">
                {repaymentLabel}
              </span>
            </>
          ) : (
            <>
              <span className="@lg:hidden">{t('review')}</span>
              <span className="hidden @lg:inline">{t('review_and_book')}</span>
            </>
          )}
        </Button>
      )

  const menuContent = (correction: { open: () => void; isLoading: boolean } | null) => (
    <DropdownMenuContent align="end">
      {hasInvoiceMatch && (
        <DropdownMenuItem onSelect={() => onOpenMatchDialog(transaction)}>
          <DocumentTextIcon className="h-3.5 w-3.5" />
          {t('possible_match_invoice', {
            number: invoiceNumberOf(transaction.potential_invoice!) ?? '',
          })}
        </DropdownMenuItem>
      )}
      {showBookItem && (
        <DropdownMenuItem onSelect={() => (onOpenBookingScreen ?? onOpenCategoryDialog)(transaction)}>
          {t('review_and_book')}
        </DropdownMenuItem>
      )}
      {showMatchVoucherItem && (
        <DropdownMenuItem onSelect={() => onOpenMatchVoucher!(transaction)}>
          <DocumentMagnifyingGlassIcon className="h-3.5 w-3.5" />
          {t('match_voucher')}
        </DropdownMenuItem>
      )}
      {/* Attach underlag: available on both booked rows (the route
          propagates the doc onto the verifikation) and unbooked. */}
      {showAttachItem && (
        <DropdownMenuItem onSelect={() => onOpenAttachDocument!(transaction)}>
          <PaperClipIcon className="h-3.5 w-3.5" />
          {t('attach_document')}
        </DropdownMenuItem>
      )}
      {showDetachItem && (
        <DropdownMenuItem onSelect={() => onDetachDocument!(transaction)}>
          <LinkSlashIcon className="h-3.5 w-3.5" />
          {tDetach('menu_item')}
        </DropdownMenuItem>
      )}
      {correction && (
        <DropdownMenuItem onSelect={() => correction.open()} disabled={correction.isLoading}>
          {correction.isLoading ? t('fetching') : t('create_correction')}
        </DropdownMenuItem>
      )}
      {canDelete && onDelete && (
        <>
          {(hasInvoiceMatch || showBookItem || showAttachItem || showDetachItem || showMatchVoucherItem) && <DropdownMenuSeparator />}
          <DropdownMenuItem
            onSelect={() => onDelete(transaction.id)}
            className="text-destructive focus:text-destructive"
          >
            <TrashIcon className="h-3.5 w-3.5" />
            {t('delete')}
          </DropdownMenuItem>
        </>
      )}
    </DropdownMenuContent>
  )

  return (
    <tr
      data-tx-id={transaction.id}
      className={cn(
        'group transition-colors duration-150 hover:bg-secondary/35',
        isExiting && 'row-exit',
      )}
      // .row-exit only blocks pointer input; `inert` also drops keyboard
      // focus and activation (booking, delete, the ⋯ menu) during the 350ms
      // removal window.
      inert={isExiting || undefined}
    >
      <td className={cn(TD_CLASS, 'w-0 !p-0')} aria-hidden="true"></td>
      <td className={DATE_CELL_CLASS}>
        {formatDate(transaction.date)}
      </td>
      {/* overflow-hidden: see #2003, the underlag marker does not truncate
          and would paint over Belopp. */}
      <td className={DESCRIPTION_CELL_CLASS}>
        <span className="row-collapsible flex min-w-0 items-center gap-2">
          <span className="truncate">{bankRowTitle(transaction)}</span>
          {giroCounterparty && (
            <span className={cn(ROW_NOTE_CLASS, 'max-w-[16rem]')} title={giroText.sentence(giroCounterparty)}>
              {giroText.short(giroCounterparty)}
            </span>
          )}
          <span className="hidden @xl:contents">{underlagMarker}</span>
          {categoryLabel && <span className={ROW_NOTE_CLASS}>{categoryLabel}</span>}
          {isLinkedToInvoice && (
            <span className={ROW_NOTE_CLASS}>
              <LinkIcon className="mr-1 inline-block h-3 w-3 align-[-0.125rem]" />
              {t('linked_to_invoice')}
            </span>
          )}
          {hasInvoiceMatch && (
            // ph-no-capture: the title names the invoice, and a replay records attributes unmasked.
            <Badge data-ph-mask="" variant="secondary" className={cn(ROW_BADGE_CLASS, 'ph-no-capture gap-1 font-normal')} title={matchText ?? undefined}>
              <DocumentTextIcon className="h-3 w-3 shrink-0" />
              <span className="truncate">{matchText}</span>
            </Badge>
          )}
        </span>
        <span className={NARROW_LINE_CLASS}>
          <span className="date-figures">{formatDate(transaction.date)}</span>
          {isIgnored ? <span>{t('ignored_badge')}</span> : isPrivate ? <span>{t('private_badge')}</span> : isBookedByRule ? <span>{t('posted_by_rule')}</span> : null}
          {hasInvoiceMatch && <span data-ph-mask="">{matchText}</span>}
          {underlagMarker}
        </span>
      </td>
      <td
        className={cn(
          TD_CLASS,
          'whitespace-nowrap text-right tabular-nums rr-mask',
          isIncome && 'text-success',
        )}
        title={
          transaction.currency !== 'SEK' && transaction.amount_sek != null
            ? formatRowAmount(transaction.amount_sek)
            : undefined
        }
      >
        {isIncome ? '+' : ''}
        {formatRowAmount(transaction.amount, transaction.currency)}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right !pr-0 py-[9px]')}>
        {/* A row split over several verifikat wraps its links, past the height the exit animation starts from. */}
        <span
          className={cn(
            'row-collapsible inline-flex items-center justify-end gap-2',
            linkedEntryIds.length > 1 && '[--row-collapsible-max:none]',
          )}
        >
          {isBooked ? (
            <>
              <span className="hidden text-muted-foreground @xl:inline">
                {isPrivate ? t('private_badge') : isBookedByRule ? t('posted_by_rule') : t('posted')}
              </span>
              {/* One link per verifikat the row is anchored to (pointer first,
                  then each bank_line junction row, deduplicated): a split row
                  reads V200, V201 when the fetch embedded the voucher, else
                  the generic label. */}
              <span className="flex w-max max-w-[6rem] flex-wrap justify-end gap-x-2 @xl:max-w-[9rem] @3xl:max-w-[18rem]">
                {listed.entryIds.map((entryId, index) => {
                  const link = voucherLinks.find((l) => l.journal_entry_id === entryId)
                  return (
                    <VoucherPeekLink
                      key={entryId}
                      entryId={entryId}
                      className={QUIET_LINK_CLASS}
                    >
                      {(link ? embeddedVoucherLabel(link) : null) ??
                        (index === 0 ? t('view_voucher_short') : `+${index}`)}
                    </VoucherPeekLink>
                  )
                })}
                {listed.more === 'here' && (
                  <button type="button" className={QUIET_LINK_CLASS} onClick={() => setAllVouchers(true)}>
                    {t('show_more_vouchers')}
                  </button>
                )}
                {listed.more === 'not_read' && (
                  <span className="text-muted-foreground">{t('more_vouchers')}</span>
                )}
              </span>
            </>
          ) : isIgnored ? (
            <>
              <span className="hidden text-muted-foreground @xl:inline">{t('ignored_badge')}</span>
              {canWrite && onUnignore && (
                <button
                  type="button"
                  className={QUIET_LINK_CLASS}
                  onClick={() => onUnignore(transaction.id)}
                >
                  {t('unignore')}
                </button>
              )}
            </>
          ) : isPrivate ? (
            <span className="hidden text-muted-foreground @xl:inline">{t('private_badge')}</span>
          ) : (
            // One signal per row: the button already says the row is not
            // booked, so no "Ej bokförd" chip beside it. It opens the booking
            // screen where it is switched on, else the picker: nothing is
            // booked on this click, so it is not called a bare "Bokför". A
            // repayment opens its own confirm dialog (repaymentLabel). In a
            // narrow table the full label would push the columns sideways.
            // The row's other actions sit behind the caret, as under Att bokföra.
            <RowActionSplit
              variant="outline"
              caretDisabled={!canWrite}
              primary={primaryAction!}
              menu={showOverflowMenu ? menuContent(null) : null}
              className="mr-2"
            />
          )}
          {/* A row with its own button carries the other actions behind that button's caret. */}
          {showOverflowMenu && !primaryAction && (
            <WithCorrection journalEntryId={correctionEntryId}>
              {(correction) => (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    {/* mr-2 tucks the button in so the dots glyph sits under
                        the middle of the STATUS header, not at the page edge. */}
                    <Button
                      variant="ghost"
                      size="icon"
                      className={cn('mr-2 text-muted-foreground hover:text-foreground data-[state=open]:opacity-100', HOVER_REVEAL_CLASS)}
                      aria-label="Fler alternativ"
                    >
                      <EllipsisHorizontalIcon className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  {menuContent(correction)}
                </DropdownMenu>
              )}
            </WithCorrection>
          )}
        </span>
      </td>
    </tr>
  )
}

function SkattekontoHistoryRow({
  row,
  onBokfor,
  onMatch,
}: {
  row: SkattekontoTransactionWithSuggestion
  onBokfor?: (row: StoredSkattekontoTransaction) => void
  onMatch?: (row: StoredSkattekontoTransaction) => void
}) {
  const t = useTranslations('tx_history')
  const skvLock = useViewerLock()
  const amount = Number(row.belopp_skatteverket)
  const isIncome = amount > 0
  const isBooked = !!row.journal_entry_id
  const duplicateMarker = !isBooked && row.match_suggestion && (
    <Badge variant="warning" className="h-4 max-w-full shrink-0 px-1.5 py-0 text-xs">
      <span className="truncate">{t('possible_duplicate')}</span>
    </Badge>
  )

  return (
    <tr data-tx-id={row.id} className="group transition-colors duration-150 hover:bg-secondary/35">
      <td className={cn(TD_CLASS, 'w-0 !p-0')} aria-hidden="true"></td>
      <td className={DATE_CELL_CLASS}>
        {formatDate(row.transaktionsdatum)}
      </td>
      {/* overflow-hidden: see the bank row above. */}
      <td className={DESCRIPTION_CELL_CLASS}>
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{row.transaktionstext}</span>
          {/* Source marker, not an exception: muted text instead of a chip
              that would repeat on every Skatteverket row. */}
          <span className={ROW_NOTE_CLASS}>
            <BuildingLibraryIcon className="mr-1 inline-block h-3 w-3 align-[-0.125rem]" />
            {t('skv_badge')}
          </span>
          {duplicateMarker && <span className="hidden @xl:contents">{duplicateMarker}</span>}
        </span>
        <span className={NARROW_LINE_CLASS}>
          <span className="date-figures">{formatDate(row.transaktionsdatum)}</span>
          {duplicateMarker}
        </span>
      </td>
      <td
        className={cn(
          TD_CLASS,
          'whitespace-nowrap text-right tabular-nums rr-mask',
          isIncome && 'text-success',
        )}
      >
        {isIncome ? '+' : ''}
        {formatRowAmount(amount)}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right !pr-0 py-[9px]')}>
        <span className="inline-flex items-center justify-end gap-2">
          {row.journal_entry_id ? (
            <>
              <span className="hidden text-muted-foreground @xl:inline">{t('posted')}</span>
              <VoucherPeekLink entryId={row.journal_entry_id} className={QUIET_LINK_CLASS}>
                {t('view_voucher_short')}
              </VoucherPeekLink>
            </>
          ) : (
            // The actions say the row is not booked: no chip beside them. The match is the
            // button where the row has one, with Bokför behind its caret.
            <>
              {onMatch ? (
                <RowActionSplit
                  variant="outline"
                  caretDisabled={!skvLock.canWrite}
                  className="mr-2"
                  primary={(splitClass) => (
                    <Button
                      variant="outline"
                      className={splitClass}
                      onClick={() => onMatch(row)}
                      disabled={!skvLock.canWrite}
                      title={skvLock.lockedTitle}
                    >
                      {row.match_suggestion ? t('link') : t('match')}
                    </Button>
                  )}
                  menu={!row.match_suggestion && onBokfor ? (
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => onBokfor(row)}>{row.booking_suggestion ? t('book') : t('review_and_book')}</DropdownMenuItem>
                    </DropdownMenuContent>
                  ) : null}
                />
              ) : !row.match_suggestion && onBokfor ? (
                <Button variant="outline" className={cn(ROW_ACTION_MIN_WIDTH_CLASS, 'mr-2')} onClick={() => onBokfor(row)} disabled={!skvLock.canWrite} title={skvLock.lockedTitle}>
                  {row.booking_suggestion ? (
                    t('book')
                  ) : (
                    // No rule matches the row: it opens a verifikat to fill in.
                    <>
                      <span className="@lg:hidden">{t('review')}</span>
                      <span className="hidden @lg:inline">{t('review_and_book')}</span>
                    </>
                  )}
                </Button>
              ) : null}
            </>
          )}
        </span>
      </td>
    </tr>
  )
}
