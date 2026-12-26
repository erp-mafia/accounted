'use client'

import React from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Card, CardContent } from '@/components/ui/card'
import { AttnLine } from '@/components/ui/attn-line'
import { AccountNumber } from '@/components/ui/account-number'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { accountDrilldownClick, type AccountDrilldown } from '@/components/reports/drilldown-click'
import {
  ReportEmptyState,
  ReportErrorCard,
  ReportFactAndExport,
  ReportLoadingCard,
  reportQuery,
  useReportFilterSlot,
} from '@/components/reports/report-view-shared'
import { useReportData } from '@/lib/hooks/use-report-data'
import { cn, formatAmount, formatCurrency } from '@/lib/utils'
import { formatLatestVouchers } from '@/lib/reports/latest-vouchers-format'
import type { DateRangeValue } from '@/components/common/ReportDateRange'
import type { DimensionFilterValue } from '@/components/reports/DimensionFilter'
import type { BudgetComparison, ResultatrapportReport, ResultatrapportRow, ResultatrapportSubgroup } from '@/types'

/** A deviation's percent, one decimal ("12,5 %"); blank without a budget. */
function formatPercent(percent: number | null): string {
  if (percent === null) return ''
  return `${new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(percent)} %`
}

/** Budget, Avvikelse (kr) and Avvikelse (%): a positive deviation is a better result. */
function BudgetCells({ figures, total = false }: { figures: BudgetComparison | undefined; total?: boolean }) {
  const tone = !figures || figures.deviation === 0 ? '' : figures.deviation > 0 ? 'text-success' : 'text-destructive'
  const cell = total ? TOTAL_TD_CLASS : VTD_CLASS
  return (
    <>
      <td className={cn(cell, 'text-right tabular-nums')}>{figures ? formatAmount(figures.budget) : ''}</td>
      <td className={cn(cell, 'text-right tabular-nums', tone)}>{figures ? formatAmount(figures.deviation) : ''}</td>
      <td className={cn(cell, 'text-right tabular-nums', tone)}>{figures ? formatPercent(figures.deviation_percent) : ''}</td>
    </>
  )
}

/** A sum line: a class's Summa, or one class-8 block's. */
function SumRow({ label, current, prior, budget, hasBudget, hasPrior }: {
  label: string
  current: number
  prior: number
  budget: BudgetComparison | undefined
  hasBudget: boolean
  hasPrior: boolean
}) {
  return (
    <tr>
      <td colSpan={2} className={cn(TOTAL_TD_CLASS, 'text-right')}>
        {label}
      </td>
      <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(current)}</td>
      {hasBudget && <BudgetCells figures={budget} total />}
      <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right text-muted-foreground')}>
        {hasPrior ? formatAmount(prior) : '-'}
      </td>
    </tr>
  )
}

