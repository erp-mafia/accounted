'use client'

import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { ReportExportMenu } from '@/components/reports/ReportExportMenu'
import { KPIFreshness } from '@/components/kpi/KPIFreshness'
import {
  ReportEmptyState,
  ReportErrorCard,
  ReportLoadingCard,
  ReportSectionTable,
  reportQuery,
} from '@/components/reports/report-view-shared'
import { useReportData } from '@/lib/hooks/use-report-data'
import { formatCurrency } from '@/lib/utils'
import type { DateRangeValue } from '@/components/common/ReportDateRange'
import type { BalanceSheetReport } from '@/types'
import type { AccountDrilldown } from '@/components/reports/drilldown-click'

export default function BalanceSheetView({ periodId, dateRange, drilldown }: { periodId: string; dateRange: DateRangeValue; drilldown: AccountDrilldown }) {
  const t = useTranslations('reports')
  const reportQs = reportQuery(periodId, dateRange)
  const { data, dataStatus, loading, error, refetch } = useReportData<BalanceSheetReport>(
    `/api/reports/balance-sheet?${reportQs}`,
    t('view_balance_sheet_load_failed'),
  )

  if (loading) {
    return <ReportLoadingCard />
  }

  if (error) {
    return <ReportErrorCard message={error} onRetry={refetch} />
  }

  if (!data) {
    return (
      <ReportEmptyState
        title={t('view_no_data_title')}
        description={t('view_nothing_booked')}
      />
    )
  }

  const isBalanced = Math.abs(data.total_assets - data.total_equity_liabilities) < 0.01

  return (
    <div className="space-y-4">
      <ReportExportMenu
        items={[
          { format: 'pdf', href: `/api/reports/balance-sheet/pdf?${reportQs}` },
          { format: 'xlsx', href: `/api/reports/balance-sheet/xlsx?${reportQs}` },
        ]}
      />

      {/* How far these figures can be trusted, as on Nyckeltal. */}
      {dataStatus && <KPIFreshness status={dataStatus} />}

      {/* Assets */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('view_assets')}</CardTitle>
        </CardHeader>
        <CardContent>
          <ReportSectionTable
            sections={data.asset_sections}
            drilldown={drilldown}
            footer={{ label: t('view_assets_total'), amount: data.total_assets, headline: true }}
          />
        </CardContent>
      </Card>

      {/* Equity and liabilities */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('view_equity_liabilities')}</CardTitle>
        </CardHeader>
        <CardContent>
          <ReportSectionTable
            sections={data.equity_liability_sections}
            drilldown={drilldown}
            footer={{ label: t('view_equity_liabilities_total'), amount: data.total_equity_liabilities, headline: true }}
          />
        </CardContent>
      </Card>

      {/* Balance check: one line under the totals (board Rapporter-v3). */}
      <div className="border-t-hairline pt-4">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-medium text-strong">{t('view_balance_check')}</span>
          {isBalanced ? (
            <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
              <StatusGlyph tone="ok" />
              {t('view_balances')}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[13px] text-destructive tabular-nums">
              <StatusGlyph tone="error" />
              {t('view_not_balanced', { difference: formatCurrency(Math.abs(data.total_assets - data.total_equity_liabilities)) })}
            </span>
          )}
        </div>
        {!isBalanced && data.imbalance_diagnosis && (
          <p className="mt-2 text-[13px] text-muted-foreground">{data.imbalance_diagnosis.message}</p>
        )}
      </div>
    </div>
  )
}
