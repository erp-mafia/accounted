'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { DocumentTextIcon } from '@/components/icons'
import { useReportPages } from '@/lib/hooks/use-report-pages'
import {
  ACCOUNT_HISTORY_PAGE_ROWS,
  accountHistoryLedgerHref,
  accountHistoryLinesUrl,
  accountHistoryNextUrl,
  accountHistoryRevealMore,
  accountHistorySameSnapshot,
} from '@/lib/bookkeeping/account-history'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { formatAmount, formatDate } from '@/lib/utils'
import type { GeneralLedgerLine } from '@/lib/reports/general-ledger'

/** One arranged page of the general-ledger lines route for the account. */
export interface AccountHistoryPage {
  lines: GeneralLedgerLine[]
  next_offset?: number | null
  line_count: number
  closing_balance: number | null
}

interface AccountHistoryDialogProps {
  accountNumber: string
  accountName?: string
  periodId: string
  /** The fiscal period's first day. */
  fromDate: string
  /** The voucher's date: the saldo beside the account is read as of this day. */
  toDate: string
  /** The saldo the form read for the account, the figure the dialog was opened from. */
  balance: number
  onClose: () => void
}

/**
 * The posted vouchers behind an account's saldo: the account's huvudbok from
 * the fiscal period's first day through the voucher's date, newest first,
 * with the saldo after each line. The first rows are the newest ones, and the
 * holder stays in the dialog header and column heads while the list scrolls.
 * The footer repeats the saldo the form last read for the account (so the
 * list can be compared with the figure that was clicked) and links the
 * account in Huvudbok; it stays visible while loading, when the window has no
 * lines, and on a load error.
 */
export default function AccountHistoryDialog({
  accountNumber,
  accountName,
  periodId,
  fromDate,
  toDate,
  balance,
  onClose,
}: AccountHistoryDialogProps) {
  const t = useTranslations('journal_form')
  const firstUrl = useMemo(
    () => accountHistoryLinesUrl({ periodId, accountNumber, fromDate, toDate }),
    [periodId, accountNumber, fromDate, toDate],
  )
  const { pages, loading, error, hasMore, loadMore, retry } = useReportPages<AccountHistoryPage>(
    firstUrl,
    t('saldo_history_load_error'),
    (page) => accountHistoryNextUrl(firstUrl, page.next_offset),
    // A posting inside the window while paging changes line_count: the chain
    // starts over at the first page instead of appending rows of another list.
    { sameSnapshot: accountHistorySameSnapshot },
  )
  const lines = pages.flatMap((page) => page.lines)
  const total = pages[0]?.line_count ?? lines.length
  const ledgerHref = useMemo(
    () => accountHistoryLedgerHref({ accountNumber, fromDate, toDate }),
    [accountNumber, fromDate, toDate],
  )

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        size="wide"
        // The dialog is a fixed header, a scrolling list and a fixed footer:
        // the account stays named and the clicked saldo stays in view while
        // the list scrolls.
        className="flex flex-col overflow-hidden"
        // Enter on the dialog's own buttons and links stays theirs: the form
        // around the dialog reads Enter as "open the review" otherwise.
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.stopPropagation()
        }}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>{t('saldo_history_title')}</DialogTitle>
          {/* data-ph-mask: the description names the account and the cutoff date. */}
          <DialogDescription data-ph-mask="">
            {accountNumber}
            {accountName ? ` ${accountName}` : ''}
            {' · '}
            {t('saldo_history_through', { date: formatDate(toDate) })}
          </DialogDescription>
        </DialogHeader>
        <AccountHistoryView
          lines={lines}
          total={total}
          loading={loading}
          error={error}
          hasMore={hasMore}
          balance={balance}
          toDate={toDate}
          ledgerHref={ledgerHref}
          onRetry={retry}
          onLoadMore={loadMore}
        />
      </DialogContent>
    </Dialog>
  )
}

interface AccountHistoryViewProps {
  lines: GeneralLedgerLine[]
  /** All lines the account holds in the window, for the "show more" count. */
  total: number
  loading: boolean
  error: string | null
  hasMore: boolean
  balance: number
  toDate: string
  /** The Huvudbok window for the account, or null for a fiscal period that has not started. */
  ledgerHref: string | null
  onRetry: () => void
  onLoadMore: () => void
}

