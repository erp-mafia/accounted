'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { InfoTooltip } from '@/components/ui/info-tooltip'
import { LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { AccountNumber } from '@/components/ui/account-number'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { XMarkIcon } from '@/components/icons'
import {
  ReportEmptyState,
  ReportErrorCard,
  ReportLoadingCard,
  reportQuery,
} from '@/components/reports/report-view-shared'
import { useReportData } from '@/lib/hooks/use-report-data'
import { useReportPages } from '@/lib/hooks/use-report-pages'
import { cn, formatAmount, formatDate, formatWholeKr } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import {
  monthCellLines,
  monthColumnLabels,
  monthGridAccounts,
  monthLongLabel,
  moveMonthGridCell,
  resolveMonthGridKey,
  splitAtResultAfterFinancial,
  type MonthGridCell,
} from '@/lib/reports/month-grid'
import type {
  ResultatrapportMonth,
  ResultatrapportMonthsFigures,
  ResultatrapportMonthsReport,
  ResultatrapportMonthsRow,
  ResultatrapportMonthsSubgroup,
} from '@/lib/reports/resultatrapport-months'
import type { DimensionFilterValue } from '@/components/reports/DimensionFilter'

// --- Resultatrapport per månad ---
//
// The resultatrapport for the fiscal year, one column per month and Totalt
// (lib/reports/resultatrapport-months.ts). A cell opens the account's huvudbok
// lines for that month in a panel under the grid; the arrows move the cell and
// Esc closes the panel while the grid or the panel has focus.

/** The account column stays put while the months scroll sideways (a phone). */
const STICKY_COLUMN_CLASS = 'sticky left-0 z-10 bg-background'
/** Totalt stays in view on the right while the months scroll between it and the account. */
const STICKY_TOTAL_CLASS = 'sticky right-0 z-10 bg-background pl-4'

/** A month column's cells: whole kronor, tight enough for twelve months beside the account. */
const MONTH_CELL_CLASS = 'whitespace-nowrap pl-2 pr-1.5 text-right tabular-nums'
/**
 * The account column has a width of its own, so twelve months that do not fit
 * scroll under it instead of squeezing it: the number and the name where the
 * grid has the room, the number alone (its name in the number's tooltip) where
 * it has not.
 */
const ACCOUNT_COL_CLASS = 'w-60 @max-[1120px]:w-24'

/** One huvudbok line as the general ledger lines route returns it. */
interface LedgerLine {
  date: string
  voucher_series: string
  voucher_number: number
  journal_entry_id: string
  description: string
  debit: number
  credit: number
}

interface LedgerLinesPage {
  lines: LedgerLine[]
  next?: { date: string; voucher_number: number; line_id: string } | null
}

/** What the effect after a selection change does: scroll the grid into view, move focus, or give it back. */
type PendingFocus = { kind: 'open' | 'move' } | { kind: 'close'; cell: MonthGridCell }

export default function ResultatrapportMonthsView({
  periodId,
  dimensionFilter = null,
}: {
  periodId: string
  dimensionFilter?: DimensionFilterValue | null
}) {
  const t = useTranslations('reports')
  const locale = useLocale()
  const query = reportQuery(periodId, undefined, dimensionFilter)
  const { data, loading, error, refetch } = useReportData<ResultatrapportMonthsReport>(
    `/api/reports/resultatrapport/months?${query}`,
    t('months_load_failed'),
  )

  const [selected, setSelected] = useState<MonthGridCell | null>(null)
  // Another year or filter starts without a selection (adjusting state
  // during render, not in an effect).
  const [selectionScope, setSelectionScope] = useState(query)
  if (selectionScope !== query) {
    setSelectionScope(query)
    setSelected(null)
  }

  const wrapperRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const pending = useRef<PendingFocus | null>(null)

  const accounts = useMemo(() => (data ? monthGridAccounts(data.groups) : []), [data])
  const labels = useMemo(() => (data ? monthColumnLabels(data.months.map((m) => m.month), locale) : []), [data, locale])
  const leftOut = useMemo(() => new Set(data?.left_out_entry_ids ?? []), [data])

  useEffect(() => {
    const next = pending.current
    pending.current = null
    if (!next) return
    const cellOf = (cell: MonthGridCell) =>
      gridRef.current?.querySelector<HTMLElement>(`[data-cell="${cell.account}-${cell.month}"]`) ?? null
    if (next.kind === 'close') {
      const cell = cellOf(next.cell)
      ;(cell?.querySelector('button') ?? wrapperRef.current)?.focus({ preventScroll: true })
      return
    }
    if (!selected) return
    // The panel opens under the grid: bring the grid's top under the top bar,
    // so the grid (held to half the screen while the panel is open) and the
    // panel are both in view.
    if (next.kind === 'open') wrapperRef.current?.scrollIntoView({ block: 'start' })
    const cell = cellOf(selected)
    if (!cell) return
    if (next.kind === 'move') {
      ;(cell.querySelector('button') ?? wrapperRef.current)?.focus({ preventScroll: true })
    }
    cell.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected])

  if (loading) {
    return <ReportLoadingCard />
  }

  if (error) {
    return <ReportErrorCard message={error} onRetry={refetch} />
  }

  if (!data || (data.groups.length === 0 && !data.internal_accounting)) {
    return <ReportEmptyState title={t('months_empty_title')} description={t('months_empty_description')} />
  }

  const months = data.months
  // The first month still running carries the explanation; the months after
  // it read muted the same way and need no second one.
  const firstRunning = months.findIndex((m) => !m.complete)
  const columnCount = months.length + 2
  // A cell opens its huvudbok lines, which are one dimension value's: over
  // several values the cells are plain figures.
  const cellsOpen = !dimensionFilter || dimensionFilter.codes.length === 1

  const choose = (cell: MonthGridCell, kind: 'open' | 'move') => {
    pending.current = { kind: selected === null ? 'open' : kind }
    setSelected(cell)
  }

  const close = () => {
    if (selected) pending.current = { kind: 'close', cell: selected }
    setSelected(null)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!selected) return
    const action = resolveMonthGridKey(e.nativeEvent, document)
    if (action === null) return
    e.preventDefault()
    if (action === 'close') {
      close()
      return
    }
    choose(moveMonthGridCell(selected, action, accounts, months.length), 'move')
  }

  const selectedRow = selected ? findRow(data, selected.account) : null

  const amountCells = (figures: ResultatrapportMonthsFigures, account: string) =>
    figures.months.map((amount, index) => {
      const isSelected = selected?.account === account && selected.month === index
      const shown = Math.abs(amount) >= 0.005
      return (
        <td
          key={index}
          data-cell={`${account}-${index}`}
          className={cn(VTD_CLASS, 'p-0', isSelected && 'bg-secondary')}
        >
          {shown && !cellsOpen ? (
            <span
              className={cn(
                MONTH_CELL_CLASS,
                'flex h-9 w-full items-center justify-end pointer-coarse:min-h-10',
                !months[index].complete && 'text-muted-foreground',
              )}
            >
              {formatWholeKr(amount)}
            </span>
          ) : shown ? (
            <button
              type="button"
              onClick={() => choose({ account, month: index }, 'move')}
              aria-pressed={isSelected}
              className={cn(
                MONTH_CELL_CLASS,
                'flex h-9 w-full items-center justify-end transition-colors duration-150 hover:bg-secondary/60 pointer-coarse:min-h-10',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70',
                !months[index].complete && 'text-muted-foreground',
              )}
            >
              {formatWholeKr(amount)}
            </button>
          ) : null}
        </td>
      )
    })

  const accountRow = (row: ResultatrapportMonthsRow) => (
    <tr key={row.account_number}>
      <td className={cn(VTD_CLASS, STICKY_COLUMN_CLASS)}>
        <div className={cn('flex items-baseline gap-2 overflow-hidden', ACCOUNT_COL_CLASS)}>
          <AccountNumber number={row.account_number} name={row.account_name} />
          <span
            data-ph-mask=""
            className={cn('truncate @max-[1120px]:hidden', selected?.account === row.account_number && 'text-strong')}
          >
            {row.account_name}
          </span>
        </div>
      </td>
      {amountCells(row, row.account_number)}
      <td className={cn(VTD_CLASS, STICKY_TOTAL_CLASS, 'whitespace-nowrap pr-0 text-right font-medium tabular-nums')}>
        {formatWholeKr(row.total)}
      </td>
    </tr>
  )

  const sumRow = (key: string, label: string, figures: ResultatrapportMonthsFigures) => (
    <tr key={key}>
      <td className={cn(TOTAL_TD_CLASS, STICKY_COLUMN_CLASS)}>
        <div title={label} className={cn('truncate', ACCOUNT_COL_CLASS)}>
          {label}
        </div>
      </td>
      {figures.months.map((amount, index) => (
        <td
          key={index}
          className={cn(TOTAL_TD_CLASS, MONTH_CELL_CLASS, !months[index].complete && 'text-muted-foreground')}
        >
          {formatWholeKr(amount)}
        </td>
      ))}
      <td className={cn(TOTAL_TD_CLASS, STICKY_TOTAL_CLASS, 'whitespace-nowrap pr-0 text-right')}>
        {formatWholeKr(figures.total)}
      </td>
    </tr>
  )

  const bandRow = (key: string, label: string) => (
    <tr key={key}>
      <td colSpan={columnCount} className="border-b-hairline pb-1 pt-4 text-xs font-medium text-muted-foreground">
        <span className="sticky left-0">{label}</span>
      </td>
    </tr>
  )

  const subgroupRows = (sub: ResultatrapportMonthsSubgroup) => (
    <React.Fragment key={sub.key}>
      {bandRow(`band-${sub.key}`, sub.label)}
      {sub.rows.map(accountRow)}
      {sumRow(`sum-${sub.key}`, sub.total_label, sub.subtotal)}
    </React.Fragment>
  )

  return (
    <div
      ref={wrapperRef}
      role="group"
      aria-label={t('months_grid_label')}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="scroll-mt-14 space-y-6 outline-none"
    >
      <div
        ref={gridRef}
        // Open, the grid keeps to half the screen so the panel under it stays in view.
        className={cn('@container overflow-auto', selected && 'max-h-[50vh]')}
      >
        <table className="w-full min-w-max border-separate border-spacing-0 text-sm">
          <thead>
            <tr>
              <th className={cn(VTH_CLASS, STICKY_COLUMN_CLASS, 'top-0 z-20')}>
                <div className={ACCOUNT_COL_CLASS}>{t('months_col_account')}</div>
              </th>
              {months.map((month, index) => (
                <th
                  key={month.month}
                  className={cn(
                    VTH_CLASS,
                    'sticky top-0 z-10 bg-background',
                    MONTH_CELL_CLASS,
                    selected?.month === index && 'text-foreground',
                  )}
                >
                  {index === firstRunning ? (
                    <InfoTooltip content={t('months_not_ended')} side="top" align="end">
                      {labels[index]}
                    </InfoTooltip>
                  ) : (
                    labels[index]
                  )}
                </th>
              ))}
              <th className={cn(VTH_CLASS, STICKY_TOTAL_CLASS, 'top-0 z-20 pr-0 text-right')}>
                {t('months_col_total')}
              </th>
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {data.groups.map((group) => {
              if (!group.subgroups) {
                return (
                  <React.Fragment key={group.class}>
                    {bandRow(`band-${group.class}`, group.class_label)}
                    {group.rows.map(accountRow)}
                    {sumRow(`sum-${group.class}`, t('months_sum'), group.subtotal)}
                  </React.Fragment>
                )
              }
              // Class 8 in the resultaträkning's blocks: Resultat efter
              // finansiella poster after the blocks above that line.
              const { above, below } = splitAtResultAfterFinancial(group.subgroups)
              return (
                <React.Fragment key={group.class}>
                  {bandRow(`band-${group.class}`, group.class_label)}
                  {above.map(subgroupRows)}
                  {data.result_after_financial &&
                    sumRow('result-after-financial', data.result_after_financial.label, data.result_after_financial)}
                  {below.map(subgroupRows)}
                </React.Fragment>
              )
            })}
            {sumRow('net-result', t('months_net_result'), data.net_result)}
            {data.internal_accounting && (
              <>
                {sumRow('internal-accounting', t('view_internal_accounting'), data.internal_accounting.amount)}
                {sumRow('result-with-internal-accounting', t('view_result_with_internal_accounting'), data.internal_accounting.result)}
              </>
            )}
          </tbody>
        </table>
      </div>

      {selected && selectedRow && (
        <MonthCellPanel
          // A new cell is a new list: its pages start over.
          key={`${selected.account}-${selected.month}`}
          periodId={periodId}
          dimensionFilter={dimensionFilter}
          row={selectedRow}
          month={months[selected.month]}
          amount={selectedRow.months[selected.month]}
          leftOut={leftOut}
          onClose={close}
        />
      )}
    </div>
  )
}

