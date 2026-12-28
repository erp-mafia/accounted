'use client'

import React from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { StatusGlyph } from '@/components/ui/status-glyph'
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
import type { ComputedResultCheck } from '@/lib/reports/computed-result-check'
import type { BalansrapportReport, BalansrapportSection } from '@/types'

/** Konto, Kontonamn, Ingående balans, Ingående saldo, Förändring, Utgående balans. */
const COLUMNS = 6

export default function BalansrapportView({ periodId, dateRange, drilldown }: { periodId: string; dateRange: DateRangeValue; drilldown: AccountDrilldown }) {
  const t = useTranslations('reports')
  const reportQs = reportQuery(periodId, dateRange)
  // The JSON door adds the check of Beräknat resultat against the resultatrapport.
  const { data, loading, error, refetch } = useReportData<BalansrapportReport & { result_check?: ComputedResultCheck | null }>(
    `/api/reports/balansrapport?${reportQs}`,
    t('view_balance_report_load_failed'),
  )
  const latestVouchers = formatLatestVouchers(data?.latest_vouchers)
  const filterSlot = useReportFilterSlot()

  if (loading) {
    return <ReportLoadingCard />
  }

  if (error) {
    return <ReportErrorCard message={error} onRetry={refetch} />
  }

  if (!data || data.groups.length === 0) {
    return (
      <ReportEmptyState
        title={t('view_no_balance_items')}
        description={t('view_choose_other_period')}
      />
    )
  }

  return (
    <div className="space-y-4">
      {/* The latest-voucher line joins the picker row; Exportera sits in the top bar. */}
      <ReportFactAndExport
        filterSlot={filterSlot}
        fact={latestVouchers ? `${t('latest_posted_vouchers')}: ${latestVouchers}` : null}
        exportItems={[
          { format: 'pdf', href: `/api/reports/balansrapport/pdf?${reportQs}` },
          { format: 'xlsx', href: `/api/reports/balansrapport/xlsx?${reportQs}` },
        ]}
      />

      <Card>
        <CardContent>
          <div className="overflow-x-auto print:overflow-visible">
            <table className="w-full border-collapse text-sm print:text-[11px] print:[&_td]:px-1.5 print:[&_th]:px-1.5">
              <thead>
                <tr>
                  <th className={cn(VTH_CLASS, 'w-20')}>{t('months_col_account')}</th>
                  <th className={VTH_CLASS}>{t('table_account_name')}</th>
                  <th className={cn(VTH_CLASS, 'w-32 text-right tabular-nums')} title={t('balansrapport_col_year_ib_hint')}>
                    {t('balansrapport_col_year_ib')}
                  </th>
                  <th className={cn(VTH_CLASS, 'w-32 text-right tabular-nums')} title={t('balansrapport_col_ib_hint')}>
                    {t('balansrapport_col_ib')}
                  </th>
                  <th className={cn(VTH_CLASS, 'w-32 text-right tabular-nums')}>{t('balansrapport_col_change')}</th>
                  <th className={cn(VTH_CLASS, 'w-32 pr-0 text-right tabular-nums')}>{t('balansrapport_col_ub')}</th>
                </tr>
              </thead>
              <tbody>
                {data.groups.map((group) => (
                  <React.Fragment key={group.class}>
                    <tr>
                      <td colSpan={COLUMNS} className="border-b-hairline pb-1 pt-4 text-xs font-medium text-muted-foreground">
                        {group.class_label}
                      </td>
                    </tr>
                    {group.sections.map((section) => (
                      <BalansrapportSectionRows
                        key={section.key}
                        section={section}
                        depth={0}
                        drilldown={drilldown}
                      />
                    ))}
                    <BalansrapportTotalRow
                      label={t('table_sum_of', { label: group.class_label })}
                      yearIb={group.subtotal_year_ib}
                      ib={group.subtotal_ib}
                      change={group.subtotal_change}
                      ub={group.subtotal_ub}
                    />
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">{t('view_assets_total')}</span>
            <span className="tabular-nums">{formatCurrency(data.total_assets_ub)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">{t('view_equity_reserves_liabilities_total')}</span>
            <span className="tabular-nums">{formatCurrency(data.total_equity_liabilities_ub)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">{t('view_calculated_result_unadjusted')}</span>
            <span className="tabular-nums">{formatCurrency(data.beraknat_resultat)}</span>
          </div>
          {data.result_check && (
            <div className="flex items-center justify-end gap-1.5 text-xs text-muted-foreground tabular-nums">
              <StatusGlyph tone={data.result_check.agrees ? 'ok' : 'warning'} />
              {data.result_check.agrees
                ? t('balansrapport_result_agrees')
                : t('balansrapport_result_differs', { amount: formatAmount(Math.abs(data.result_check.difference)) })}
            </div>
          )}
          <div className="flex justify-between items-center pt-2 border-t-hairline">
            <span className="text-sm font-medium">{t('view_balance_check')}</span>
            {data.is_balanced ? (
              <span className="text-sm text-muted-foreground">{t('view_balances')}</span>
            ) : (
              <div className="text-right">
                <Badge variant="destructive">{t('view_does_not_balance')}</Badge>
                {data.imbalance_diagnosis && (
                  <p className="text-sm text-destructive mt-1 tabular-nums">
                    Differens: {formatCurrency(Math.abs(data.imbalance_diagnosis.differens))}
                  </p>
                )}
              </div>
            )}
          </div>
          {!data.is_balanced && data.imbalance_diagnosis && (
            <p className="text-sm text-muted-foreground pt-2 border-t-hairline">
              {data.imbalance_diagnosis.message}
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

/**
 * One ÅRL heading of the Balansrapport: its label, then either its account
 * rows or its subsections (one level, e.g. Anläggningstillgångar), then its
 * "Summa" line.
 */
function BalansrapportSectionRows({
  section,
  depth,
  drilldown,
}: {
  section: BalansrapportSection
  depth: 0 | 1
  drilldown: AccountDrilldown
}) {
  return (
    <>
      <tr>
        <td
          colSpan={COLUMNS}
          className={cn(
            'pt-3 pb-1 text-[13px] font-medium',
            depth === 1 && 'pl-4 text-muted-foreground',
          )}
        >
          {section.label}
        </td>
      </tr>
      {section.note && (
        <tr>
          <td colSpan={COLUMNS} className="pb-1.5 text-xs text-muted-foreground">
            {section.note}
          </td>
        </tr>
      )}
      {section.sections.map((child) => (
        <BalansrapportSectionRows
          key={child.key}
          section={child}
          depth={1}
          drilldown={drilldown}
        />
      ))}
      {section.rows.map((row) => (
        <tr
          key={row.account_number}
          className="cursor-pointer hover:bg-secondary/35 transition-colors"
          onClick={accountDrilldownClick(drilldown, row.account_number)}
        >
          <td className={VTD_CLASS}>
            <AccountNumber number={row.account_number} name={row.account_name} />
          </td>
          <td className={VTD_CLASS}><Link href={drilldown.href(row.account_number)} className="block">{row.account_name}</Link></td>
          <td className={cn(VTD_CLASS, 'text-right tabular-nums text-muted-foreground')}>{formatAmount(row.year_ib)}</td>
          <td className={cn(VTD_CLASS, 'text-right tabular-nums text-muted-foreground')}>{formatAmount(row.ib)}</td>
          <td className={cn(VTD_CLASS, 'text-right tabular-nums text-muted-foreground')}>{formatAmount(row.period_change)}</td>
          <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums')}>{formatAmount(row.ub)}</td>
        </tr>
      ))}
      <BalansrapportTotalRow
        label={section.total_label}
        yearIb={section.subtotal_year_ib}
        ib={section.subtotal_ib}
        change={section.subtotal_change}
        ub={section.subtotal_ub}
      />
    </>
  )
}

function BalansrapportTotalRow({
  label,
  yearIb,
  ib,
  change,
  ub,
}: {
  label: string
  yearIb: number
  ib: number
  change: number
  ub: number
}) {
  return (
    <tr>
      <td colSpan={2} className={cn(TOTAL_TD_CLASS, 'text-right')}>
        {label}
      </td>
      <td className={cn(TOTAL_TD_CLASS, 'text-right text-muted-foreground')}>{formatAmount(yearIb)}</td>
      <td className={cn(TOTAL_TD_CLASS, 'text-right text-muted-foreground')}>{formatAmount(ib)}</td>
      <td className={cn(TOTAL_TD_CLASS, 'text-right text-muted-foreground')}>{formatAmount(change)}</td>
      <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right')}>{formatAmount(ub)}</td>
    </tr>
  )
}
