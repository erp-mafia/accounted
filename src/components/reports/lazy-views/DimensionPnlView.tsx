'use client'

import React, { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent } from '@/components/ui/card'
import { AttnLine } from '@/components/ui/attn-line'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { dimensionPnlMeasure, type DimensionPnlMeasure } from '@/lib/reports/dimension-pnl-measure'
import { AccountNumber } from '@/components/ui/account-number'
import { ReportExportMenu } from '@/components/reports/ReportExportMenu'
import {
  ReportEmptyState,
  ReportErrorCard,
  ReportLoadingCard,
  reportQuery,
} from '@/components/reports/report-view-shared'
import { useDimensions } from '@/lib/reference-data/hooks'
import { useReportData } from '@/lib/hooks/use-report-data'
import { cn, formatAmount, formatCurrency, formatDate } from '@/lib/utils'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import type { DateRangeValue } from '@/components/common/ReportDateRange'
import type { DimensionPnlReport } from '@/types'

// --- Resultat per projekt/kostnadsställe (dimension P&L matrix) ---

export default function DimensionPnlView({ periodId, dateRange, budgetId = null }: { periodId: string; dateRange: DateRangeValue; budgetId?: string | null }) {
  const t = useTranslations('reports')
  const [dimNo, setDimNo] = useState('6')
  // With a budget: Utfall, Budget or Avvikelse in the same matrix (accounted#134).
  const [measure, setMeasure] = useState<DimensionPnlMeasure>('actual')
  const reportQs = `${reportQuery(periodId, dateRange)}&dim_no=${encodeURIComponent(dimNo)}${budgetId ? `&budget_id=${budgetId}` : ''}`
  // Race-safe when the pivot or the window changes mid-flight: only the
  // answer for the current query string lands.
  const { data: raw, loading, error, refetch } = useReportData<DimensionPnlReport>(
    `/api/reports/dimension-pnl?${reportQs}`,
    t('dimension_cross_load_error'),
  )

  // Registered dimensions for the pivot picker, from the session cache
  // (lib/reference-data); best-effort, the report defaults to projekt while
  // the registry is unavailable.
  const { dimensions } = useDimensions()
  const dims = useMemo(
    () => dimensions.map((d) => ({ sie_dim_no: d.sie_dim_no, name: d.name })),
    [dimensions],
  )

  const pivotPicker = dims.length > 1 && (
    <div className="flex flex-wrap items-center gap-1.5">
      {dims.map((d) => {
        const active = String(d.sie_dim_no) === dimNo
        return (
          <button
            key={d.sie_dim_no}
            type="button"
            onClick={() => setDimNo(String(d.sie_dim_no))}
            className={
              active
                ? 'px-3 py-1.5 text-xs rounded-md border transition-colors duration-150 bg-secondary border-border text-foreground'
                : 'px-3 py-1.5 text-xs rounded-md border transition-colors duration-150 bg-transparent border-border text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
            }
          >
            {d.name}
          </button>
        )
      })}
    </div>
  )

  if (loading) {
    return (
      <div className="space-y-4">
        {pivotPicker}
        <ReportLoadingCard />
      </div>
    )
  }

  if (error) {
    return (
      <div className="space-y-4">
        {pivotPicker}
        <ReportErrorCard message={error} onRetry={refetch} />
      </div>
    )
  }

  if (!raw || raw.groups.length === 0) {
    return (
      <div className="space-y-4">
        {pivotPicker}
        <ReportEmptyState
          title={t('dimension_cross_empty_title')}
          description={t('view_dimension_pnl_empty')}
        />
      </div>
    )
  }

  const budgetApplied = raw.budget?.applied === true
  const data = dimensionPnlMeasure(raw, budgetApplied ? measure : 'actual')

  const columnLabel = (c: DimensionPnlReport['columns'][number]) =>
    c.code === null ? t('dimension_cross_untagged') : c.code

  const colCount = 2 + data.columns.length + 1

  return (
    <div className="space-y-4">
      {raw.budget && !budgetApplied && <AttnLine>{t('budget_partial_month')}</AttnLine>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {pivotPicker}
          {budgetApplied && (
            <SegmentedControl<DimensionPnlMeasure>
              value={measure}
              onChange={setMeasure}
              options={[
                { value: 'actual', label: t('measure_actual') },
                { value: 'budget', label: t('budget_column') },
                { value: 'deviation', label: t('deviation_column') },
              ]}
            />
          )}
          {/* The window the amounts cover, as the server computed it: a
              quarter picked above reads as that quarter, not the year to date. */}
          <p className="text-sm text-muted-foreground tabular-nums">
            {t('date_range_label')}:{' '}
            {t('date_range_custom_summary', {
              from: formatDate(data.period.start),
              to: formatDate(data.period.end),
            })}
          </p>
        </div>
        <ReportExportMenu items={[{ format: 'xlsx', href: `/api/reports/dimension-pnl/xlsx?${reportQs}` }]} />
      </div>

      <Card>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className={cn(VTH_CLASS, 'w-20')}>{t('months_col_account')}</th>
                  <th className={VTH_CLASS}>{t('table_account_name')}</th>
                  {data.columns.map((c, i) => (
                    /* data-ph-mask: the pivot column header is a user dimension
                       value. No title attribute: replay masking covers text
                       nodes, not attributes. */
                    <th key={i} data-ph-mask="" className={cn(VTH_CLASS, 'text-right w-32 tabular-nums')}>
                      {columnLabel(c)}
                    </th>
                  ))}
                  <th className={cn(VTH_CLASS, 'pr-0 text-right w-32 tabular-nums')}>{t('table_total')}</th>
                </tr>
              </thead>
              <tbody>
                {data.groups.map((group) => (
                  <React.Fragment key={group.class}>
                    <tr>
                      <td colSpan={colCount} className="border-b-hairline pb-1 pt-4 text-xs font-medium text-muted-foreground">
                        {group.class_label}
                      </td>
                    </tr>
                    {group.rows.map((row) => (
                      <tr key={row.account_number}>
                        <td className={VTD_CLASS}>
                          <AccountNumber number={row.account_number} name={row.account_name} />
                        </td>
                        <td className={VTD_CLASS}>{row.account_name}</td>
                        {row.values.map((v, i) => (
                          <td key={i} className={cn(VTD_CLASS, 'text-right tabular-nums')}>
                            {Math.abs(v) >= 0.005 ? formatAmount(v) : ''}
                          </td>
                        ))}
                        <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums font-medium')}>{formatAmount(row.total)}</td>
                      </tr>
                    ))}
                    <tr>
                      <td colSpan={2} className={cn(TOTAL_TD_CLASS, 'text-right')}>
                        {t('table_sum')}
                      </td>
                      {group.subtotals.map((v, i) => (
                        <td key={i} className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(v)}</td>
                      ))}
                      <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right')}>{formatAmount(group.subtotal_total)}</td>
                    </tr>
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <tbody>
                <tr>
                  <td className="pr-4 text-sm font-medium">{t('months_net_result')}</td>
                  <td className="pr-4" />
                  {data.net_per_column.map((v, i) => (
                    <td key={i} className={cn('pr-4 text-right tabular-nums font-medium w-32', v >= 0 ? 'text-success' : 'text-destructive')}>
                      {formatAmount(v)}
                    </td>
                  ))}
                  <td className={cn('text-right font-display text-xl tabular-nums w-32', data.net_total >= 0 ? 'text-success' : 'text-destructive')}>
                    {formatCurrency(data.net_total)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
