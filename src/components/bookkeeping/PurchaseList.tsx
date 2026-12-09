'use client'

import { useEffect, useMemo, useState } from 'react'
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
import { VoucherPeekLink } from '@/components/bookkeeping/VoucherPeekLink'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { PurchaseKind, PurchaseRow } from '@/lib/bookkeeping/purchase-list'
import { cn, formatCurrency, formatDate } from '@/lib/utils'

type Filter = 'all' | PurchaseKind

// The kinds in the order the segments show them (lib/bookkeeping/purchase-list.ts PURCHASE_KINDS).
const KINDS: readonly PurchaseKind[] = ['supplier_invoice', 'bank', 'expense', 'other']

/** Rows drawn at once; the rest follow on Visa fler, so a year of imported history stays quick. */
const PAGE = 300

/**
 * Alla inköp (/purchases): every purchase the books hold for the year in one
 * list, whichever way it was booked (lib/bookkeeping/purchase-list.ts). A row
 * opens its verifikat in the side panel. The segments narrow it to one way
 * in; Leverantörsfakturor keeps the invoices' own work (attest, payment).
 */
export function PurchaseList() {
  const t = useTranslations('purchase_list')
  const tCommon = useTranslations('common')
  const scope = useFiscalScope({ allowAll: false })
  const [rows, setRows] = useState<PurchaseRow[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(PAGE)

  const periodId = scope.periodId
  useEffect(() => {
    if (!scope.ready || !periodId) return
    const ctrl = new AbortController()
    setRows(null)
    setFailed(false)
    setLimit(PAGE)
    void (async () => {
      try {
        const res = await fetch(`/api/bookkeeping/purchases?fiscal_period_id=${encodeURIComponent(periodId)}`, { signal: ctrl.signal })
        if (!res.ok) throw new Error(String(res.status))
        const json = (await res.json()) as { data: { rows: PurchaseRow[] } }
        setRows(json.data.rows)
      } catch {
        if (!ctrl.signal.aborted) setFailed(true)
      }
    })()
    return () => ctrl.abort()
  }, [scope.ready, periodId, attempt])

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

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, supplier_invoice: 0, bank: 0, expense: 0, other: 0 }
    for (const r of rows ?? []) {
      c.all++
      c[r.kind]++
    }
    return c
  }, [rows])

  const needle = query.trim().toLowerCase()
  const shown = useMemo(
    () =>
      (rows ?? []).filter(
        (r) =>
          (filter === 'all' || r.kind === filter) &&
          (!needle ||
            r.description.toLowerCase().includes(needle) ||
            (r.accountName ?? '').toLowerCase().includes(needle) ||
            r.account.startsWith(needle) ||
            formatVoucher({ voucher_series: r.voucherSeries, voucher_number: r.voucherNumber }).toLowerCase() === needle),
      ),
    [rows, filter, needle],
  )
  const total = useMemo(() => shown.reduce((sum, r) => sum + r.amount, 0), [shown])

  // A segment shows only when it has rows, or is the one chosen.
  const segments = (['all', ...KINDS] as Filter[]).filter((f) => f === 'all' || f === filter || counts[f] > 0)
  const loading = !failed && rows === null

  return (
    <div className="space-y-4">
      <PageHeader title={t('title')} help={<HelpPopover>{t('help')}</HelpPopover>} />

      {/* The toolbar hides while there is nothing to filter (convention 17). */}
      {!failed && (rows === null || rows.length > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="overflow-x-auto">
            <SegmentedControl
              aria-label={t('filter_label')}
              value={filter}
              onChange={(next) => {
                setFilter(next)
                setLimit(PAGE)
              }}
              className="whitespace-nowrap"
              options={segments.map((f) => ({ value: f, label: filterLabel[f], count: rows ? counts[f] : undefined }))}
            />
          </div>
          <ToolbarSearch
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setLimit(PAGE)
            }}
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
      ) : rows!.length === 0 ? (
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
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={7} className={cn(TD_CLASS, 'text-muted-foreground')}>
                    {t('no_hits')}{' '}
                    <button
                      type="button"
                      className="text-foreground underline underline-offset-4"
                      onClick={() => {
                        setQuery('')
                        setFilter('all')
                      }}
                    >
                      {tCommon('clear_search')}
                    </button>
                  </td>
                </tr>
              ) : (
                shown.slice(0, limit).map((row) => (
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
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-foreground/80 sm:table-cell')}>{kindLabel[row.kind]}</td>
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
            {shown.length > 0 && (
              <tfoot>
                {/* One cell per body column, hidden where the body's are, so a
                    phone's three columns stay three; the label sits under Vad. */}
                <tr className="border-t-total">
                  <td className={TD_CLASS} />
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'max-w-0 truncate font-medium text-strong')}>{t('total', { count: shown.length })}</td>
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right font-medium tabular-nums text-strong')} data-ph-mask="">
                    {formatCurrency(total)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
          {shown.length > limit && (
            <div className="px-2 py-3">
              <Button variant="ghost" onClick={() => setLimit((n) => n + PAGE)}>
                {t('show_more', { count: shown.length - limit })}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
