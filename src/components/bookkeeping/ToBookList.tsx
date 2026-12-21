'use client'

import { useMemo, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { pressRowLink } from '@/components/ui/row-press'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { SHOW_MORE_STEP, ShowMoreFooter, SortableTh } from '@/components/ui/dry-table'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table-classes'
import { ChevronRightIcon } from '@/components/icons'
import { inboxFocusHref } from '@/components/dashboard/StepItems'
import { INKORG_HREF, LEGACY_INBOX_HREF } from '@/lib/inkorg/flag'
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import {
  bankRowMatchHref,
  suggestedJournalEntryId,
  toBookAmountLabel,
  toBookCounts,
  toBookFilterFromSlug,
  toBookIsMoneyIn,
  toBookListHref,
  toBookRowDoor,
  toBookScreenSubject,
  toBookShownRows,
  toBookShowsPaymentColumn,
  TO_BOOK_FILTER_PARAM,
  TO_BOOK_FILTERS,
  TO_BOOK_PATH,
  type ToBookFilter,
  type ToBookRow,
  type ToBookSuggestion,
} from '@/lib/bookkeeping/to-book'
import { useToBookRows } from './use-to-book-rows'
import { usePreviousSystemRowsNotice } from '@/components/transactions/PreviousSystemRowsNotice'
import { IGNORED_ROWS_HREF } from '@/lib/transactions/history-filter'
import { TX_SORT_COLUMNS, TX_SORT_DEFAULT_COLUMN, TX_SORT_DEFAULT_DIRECTION } from '@/lib/lists/list-sort'
import { LIST_SEARCH_KEY, readListSearch } from '@/lib/navigation/list-view-query'
import { useListViewAddress } from '@/lib/hooks/use-list-view-address'
import { useUrlSort } from '@/lib/hooks/use-url-sort'
import type { ReadyMatch } from '@/lib/transactions/ready-matches'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import type { SkattekontoTransactionWithSuggestion } from '@/types/skatteverket'
import type { MatchVoucherRow } from '@/components/transactions/MatchVoucherDialog'

// The skattekonto events book in the dialog Bankrader and the Skattekonto
// page use, loaded when one is opened.
const SkattekontoBookDialog = dynamic(() => import('@/components/skattekonto/SkattekontoBookDialog'))
const SkattekontoMatchDialog = dynamic(() =>
  import('@/components/skattekonto/SkattekontoMatchDialog').then((module) => module.SkattekontoMatchDialog),
)
// A bank row a verifikat already books is matched to it in the matcher
// Bankrader uses, loaded when one is opened.
const MatchVoucherDialog = dynamic(() =>
  import('@/components/transactions/MatchVoucherDialog').then((module) => module.MatchVoucherDialog),
)
// The ready-made matches' review, loaded when it is opened.
const ReadyMatchesDialog = dynamic(() => import('./ReadyMatchesDialog').then((module) => module.ReadyMatchesDialog))
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cn, formatDate } from '@/lib/utils'

/**
 * Att bokföra (/att-bokfora): everything that waits to be booked, as one
 * list (lib/bookkeeping/to-book.ts). A bank row opens the booking screen,
 * with the receipt found for it held as its underlag; a bank row with an
 * invoice found for it, and a document with no bank row, open that document
 * in Inkommande, where the pair is confirmed or the document is booked. A
 * skattekonto event opens the skattekonto booking dialog here, as in Bankrader.
 * A bank row the product already has a match for names it beside the row and
 * opens where that match is confirmed (toBookRowDoor), not on the booking
 * screen.
 */