/** The grid row of an account, wherever it sits (class 8's rows sit in its blocks too). */
function findRow(report: ResultatrapportMonthsReport, account: string): ResultatrapportMonthsRow | null {
  for (const group of report.groups) {
    const row = group.rows.find((r) => r.account_number === account)
    if (row) return row
  }
  return null
}

/**
 * The huvudbok lines behind one cell, under the grid: the account's lines in
 * the month from the huvudbok's own route, without the verifikat the report
 * leaves out, and the cell's amount as their sum.
 */
function MonthCellPanel({
  periodId,
  dimensionFilter,
  row,
  month,
  amount,
  leftOut,
  onClose,
}: {
  periodId: string
  dimensionFilter: DimensionFilterValue | null
  row: ResultatrapportMonthsRow
  month: ResultatrapportMonth
  amount: number
  leftOut: ReadonlySet<string>
  onClose: () => void
}) {
  const t = useTranslations('reports')
  const tCommon = useTranslations('common')
  const locale = useLocale()
  const params = new URLSearchParams({
    period_id: periodId,
    account: row.account_number,
    from_date: month.start,
    to_date: month.end,
  })
  if (dimensionFilter) {
    params.set('dim_no', dimensionFilter.dimNo)
    // One value: the view opens no cell over several (cellsOpen).
    params.set('dim_code', dimensionFilter.codes[0])
  }
  const first = `/api/reports/general-ledger/lines?${params}`
  const { pages, loading, error, hasMore, loadMore, retry } = useReportPages<LedgerLinesPage>(
    first,
    t('months_lines_failed'),
    (page) =>
      page.next
        ? `${first}&${new URLSearchParams({
            after_date: page.next.date,
            after_voucher: String(page.next.voucher_number),
            after_line: page.next.line_id,
          })}`
        : null,
  )
  const { lines, leftOutVouchers } = useMemo(
    () => monthCellLines(pages.flatMap((page) => page.lines), leftOut),
    [pages, leftOut],
  )

  return (
    <section aria-label={`${row.account_number} ${row.account_name}`} className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <h2 data-ph-mask="" className="min-w-0 truncate text-[13px] font-medium text-strong">
          {row.account_number} {row.account_name} · {monthLongLabel(month.month, locale)}
        </h2>
        <Button variant="ghost" size="icon" aria-label={tCommon('close')} onClick={onClose}>
          <XMarkIcon className="h-4 w-4" />
        </Button>
      </div>

      {error ? (
        <LoadError title={error} onRetry={retry} />
      ) : lines.length === 0 ? (
        loading ? (
          <LateReveal>
            {[1, 2, 3].map((i) => (
              <div key={i} className="flex h-9 items-center justify-between border-b-hairline">
                <Skeleton className="h-3.5 w-56" />
                <Skeleton className="h-3.5 w-20" />
              </div>
            ))}
          </LateReveal>
        ) : hasMore ? null : (
          <p className="py-2 text-[13px] text-muted-foreground">{t('months_lines_none')}</p>
        )
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr>
                <th className={VTH_CLASS}>{t('months_lines_date')}</th>
                <th className={VTH_CLASS}>{t('months_lines_voucher')}</th>
                <th className={cn(VTH_CLASS, 'w-full')}>{t('months_lines_text')}</th>
                <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('months_lines_amount')}</th>
              </tr>
            </thead>
            <tbody className="stagger-enter">
              {lines.map((line, index) => (
                <tr key={`${line.journal_entry_id}-${index}`}>
                  <td className={cn(VTD_CLASS, 'date-figures whitespace-nowrap')}>{formatDate(line.date)}</td>
                  <td className={cn(VTD_CLASS, 'whitespace-nowrap')}>
                    <Link
                      href={`/bookkeeping/${line.journal_entry_id}`}
                      className="font-mono text-xs text-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors duration-150 hover:decoration-foreground"
                    >
                      {formatVoucher(line)}
                    </Link>
                  </td>
                  <td className={cn(VTD_CLASS, 'max-w-0')}>
                    <span className="block truncate">{line.description}</span>
                  </td>
                  <td className={cn(VTD_CLASS, 'whitespace-nowrap pr-0 text-right tabular-nums')}>
                    {formatAmount(line.amount)}
                  </td>
                </tr>
              ))}
            </tbody>
            {!hasMore && (
              <tfoot>
                <tr>
                  <td colSpan={3} className={TOTAL_TD_CLASS}>
                    {t('months_sum')}
                  </td>
                  <td className={cn(TOTAL_TD_CLASS, 'whitespace-nowrap pr-0 text-right')}>{formatAmount(amount)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}

      {hasMore && !error && (
        <Button variant="outline" onClick={loadMore} loading={loading}>
          {tCommon('load_more')}
        </Button>
      )}
      {leftOutVouchers > 0 && (
        <p className="text-xs text-muted-foreground">{t('months_lines_left_out', { count: leftOutVouchers })}</p>
      )}
    </section>
  )
}
