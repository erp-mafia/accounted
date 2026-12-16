'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { Button } from '@/components/ui/button'
import { AccountChip } from '@/components/ui/account-chip'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table-classes'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { PaymentStateLabel } from '@/components/supplier-invoices/PaymentStateLabel'
import { useSupplierInvoicePaymentFacts } from '@/components/supplier-invoices/use-payment-facts'
import { supplierInvoicePaymentState } from '@/lib/supplier-invoices/payment-state'
import { VoucherPeekLink } from '@/components/bookkeeping/VoucherPeekLink'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { PurchaseKind, PurchasePage, PurchaseRow } from '@/lib/bookkeeping/purchase-list'
import { cn, formatCurrency, formatDate } from '@/lib/utils'

type Filter = 'all' | PurchaseKind

// The kinds in the order the segments show them (lib/bookkeeping/purchase-list.ts PURCHASE_KINDS).
const KINDS: readonly PurchaseKind[] = ['supplier_invoice', 'bank', 'expense', 'other']

/** Rows a page brings; the rest follow on Visa fler (the server keeps the year, only the page travels). */
const PAGE = 300

/** The search waits for the typing to pause before it asks the server. */
const SEARCH_PAUSE_MS = 250

/** The list's request for one page: the year, the way in, the search and where the page starts. */
function purchasesUrl(periodId: string, filter: Filter, needle: string, offset: number): string {
  const params = new URLSearchParams({ fiscal_period_id: periodId, offset: String(offset), limit: String(PAGE) })
  if (filter !== 'all') params.set('kind', filter)
  if (needle) params.set('q', needle)
  return `/api/bookkeeping/purchases?${params}`
}

/**
 * Alla inköp (/purchases): every purchase the books hold for the year in one
 * list, whichever way it was booked (lib/bookkeeping/purchase-list.ts). The
 * server filters, searches, sums and pages; the list shows one page at a
 * time with the whole filtered set's count and sum. A row opens its
 * verifikat in the side panel. Leverantörsfakturor keeps the invoices' own
 * work (attest, payment).
 */