export default function ResultatrapportView({ periodId, dateRange, dimensionFilter = null, budgetId = null, drilldown }: { periodId: string; dateRange: DateRangeValue; dimensionFilter?: DimensionFilterValue | null; budgetId?: string | null; drilldown?: AccountDrilldown }) {
  const t = useTranslations('reports')
  // The budget rides in the same query, so the PDF and xlsx carry it too.
  const reportQs = `${reportQuery(periodId, dateRange, dimensionFilter)}${budgetId ? `&budget_id=${budgetId}` : ''}`
  const { data, loading, error, refetch } = useReportData<ResultatrapportReport>(
    `/api/reports/resultatrapport?${reportQs}`,
    t('view_result_report_load_failed'),
  )
  const latestVouchers = formatLatestVouchers(data?.latest_vouchers)
  const filterSlot = useReportFilterSlot()

  if (loading) {
    return <ReportLoadingCard />
  }

  if (error) {
    return <ReportErrorCard message={error} onRetry={refetch} />
  }

  if (!data || (data.groups.length === 0 && !data.internal_accounting)) {
    return (
      <ReportEmptyState
        title={t('view_no_income_or_expenses')}
        description={t('view_choose_other_period')}
      />
    )
  }

  const hasPrior = data.prior_period !== null
  const hasBudget = data.budget?.applied === true
  const colCount = hasBudget ? 7 : 4

  const renderRow = (row: ResultatrapportRow) => (
    <tr
      key={row.account_number}
      // No drill-down on a report over several dimension values (FocusedReport).
      className={cn(drilldown && 'cursor-pointer hover:bg-secondary/35 transition-colors')}
      onClick={drilldown ? accountDrilldownClick(drilldown, row.account_number) : undefined}
    >
      <td className={VTD_CLASS}>
        <AccountNumber number={row.account_number} name={row.account_name} />
      </td>
      <td className={VTD_CLASS}>
        {drilldown ? <Link href={drilldown.href(row.account_number)} className="block">{row.account_name}</Link> : row.account_name}
      </td>
      <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{formatAmount(row.current_period)}</td>
      {hasBudget && <BudgetCells figures={row.budget} />}
      <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums text-muted-foreground')}>
        {hasPrior ? formatAmount(row.prior_period) : '-'}
      </td>
    </tr>
  )

  const renderSubgroup = (sub: ResultatrapportSubgroup) => (
    <React.Fragment key={sub.key}>
      <tr>
        <td colSpan={colCount} className="border-b-hairline pb-1 pt-4 text-xs font-medium text-muted-foreground">
          {sub.label}
        </td>
      </tr>
      {sub.rows.map(renderRow)}
      <SumRow
        label={sub.total_label}
        current={sub.subtotal_current}
        prior={sub.subtotal_prior}
        budget={sub.subtotal_budget}
        hasBudget={hasBudget}
        hasPrior={hasPrior}
      />
    </React.Fragment>
  )

  return (
    <div className="space-y-4">
      {data.budget && !hasBudget && <AttnLine>{t('budget_partial_month')}</AttnLine>}
      {/* The latest-voucher line joins the picker row; Exportera sits in the top bar. */}
      <ReportFactAndExport
        filterSlot={filterSlot}
        fact={latestVouchers ? `${t('latest_posted_vouchers')}: ${latestVouchers}` : null}
        exportItems={[
          { format: 'pdf', href: `/api/reports/resultatrapport/pdf?${reportQs}` },
          { format: 'xlsx', href: `/api/reports/resultatrapport/xlsx?${reportQs}` },
        ]}
      />

      <Card>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  <th className={cn(VTH_CLASS, 'w-20')}>{t('months_col_account')}</th>
                  <th className={VTH_CLASS}>{t('table_account_name')}</th>
                  <th
                    className={cn(VTH_CLASS, 'w-32 text-right tabular-nums')}
                    title={t('view_range', { from: data.period.start, to: data.period.end })}
                  >
                    {t('view_current')}
                  </th>
                  {hasBudget && (
                    <>
                      <th
                        className={cn(VTH_CLASS, 'w-32 text-right tabular-nums')}
                        title={`${data.budget!.name}: ${data.budget!.from_month} - ${data.budget!.to_month}`}
                      >
                        {t('budget_column')}
                      </th>
                      <th className={cn(VTH_CLASS, 'w-32 text-right tabular-nums')}>{t('deviation_column')}</th>
                      <th className={cn(VTH_CLASS, 'w-24 text-right tabular-nums')}>{t('deviation_percent_column')}</th>
                    </>
                  )}
                  <th
                    className={cn(VTH_CLASS, 'w-32 pr-0 text-right tabular-nums')}
                    title={hasPrior ? t('view_range', { from: data.prior_period!.start, to: data.prior_period!.end }) : undefined}
                  >
                    {t('view_previous')}
                  </th>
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
                    {group.subgroups ? (
                      // Class 8 in the resultaträkning's blocks: Resultat efter
                      // finansiella poster after the blocks above that line.
                      <>
                        {group.subgroups.filter((sub) => sub.above_result_after_financial).map(renderSubgroup)}
                        {data.result_after_financial && (
                          <tr>
                            <td colSpan={2} className={TOTAL_TD_CLASS}>{data.result_after_financial.label}</td>
                            <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(data.result_after_financial.current)}</td>
                            {hasBudget && <BudgetCells figures={data.result_after_financial.budget} total />}
                            <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right text-muted-foreground')}>
                              {hasPrior ? formatAmount(data.result_after_financial.prior) : '-'}
                            </td>
                          </tr>
                        )}
                        {group.subgroups.filter((sub) => !sub.above_result_after_financial).map(renderSubgroup)}
                      </>
                    ) : (
                      <>
                        {group.rows.map(renderRow)}
                        <SumRow
                          label={t('table_sum')}
                          current={group.subtotal_current}
                          prior={group.subtotal_prior}
                          budget={group.subtotal_budget}
                          hasBudget={hasBudget}
                          hasPrior={hasPrior}
                        />
                      </>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <div className={`grid gap-x-3 sm:gap-x-6 items-baseline ${hasBudget ? 'grid-cols-[1fr_auto_auto_auto]' : 'grid-cols-[1fr_auto_auto]'}`}>
            <span className="text-sm font-medium">{t('months_net_result')}</span>
            <span className={`font-display text-xl tabular-nums sm:w-32 text-right ${data.net_result_current >= 0 ? 'text-success' : 'text-destructive'}`}>
              {formatCurrency(data.net_result_current)}
            </span>
            {hasBudget && data.net_result_budget && (
              <span className="tabular-nums text-sm text-right" title={t('budget_column')}>
                {t('budget_result_line', {
                  budget: formatAmount(data.net_result_budget.budget),
                  deviation: formatAmount(data.net_result_budget.deviation),
                })}
              </span>
            )}
            <span className="tabular-nums text-sm text-muted-foreground sm:w-32 text-right">
              {hasPrior ? formatCurrency(data.net_result_prior) : '-'}
            </span>
            {data.internal_accounting && [
              { label: t('view_internal_accounting'), current: data.internal_accounting.current, prior: data.internal_accounting.prior },
              { label: t('view_result_with_internal_accounting'), current: data.internal_accounting.result_current, prior: data.internal_accounting.result_prior },
            ].map((line) => (
              <React.Fragment key={line.label}>
                <span className="text-sm">{line.label}</span>
                <span className="tabular-nums text-sm text-right sm:w-32">{formatCurrency(line.current)}</span>
                {hasBudget && <span />}
                <span className="tabular-nums text-sm text-muted-foreground sm:w-32 text-right">
                  {hasPrior ? formatCurrency(line.prior) : '-'}
                </span>
              </React.Fragment>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
