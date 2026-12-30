'use client'

import { useTranslations } from 'next-intl'
import { useState, useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { ChevronDownIcon, ChevronRightIcon, ExclamationCircleIcon } from '@/components/icons'
import { Skeleton } from '@/components/ui/skeleton'
import { formatAmount, formatDate } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import {
  createSourceLoader,
  type ReportSourceLine,
  type ReportSourceFetcher,
  type SourceLoaderState,
} from '@/lib/reports/source-lines'

interface UseSourceLinesResult extends SourceLoaderState {
  load: () => Promise<void>
}

/**
 * Hook owning the lazy fetch + caching of source lines. Thin wrapper on top
 * of `createSourceLoader` from `lib/reports/source-lines` so the loading
 * semantics can be unit-tested in node without DOM.
 *
 * The cache lives per-instance: reopening the same row never refetches. It
 * belongs to the fetcher: a new one (another period) starts empty, and a late
 * answer to the earlier one is never shown.
 */
export function useSourceLines(fetcher: ReportSourceFetcher): UseSourceLinesResult {
  // The loader is stable for the lifetime of the fetcher reference; callers
  // are expected to memoise their fetcher with `useMemo` (every callsite in
  // `reports/page.tsx` does).
  const loader = useMemo(() => createSourceLoader(fetcher), [fetcher])
  const state = useSyncExternalStore(loader.subscribe, loader.getState, loader.getState)

  return { ...state, load: loader.load }
}

/**
 * Variant where the toggle and the expansion are placed by the caller. The
 * caller renders `toggle` inside the aggregated `<tr>`, then below renders
 * `panel(n)` as a sibling `<tr>` so its `<td colSpan={n}>` lines up with the
 * rest of the table.
 *
 * Both are elements of module-level components, not components defined in
 * the hook: a component defined during render is a new type on every render,
 * so React remounted the button on each toggle and keyboard focus dropped to
 * the page after Enter or Space.
 */
export function useReportRowExpansion(fetcher: ReportSourceFetcher, rowId: string) {
  const [expanded, setExpanded] = useState(false)
  const { lines, error, load } = useSourceLines(fetcher)

  // An open row lists what its fetcher reads: it loads when it opens, and
  // again when it gets a new fetcher while open.
  useEffect(() => {
    if (expanded) void load()
  }, [expanded, load])

  const onToggle = useCallback(() => setExpanded((open) => !open), [])

  const toggle = <RowExpansionToggle expanded={expanded} onToggle={onToggle} rowId={rowId} />

  const panel = (colSpan: number) =>
    expanded ? (
      <ExpansionPanelRow
        colSpan={colSpan}
        error={error}
        lines={lines}
        rowId={rowId}
      />
    ) : null

  return { expanded, toggle, panel }
}

function RowExpansionToggle({
  expanded,
  onToggle,
  rowId,
}: {
  expanded: boolean
  onToggle: () => void
  rowId: string
}) {
  const t = useTranslations('reports')
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-controls={`expansion-${rowId}`}
      aria-label={expanded ? t('row_hide_vouchers') : t('row_show_vouchers')}
      className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground hover:bg-secondary/60 transition-colors"
    >
      {expanded ? (
        <ChevronDownIcon className="h-4 w-4" />
      ) : (
        <ChevronRightIcon className="h-4 w-4" />
      )}
    </button>
  )
}

/**
 * Body of the expansion when used in a sibling `<tr>` (used by
 * `useReportRowExpansion`'s Panel).
 */
function ExpansionPanelRow({
  colSpan,
  error,
  lines,
  rowId,
}: {
  colSpan: number
  error: string | null
  lines: ReportSourceLine[] | null
  rowId: string
}) {
  return (
    <tr className="bg-muted/20">
      <td colSpan={colSpan} id={`expansion-${rowId}`} className="p-0">
        <ExpansionContent error={error} lines={lines} />
      </td>
    </tr>
  )
}

function ExpansionContent({
  error,
  lines,
}: {
  error: string | null
  lines: ReportSourceLine[] | null
}) {
  const t = useTranslations('reports')
  if (error) {
    return (
      <div className="px-4 py-3 flex items-center gap-2 text-sm text-destructive">
        <ExclamationCircleIcon className="h-4 w-4" />
        {error}
      </div>
    )
  }

  // An open row with neither lines nor an error is still loading them.
  if (!lines) {
    return (
      <div className="px-4 py-3 space-y-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-5/6" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    )
  }

  if (lines.length === 0) {
    return (
      <div className="px-4 py-3 text-sm text-muted-foreground">
        {t('row_no_vouchers')}
      </div>
    )
  }

  return (
    <div className="px-4 py-2">
      <table className="w-full text-xs">
        <thead className="[&_th]:font-medium [&_th]:text-xs [&_th]:text-muted-foreground">
          <tr className="text-left">
            <th className="py-1 w-24">{t('table_voucher')}</th>
            <th className="py-1 w-24">{t('table_date')}</th>
            <th className="py-1">{t('table_description')}</th>
            <th className="py-1 w-24 text-right">{t('table_debit')}</th>
            <th className="py-1 w-24 text-right">{t('table_credit')}</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => (
            <tr key={`${formatVoucher(line)}-${line.journal_entry_id}`} className="border-t-hairline">
              <td className="py-1.5">
                {line.journal_entry_id ? (
                  <Link
                    href={`/bookkeeping/${line.journal_entry_id}`}
                    className="font-mono text-foreground hover:underline underline-offset-[3px]"
                  >
                    {formatVoucher(line)}
                  </Link>
                ) : (
                  <span className="font-mono text-muted-foreground">-</span>
                )}
              </td>
              <td className="py-1.5 date-figures text-muted-foreground">
                {line.date ? formatDate(line.date) : ''}
              </td>
              <td className="py-1.5 truncate max-w-md" title={line.description}>
                {line.description}
              </td>
              {/* translate="no": a translated page would keep a figure's old value once React updates it. */}
              <td translate="no" className="py-1.5 text-right tabular-nums">
                {line.debit > 0 ? formatAmount(line.debit) : ''}
              </td>
              <td translate="no" className="py-1.5 text-right tabular-nums">
                {line.credit > 0 ? formatAmount(line.credit) : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