export function PurchaseList() {
  const t = useTranslations('purchase_list')
  const tCommon = useTranslations('common')
  const scope = useFiscalScope({ allowAll: false })
  const periodId = scope.periodId
  const [page, setPage] = useState<PurchasePage | null>(null)
  const [rows, setRows] = useState<PurchaseRow[]>([])
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [needle, setNeedle] = useState('')
  const [moreBusy, setMoreBusy] = useState(false)
  const [moreFailed, setMoreFailed] = useState(false)
  // The answer that belongs to what is on screen now: an older one is dropped.
  const generation = useRef(0)

  // Whether each leverantörsfaktura on screen is paid, asked once the rows are
  // there: the list itself reads the ledger and waits for nothing more.
  const paymentFacts = useSupplierInvoicePaymentFacts(
    rows.filter((row) => row.kind === 'supplier_invoice').map((row) => ({ id: row.id })),
    { by: 'verifikat' },
  )

  useEffect(() => {
    const timer = setTimeout(() => setNeedle(query.trim()), SEARCH_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [query])

  // Another year starts from the skeleton; another filter or search keeps the list until its answer.
  useEffect(() => {
    setPage(null)
    setRows([])
  }, [periodId])

  useEffect(() => {
    if (!scope.ready || !periodId) return
    const ctrl = new AbortController()
    const mine = ++generation.current
    setFailed(false)
    setMoreFailed(false)
    void (async () => {
      try {
        const res = await fetch(purchasesUrl(periodId, filter, needle, 0), { signal: ctrl.signal })
        if (!res.ok) throw new Error(String(res.status))
        const json = (await res.json()) as { data: PurchasePage }
        if (generation.current !== mine) return
        setPage(json.data)
        setRows(json.data.rows)
      } catch {
        if (!ctrl.signal.aborted && generation.current === mine) setFailed(true)
      }
    })()
    return () => ctrl.abort()
  }, [scope.ready, periodId, filter, needle, attempt])

  async function loadMore() {
    if (!periodId) return
    const mine = generation.current
    setMoreBusy(true)
    setMoreFailed(false)
    try {
      const res = await fetch(purchasesUrl(periodId, filter, needle, rows.length))
      if (!res.ok) throw new Error(String(res.status))
      const json = (await res.json()) as { data: PurchasePage }
      if (generation.current === mine) setRows((prev) => [...prev, ...json.data.rows])
    } catch {
      if (generation.current === mine) setMoreFailed(true)
    } finally {
      setMoreBusy(false)
    }
  }

  const kindLabel: Record<PurchaseKind, string> = {
    supplier_invoice: t('kind_supplier_invoice'),
    bank: t('kind_bank'),
    expense: t('kind_expense'),
    other: t('kind_other'),
  }
  const filterLabel: Record<Filter, string> = {
    all: t('filter_all'),
    supplier_invoice: t('filter_supplier_invoice'),
    bank: t('filter_bank'),
    expense: t('filter_expense'),
    other: t('filter_other'),
  }

  const counts = page?.counts
  const total = page?.total ?? { count: 0, amount: 0 }
  // A segment shows only when it has rows, or is the one chosen.
  const segments = (['all', ...KINDS] as Filter[]).filter((f) => f === 'all' || f === filter || (counts?.[f] ?? 0) > 0)
  const loading = !failed && page === null
  // Nothing bought this year at all: no toolbar, the empty state (convention 17).
  const yearEmpty = page !== null && page.counts.all === 0 && !needle && filter === 'all'

  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} help={<HelpPopover>{t('help')}</HelpPopover>} />

      {/* The toolbar hides while there is nothing to filter (convention 17). */}
      {!failed && !yearEmpty && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="overflow-x-auto">
            <SegmentedControl
              aria-label={t('filter_label')}
              value={filter}
              onChange={setFilter}
              className="whitespace-nowrap"
              options={segments.map((f) => ({ value: f, label: filterLabel[f], count: counts?.[f] }))}
            />
          </div>
          <ToolbarSearch
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('search_placeholder')}
            aria-label={t('search_placeholder')}
            containerClassName={TOOLBAR_SEARCH_END_CLASS}
          />
        </div>
      )}

      {failed ? (
        <LoadError title={t('load_error')} onRetry={() => setAttempt((n) => n + 1)} />
      ) : loading ? (
        <TableSkeleton rows={8} />
      ) : yearEmpty ? (
        <EmptyState title={t('empty_title')} description={t('empty_description')} />
      ) : (
        <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
          {/* On a phone (below sm) the row is Datum, Vad and Belopp. */}
          <table className="w-full border-collapse text-sm sm:min-w-[820px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_date')}</th>
                <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_voucher')}</th>
                {/* w-full: the description takes the width the other columns leave, and truncates only past it. */}
                <th className={cn(TH_CLASS, 'w-full')}>{t('col_what')}</th>
                <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_account')}</th>
                <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_kind')}</th>
                <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_underlag')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
              </tr>
            </thead>
            <tbody className="stagger-enter">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className={cn(TD_CLASS, 'text-muted-foreground')}>
                    {t('no_hits')}{' '}
                    <button
                      type="button"
                      className="text-foreground underline underline-offset-4"
                      onClick={() => {
                        setQuery('')
                        setNeedle('')
                        setFilter('all')
                      }}
                    >
                      {tCommon('clear_search')}
                    </button>
                  </td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.id} className="group relative hover:bg-secondary/35">
                    <td className={cn(TD_CLASS, 'date-figures whitespace-nowrap text-muted-foreground')}>{formatDate(row.date)}</td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap font-mono text-sm tabular-nums text-muted-foreground sm:table-cell')}>
                      {formatVoucher({ voucher_series: row.voucherSeries, voucher_number: row.voucherNumber })}
                    </td>
                    <td className={cn(TD_CLASS, 'max-w-0')}>
                      {/* The whole row opens the verifikat: the description carries the link, stretched over the row. */}
                      <VoucherPeekLink entryId={row.id} className="block min-w-0 truncate text-strong after:absolute after:inset-0" data-ph-mask="">
                        {row.description || t('unnamed')}
                      </VoucherPeekLink>
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap sm:table-cell')}>
                      <span className="inline-flex items-center gap-1.5">
                        <AccountChip account={row.account} name={row.accountName} />
                        {row.otherAccounts > 0 && (
                          <span className="text-xs text-muted-foreground">{t('more_accounts', { count: row.otherAccounts })}</span>
                        )}
                      </span>
                    </td>
                    {/* A leverantörsfaktura says whether it is paid under its kind, inside the 44px row. */}
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-foreground/80 sm:table-cell', paymentFacts[row.id] && 'py-1.5 leading-4')}>
                      {kindLabel[row.kind]}
                      {paymentFacts[row.id] && (
                        <PaymentStateLabel
                          state={supplierInvoicePaymentState(paymentFacts[row.id], { proof: paymentFacts[row.id].proof })}
                          status={paymentFacts[row.id].status}
                          layout="headline"
                          className="block text-xs leading-4"
                        />
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap sm:table-cell')}>
                      {/* Most rows have their underlag, so only the exception is said, as muted text. */}
                      {row.missingUnderlag ? <span className="text-muted-foreground">{t('underlag_missing')}</span> : null}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums text-strong')} data-ph-mask="">
                      {formatCurrency(row.amount)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot>
                {/* One cell per body column, hidden where the body's are, so a
                    phone's three columns stay three; the label sits under Vad. */}
                <tr className="border-t-total">
                  <td className={TD_CLASS} />
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'max-w-0 truncate font-medium text-strong')}>{t('total', { count: total.count })}</td>
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right font-medium tabular-nums text-strong')} data-ph-mask="">
                    {formatCurrency(total.amount)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
          {rows.length < total.count && (
            <div className="px-2 py-3">
              <Button variant="ghost" loading={moreBusy} onClick={() => void loadMore()}>
                {moreFailed ? t('show_more_failed') : t('show_more', { count: total.count - rows.length })}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
