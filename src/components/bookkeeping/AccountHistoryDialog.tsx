'use client'

import { useMemo } from 'react'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { DocumentTextIcon } from '@/components/icons'
import { useReportPages } from '@/lib/hooks/use-report-pages'
import {
  accountHistoryLinesUrl,
  accountHistoryNextUrl,
  type AccountHistoryCursor,
} from '@/lib/bookkeeping/account-history'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { huvudbokDrilldownHref } from '@/lib/reports/report-drilldown'
import { formatAmount, formatDate } from '@/lib/utils'
import type { GeneralLedgerLine } from '@/lib/reports/general-ledger'

/** One page of the general-ledger lines route for the account. */
export interface AccountHistoryPage {
  lines: GeneralLedgerLine[]
  next?: AccountHistoryCursor | null
}

interface AccountHistoryDialogProps {
  accountNumber: string
  accountName?: string
  periodId: string
  /** The fiscal period's first day. */
  fromDate: string
  /** The voucher's date: the saldo beside the account is read as of this day. */
  toDate: string
  /** The saldo the dialog was opened from, shown in the footer as its sum. */
  balance: number
  onClose: () => void
}

/**
 * The posted vouchers behind an account's saldo: the account's huvudbok from
 * the fiscal period's first day through the voucher's date, a page at a time,
 * with the running saldo after each line. The footer repeats the saldo that
 * was clicked, so the list is checked against the figure it explains.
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
    (page) => accountHistoryNextUrl(firstUrl, page.next),
  )
  const ledgerHref = useMemo(
    () => huvudbokDrilldownHref(accountNumber, { fromDate, toDate }),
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
        // Enter on the dialog's own buttons and links stays theirs: the form
        // around the dialog reads Enter as "open the review" otherwise.
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.stopPropagation()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('saldo_history_title')}</DialogTitle>
          <DialogDescription>
            <span data-ph-mask="">
              {accountNumber}
              {accountName ? ` ${accountName}` : ''}
            </span>
            {' · '}
            {t('saldo_history_through', { date: formatDate(toDate) })}
          </DialogDescription>
        </DialogHeader>
        <AccountHistoryView
          lines={pages.flatMap((page) => page.lines)}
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
  loading: boolean
  error: string | null
  hasMore: boolean
  balance: number
  toDate: string
  ledgerHref: string
  onRetry: () => void
  onLoadMore: () => void
}

/** The dialog body for the pages read so far. Rendered in the dialog, and on its own in tests. */
export function AccountHistoryView({
  lines,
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

  if (error && lines.length === 0) {
    return <LoadError title={error} onRetry={onRetry} />
  }
  if (loading && lines.length === 0) {
    return (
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
    )
  }
  if (lines.length === 0) {
    return (
      <EmptyState
        icon={DocumentTextIcon}
        title={t('saldo_history_empty_title')}
        description={t('saldo_history_empty_description', { date: formatDate(toDate) })}
      />
    )
  }

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto -mx-2 px-2">
        <table className="w-full min-w-[560px] text-sm">
          <thead className="[&_th]:font-medium [&_th]:text-xs [&_th]:tracking-wider [&_th]:text-muted-foreground">
            <tr className="border-b text-left">
              <th className="py-2 w-16">{tLedger('th_voucher')}</th>
              <th className="py-2 w-24">{tLedger('th_date')}</th>
              <th className="py-2">{tLedger('th_description')}</th>
              <th className="py-2 w-24 text-right">{tLedger('th_debit')}</th>
              <th className="py-2 w-24 text-right">{tLedger('th_credit')}</th>
              <th className="py-2 w-28 text-right">{tLedger('th_balance')}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => (
              <tr key={`${line.journal_entry_id}-${index}`} className="border-b last:border-0">
                <td className="py-1.5 font-mono text-xs">
                  <a
                    href={`/bookkeeping/${line.journal_entry_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={t('saldo_history_open_voucher')}
                    className="text-foreground underline underline-offset-4 decoration-foreground/25 hover:decoration-foreground transition-colors"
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

      {(loading || hasMore || error) && (
        <div className="flex items-center gap-3 text-sm text-muted-foreground">
          {loading && <span>{tLedger('loading_lines')}</span>}
          {error && (
            <>
              <span className="text-destructive">{error}</span>
              <Button variant="link" onClick={onRetry}>
                {tCommon('retry')}
              </Button>
            </>
          )}
          {hasMore && (
            <Button variant="outline" onClick={onLoadMore}>
              {tCommon('load_more')}
            </Button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t-hairline pt-3 text-sm">
        <span className="tabular-nums text-muted-foreground" data-ph-mask="">
          {t('saldo_history_balance', { date: formatDate(toDate), amount: formatAmount(balance) })}
        </span>
        <a href={ledgerHref} target="_blank" rel="noopener noreferrer" className={QUIET_LINK_CLASS}>
          {t('saldo_history_open_ledger')}
        </a>
      </div>
    </div>
  )
}