export function ToBookList({ inkorgV2Enabled }: { inkorgV2Enabled: boolean }) {
  const t = useTranslations('to_book_list')
  const tCommon = useTranslations('common')
  const router = useRouter()
  const searchParams = useSearchParams()
  // The view (the filter, the search and the sort) lives in the address, so
  // the booking screen's way back and its next row keep it.
  const filter = toBookFilterFromSlug(searchParams.get(TO_BOOK_FILTER_PARAM))
  const [search, setSearch] = useState(() => readListSearch(searchParams))
  useListViewAddress(TO_BOOK_PATH, { [LIST_SEARCH_KEY]: search })
  // Only the rows on screen are drawn: a long backlog redrew every row on each
  // key in the search. The counts, the walk and the search cover all of them.
  const [visibleCount, setVisibleCount] = useState(SHOW_MORE_STEP)
  const fromTheTop = () => setVisibleCount(SHOW_MORE_STEP)
  const searchFor = (text: string) => {
    setSearch(text)
    fromTheTop()
  }
  // Bankrader's sort: the Datum and Belopp heads, newest first until pressed.
  const { column: sortColumn, direction: sortDirection, toggle: toggleSort } = useUrlSort(
    TX_SORT_COLUMNS,
    TX_SORT_DEFAULT_COLUMN,
    fromTheTop,
    TX_SORT_DEFAULT_DIRECTION,
  )
  const sort = { column: sortColumn, direction: sortDirection }
  const listHref = toBookListHref(filter, { search, sort })
  const setFilter = (next: ToBookFilter) => {
    fromTheTop()
    router.replace(toBookListHref(next, { search, sort }), { scroll: false })
  }
  const { rows, skattekonto, loading, failed, retry, refreshBankRows, refreshSkattekonto, readyMatches, readyPending } =
    useToBookRows()
  const { canWrite } = useCanWrite()
  // The ready-made matches' line wins the page's one attention line.
  const readyLine = canWrite && readyMatches.length > 0
  // The ready-made matches under review, held as they were when the line was pressed.
  const [reviewing, setReviewing] = useState<readonly ReadyMatch[] | null>(null)
  // The bank row the matcher is open for, held as it was when opened: the
  // matcher reads its candidates again whenever the row it is given changes.
  const [matching, setMatching] = useState<{
    transaction: MatchVoucherRow
    preferredJournalEntryId: string | null
    note: string | null
  } | null>(null)
  const [skvBook, setSkvBook] = useState<SkattekontoTransactionWithSuggestion | null>(null)
  const [skvMatch, setSkvMatch] = useState<SkattekontoTransactionWithSuggestion | null>(null)
  const openSkattekonto = (id: string | null) => setSkvBook(skattekonto.rows.find((r) => r.id === id) ?? null)
  const { cashAccounts } = useCashAccounts()
  const inboxBase = inkorgV2Enabled ? INKORG_HREF : LEGACY_INBOX_HREF

  const counts = useMemo(() => toBookCounts(rows), [rows])
  // Bank rows from before the imported books end that the previous system
  // already booked: the line and the confirm Bankrader shows
  // (PreviousSystemRowsNotice, the same read and write), asked again whenever
  // the count of bank rows here changes. Marked rows are read away. Not asked
  // while the ready-made matches' line has the page (a count of 0 asks
  // nothing), nor while the checks behind that line are read.
  const bankRowCount = useMemo(() => rows.filter((r) => r.kind === 'bank').length, [rows])
  const previousSystemNotice = usePreviousSystemRowsNotice({
    openRowCount: readyLine || readyPending ? 0 : bankRowCount,
    onMarked: () => void refreshBankRows(),
    onMatched: () => void refreshBankRows(),
    onShowIgnored: () => router.push(IGNORED_ROWS_HREF),
  })
  const shown = toBookShownRows(rows, { filter, search, sort })
  const searching = search.trim() !== ''
  // Betalning only while the rows on screen come from more than one source:
  // with one bank account it said the same name on every row. The booking
  // screen a row opens still names the account.
  const showPayment = toBookShowsPaymentColumn(shown)
  const filterLabel: Record<ToBookFilter, string> = {
    all: t('filter_all'),
    missing: t('filter_missing'),
    found: t('filter_found'),
    suggested: t('filter_suggested'),
    no_bank: t('filter_no_bank'),
    skattekonto: t('filter_skattekonto'),
  }
  const accountName = (id: string | null) => cashAccounts.find((a) => a.id === id)?.name ?? null

  const hrefOf = (row: ToBookRow): string => {
    if (row.suggestion?.kind === 'salary_to_book') return row.suggestion.href
    switch (toBookRowDoor(row)) {
      case 'bank_rows':
        return bankRowMatchHref(row.transactionId as string)
      case 'screen':
        return bookingScreenHref(toBookScreenSubject(row), listHref)
      default:
        return inboxFocusHref(inboxBase, row.inboxItemId as string, listHref)
    }
  }

  const suggestionLabel = (suggestion: ToBookSuggestion): string => {
    switch (suggestion.kind) {
      case 'invoice':
        return suggestion.number ? t('suggestion_invoice', { number: suggestion.number }) : t('suggestion_invoice_unnumbered')
      case 'supplier_invoice':
        return suggestion.number
          ? t('suggestion_supplier_invoice', { number: suggestion.number })
          : t('suggestion_supplier_invoice_unnumbered')
      case 'rot_rut':
        return t('suggestion_rot_rut')
      case 'expense_payout':
        return suggestion.name ? t('suggestion_expense_payout', { name: suggestion.name }) : t('suggestion_expense_payout_unnamed')
      case 'salary':
        return t('suggestion_salary', { period: suggestion.period })
      case 'salary_to_book':
        return t('suggestion_salary_to_book', { period: suggestion.period })
      case 'voucher':
        return t('suggestion_voucher', { voucher: suggestion.voucher })
      case 'ledger':
        return t('suggestion_ledger')
    }
  }
  const matchNote = (suggestion: ToBookSuggestion | null): string | null => {
    if (suggestion?.kind === 'salary') return t('match_note_salary', { period: suggestion.period })
    if (suggestion?.kind === 'voucher') return t('match_note_voucher')
    return null
  }
  const openMatcher = (row: ToBookRow) => {
    if (!row.transactionId || !row.date || row.amount == null) return
    setMatching({
      transaction: {
        id: row.transactionId,
        date: row.date,
        amount: row.amount,
        currency: row.currency,
        description: row.name,
        cash_account_id: row.cashAccountId,
      },
      preferredJournalEntryId: suggestedJournalEntryId(row),
      note: matchNote(row.suggestion),
    })
  }

  return (
    <div className="space-y-8">
      <PageHeader title={t('title')} help={<HelpPopover>{t('help')}</HelpPopover>} />

      {/* The page's one attention line (design convention 6), once the list
          has read its rows. Rows with a ready-made match first: a row the
          product can match is better matched than marked as booked
          elsewhere, as on Bankrader. */}
      {!loading && !failed && !readyPending && (readyLine ? (
        <AttnLine action={{ label: t('ready_action'), onClick: () => setReviewing(readyMatches) }}>
          {t('ready_line', { count: readyMatches.length })}
        </AttnLine>
      ) : (
        previousSystemNotice
      ))}

      {/* Each chip keeps its label on one line, and the row scrolls on its
          own when it is wider than a phone: the page never grows wider than
          the screen. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="overflow-x-auto">
          <SegmentedControl
            aria-label={t('filter_label')}
            value={filter}
            onChange={setFilter}
            className="whitespace-nowrap"
            // Skattekonto and Att matcha are filters only where there are such rows.
            options={TO_BOOK_FILTERS.filter(
              (f) => (f !== 'skattekonto' && f !== 'suggested') || counts[f] > 0 || filter === f,
            ).map((f) => ({
              value: f,
              label: filterLabel[f],
              // Not known until the rows are read: a 0 then would be a claim.
              count: loading || failed ? undefined : counts[f],
            }))}
          />
        </div>
        {/* Nothing to search in an empty list (convention 17). */}
        {(loading || rows.length > 0 || searching) && (
          <ToolbarSearch
            containerClassName={TOOLBAR_SEARCH_END_CLASS}
            placeholder={t('search_placeholder')}
            aria-label={t('search_placeholder')}
            value={search}
            onChange={(e) => searchFor(e.target.value)}
          />
        )}
      </div>

      {failed ? (
        <LoadError title={t('load_error')} onRetry={() => void retry()} />
      ) : loading ? (
        <TableSkeleton rows={6} />
      ) : shown.length === 0 && searching ? (
        // No hits: one muted line in the list, as on Bankrader.
        <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
          <span>{t('no_hits')}</span>
          <Button variant="link" onClick={() => searchFor('')}>
            {tCommon('clear_search')}
          </Button>
        </div>
      ) : shown.length === 0 ? (
        <EmptyState
          tone={filter === 'all' ? 'done' : 'empty'}
          title={filter === 'all' ? t('empty_all_title') : t('empty_filter_title')}
          description={filter === 'all' ? t('empty_all_description') : undefined}
        />
      ) : (
        <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
          {/* On a phone (below sm) the row is Datum, Vad and Belopp: Betalning
              and Underlag hide, and the table drops its minimum width. */}
          <table className="w-full border-collapse text-sm sm:min-w-[720px]">
            <thead>
              <tr>
                <SortableTh
                  label={t('col_date')}
                  direction={sortColumn === 'date' ? sortDirection : null}
                  onSort={() => toggleSort('date')}
                />
                {/* w-full: the name takes the width the other columns leave, and truncates only past it. */}
                <th className={cn(TH_CLASS, 'w-full')}>{t('col_what')}</th>
                {showPayment && <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_payment')}</th>}
                <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_underlag')}</th>
                <SortableTh
                  label={t('col_amount')}
                  direction={sortColumn === 'amount' ? sortDirection : null}
                  onSort={() => toggleSort('amount')}
                  className="text-right"
                  align="right"
                />
                <th className={cn(TH_CLASS, 'w-8')} aria-hidden="true" />
              </tr>
            </thead>
            <tbody className="stagger-enter">
              {shown.slice(0, visibleCount).map((row) => (
                <tr key={row.key} className="group cursor-pointer hover:bg-secondary/35" onClick={pressRowLink}>
                  <td className={cn(TD_CLASS, 'date-figures whitespace-nowrap text-muted-foreground')}>
                    {row.date ? formatDate(row.date) : ''}
                  </td>
                  <td className={cn(TD_CLASS, 'max-w-0')}>
                    <div className="flex min-w-0 items-center gap-2">
                      {/* The whole row is the way in: a press anywhere on it presses the name (pressRowLink). */}
                      {row.kind === 'skattekonto' || toBookRowDoor(row) === 'match_voucher' ? (
                        <button
                          type="button"
                          onClick={() => (row.kind === 'skattekonto' ? openSkattekonto(row.skattekontoId) : openMatcher(row))}
                          className="min-w-0 truncate text-left text-strong"
                          data-row-link=""
                          data-ph-mask=""
                        >
                          {row.name || t('unnamed')}
                        </button>
                      ) : (
                        <Link
                          href={hrefOf(row)}
                          className="min-w-0 truncate text-strong"
                          data-row-link=""
                          data-ph-mask=""
                        >
                          {row.name || t('unnamed')}
                        </Link>
                      )}
                      {/* The chip marks the exception: a row the product already has a match for. */}
                      {row.suggestion && (
                        <Badge variant="outline" className="shrink-0" data-ph-mask="">
                          {suggestionLabel(row.suggestion)}
                        </Badge>
                      )}
                    </div>
                  </td>
                  {showPayment && (
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap sm:table-cell')}>
                      {row.kind === 'bank' ? (
                        <span className="text-foreground/80">{accountName(row.cashAccountId) ?? t('payment_bank')}</span>
                      ) : row.kind === 'skattekonto' ? (
                        <span className="text-foreground/80">{t('payment_skattekonto')}</span>
                      ) : (
                        <Badge variant="secondary">{t('payment_none')}</Badge>
                      )}
                    </td>
                  )}
                  <td className={cn(TD_CLASS, 'hidden whitespace-nowrap sm:table-cell')}>
                    {/* Missing is most rows, so it is muted text; the chip
                        marks the exception, a receipt found for the row. */}
                    {row.underlag === 'missing' ? (
                      <span className="text-muted-foreground">{t('underlag_missing')}</span>
                    ) : row.underlag === 'found' ? (
                      <Badge variant="outline">{t('underlag_found')}</Badge>
                    ) : (
                      <span className="text-foreground/80">
                        {row.underlag === 'attached'
                          ? t('underlag_attached')
                          : row.underlag === 'skatteverket'
                            ? t('underlag_skatteverket')
                            : t('underlag_document')}
                      </span>
                    )}
                  </td>
                  <td
                    className={cn(
                      TD_CLASS,
                      'whitespace-nowrap text-right tabular-nums',
                      toBookIsMoneyIn(row) ? 'text-success' : 'text-strong',
                    )}
                    data-ph-mask=""
                  >
                    {toBookAmountLabel(row)}
                  </td>
                  <td className={cn(TD_CLASS, 'text-muted-foreground')} aria-hidden="true">
                    <ChevronRightIcon className="h-4 w-4" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ShowMoreFooter shown={visibleCount} total={shown.length} onMore={() => setVisibleCount((n) => n + SHOW_MORE_STEP)} />
        </div>
      )}

      {skvBook && (
        <SkattekontoBookDialog
          row={skvBook}
          skattekontoAccount={skattekonto.account}
          open
          onOpenChange={(open) => {
            if (!open) setSkvBook(null)
          }}
          onBooked={() => {
            setSkvBook(null)
            void refreshSkattekonto()
          }}
          onMatch={() => {
            setSkvMatch(skvBook)
            setSkvBook(null)
          }}
          onLinked={() => void refreshSkattekonto()}
        />
      )}
      {matching && (
        <MatchVoucherDialog
          open
          onOpenChange={(open) => {
            if (!open) setMatching(null)
          }}
          transaction={matching.transaction}
          onLinked={() => {
            setMatching(null)
            void refreshBankRows()
          }}
          preferredJournalEntryId={matching.preferredJournalEntryId}
          preferredNote={matching.note}
        />
      )}
      {reviewing && (
        <ReadyMatchesDialog
          matches={reviewing}
          onOpenChange={(open) => {
            if (!open) setReviewing(null)
          }}
          onMatched={() => void refreshBankRows()}
        />
      )}
      {skvMatch && (
        <SkattekontoMatchDialog
          row={skvMatch}
          open
          onClose={() => setSkvMatch(null)}
          onMatched={() => {
            setSkvMatch(null)
            void refreshSkattekonto()
          }}
          skattekontoAccount={skattekonto.account}
        />
      )}
    </div>
  )
}