/** The dialog body for the pages read so far. Rendered in the dialog, and on its own in tests. */
export function AccountHistoryView({
  lines,
  total,
  loading,
  error,
  hasMore,
  balance,
  toDate,
  ledgerHref,
  onRetry,
  onLoadMore,
}: AccountHistoryViewProps) {
  const t = useTranslations('journal_form')
  const tLedger = useTranslations('general_ledger')
  const tCommon = useTranslations('common')
  // The dialog holds the newest rows first and reveals them a page at a time:
  // a year with hundreds of postings still opens on a short list.
  const [visibleCount, setVisibleCount] = useState(ACCOUNT_HISTORY_PAGE_ROWS)
  const shownLines = lines.slice(0, visibleCount)
  const hiddenLoaded = lines.length > visibleCount
  const canShowMore = hiddenLoaded || hasMore
  const showMore = () => {
    setVisibleCount((count) => accountHistoryRevealMore(count, lines.length))
    // All lines already read are shown: the next step reads the next page.
    if (!hiddenLoaded && hasMore) onLoadMore()
  }

  // Loading, empty and error states sit in the body, never in place of the
  // footer: the clicked saldo and the Huvudbok link stay in view in every state.
  const stateBody =
    error && lines.length === 0 ? (
      <LoadError title={error} onRetry={onRetry} />
    ) : loading && lines.length === 0 ? (
      <LateReveal role="status" aria-label={tCommon('loading')} className="space-y-2">
        {[0, 1, 2, 3].map((row) => (
          <div key={row} className="flex h-9 items-center gap-4 border-b-hairline">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-4 flex-1" />
            <Skeleton className="h-4 w-16" />
          </div>
        ))}
      </LateReveal>
    ) : lines.length === 0 ? (
      <EmptyState
        icon={DocumentTextIcon}
        title={t('saldo_history_empty_title')}
        description={
          <span data-ph-mask="">
            {t('saldo_history_empty_description', { date: formatDate(toDate) })}
          </span>
        }
      />
    ) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {stateBody !== null ? (
        <div className="flex min-h-0 flex-1 flex-col justify-center">{stateBody}</div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto -mx-2 px-2">
            <table className="w-full min-w-[560px] text-sm">
              {/* Stays under the dialog's account name while the list scrolls. */}
              <thead className="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:border-b [&_th]:bg-popover [&_th]:font-medium [&_th]:text-xs [&_th]:tracking-wider [&_th]:text-muted-foreground">
                <tr className="text-left">
                  <th className="py-2 w-16">{tLedger('th_voucher')}</th>
                  <th className="py-2 w-24">{tLedger('th_date')}</th>
                  <th className="py-2">{tLedger('th_description')}</th>
                  <th className="py-2 w-24 text-right">{tLedger('th_debit')}</th>
                  <th className="py-2 w-24 text-right">{tLedger('th_credit')}</th>
                  <th className="py-2 w-28 text-right">{tLedger('th_balance')}</th>
                </tr>
              </thead>
              <tbody>
                {shownLines.map((line, index) => (
                  <tr key={`${line.journal_entry_id}-${index}`} className="border-b last:border-0">
                    <td className="py-1.5 font-mono text-xs">
                      {/* ph-no-capture: the href carries the entry id, which
                          session replay records as an attribute. */}
                      <a
                        href={`/bookkeeping/${line.journal_entry_id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={t('saldo_history_open_voucher')}
                        className="ph-no-capture text-foreground underline underline-offset-4 decoration-foreground/25 hover:decoration-foreground transition-colors"
                      >
                        {formatVoucher(line)}
                      </a>
                    </td>
                    <td className="py-1.5 date-figures">{formatDate(line.date)}</td>
                    <td className="py-1.5 max-w-[260px]">
                      <span className="block truncate" data-ph-mask="">
                        {line.description}
                      </span>
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      <span translate="no">{line.debit > 0 ? formatAmount(line.debit) : ''}</span>
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      <span translate="no">{line.credit > 0 ? formatAmount(line.credit) : ''}</span>
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      <span translate="no">{formatAmount(line.balance)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {(loading || canShowMore || error) && (
            <div className="flex shrink-0 items-center gap-3 text-sm text-muted-foreground">
              {loading && <span>{tLedger('loading_lines')}</span>}
              {error && (
                <>
                  <span className="text-destructive">{error}</span>
                  <Button variant="link" onClick={onRetry}>
                    {tCommon('retry')}
                  </Button>
                </>
              )}
              {!loading && canShowMore && (
                <Button variant="outline" onClick={showMore}>
                  {tLedger('load_more', {
                    shown: Math.min(visibleCount, lines.length),
                    total: Math.max(total, lines.length),
                  })}
                </Button>
              )}
            </div>
          )}
        </>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t-hairline pt-3 text-sm">
        <span className="tabular-nums text-muted-foreground" data-ph-mask="">
          {t('saldo_history_balance', { date: formatDate(toDate), amount: formatAmount(balance) })}
        </span>
        {/* ph-no-capture: the href carries the account and date window. */}
        {ledgerHref && (
          <a
            href={ledgerHref}
            target="_blank"
            rel="noopener noreferrer"
            className={`ph-no-capture ${QUIET_LINK_CLASS}`}
          >
            {t('saldo_history_open_ledger')}
          </a>
        )}
      </div>
    </div>
  )
}
