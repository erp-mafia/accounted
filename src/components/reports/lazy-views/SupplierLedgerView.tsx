'use client'

import React, { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { AccountNumber } from '@/components/ui/account-number'
import { useReportRowExpansion } from '@/components/reports/ReportRowExpansion'
import {
  ReportEmptyState,
  ReportLoadingCard,
  ReskontraErrorCard,
  ReskontraToolbar,
  agingCell,
} from '@/components/reports/report-view-shared'
import { useReportData } from '@/lib/hooks/use-report-data'
import { cn, formatAmount, formatCurrency, formatDate } from '@/lib/utils'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import type { ReportSourceLine, ReportSourceFetcher } from '@/lib/reports/source-lines'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'

interface SupplierLedgerData {
  ledger: {
    entries: {
      supplier_id: string
      supplier_name: string
      current: number
      days_1_30: number
      days_31_60: number
      days_61_90: number
      days_90_plus: number
      total_outstanding: number
    }[]
    total_outstanding: number
    total_current: number
    total_overdue: number
    unpaid_count: number
    unconverted_fx_count: number
  }
  reconciliation: {
    supplier_ledger_total: number
    as_of_date: string | null
    account_2440_balance: number
    difference: number
    is_reconciled: boolean
    unconverted_fx_count: number
  } | null
}

export default function SupplierLedgerView({ periodId }: { periodId: string }) {
  const t = useTranslations('reskontra')
  const [asOfDate, setAsOfDate] = useState(() => todayIsoStockholm())
  const { data, loading, error, refetch } = useReportData<SupplierLedgerData>(
    periodId ? `/api/reports/supplier-ledger?period_id=${periodId}&as_of_date=${asOfDate}` : null,
    t('ap_load_failed'),
  )

  if (loading) {
    return <ReportLoadingCard />
  }

  if (error) {
    return <ReskontraErrorCard message={error} onRetry={refetch} asOfDate={asOfDate} onAsOfDateChange={setAsOfDate} inputId="supplier-ledger-as-of" exportBase="/api/reports/supplier-ledger" />
  }

  if (!data || !data.ledger) {
    return (
      <ReportEmptyState
        title={t('ap_empty_title')}
        description={t('ap_empty_description')}
      />
    )
  }

  const { ledger, reconciliation } = data

  return (
    <div className="space-y-4">
      <ReskontraToolbar
        asOfDate={asOfDate}
        onAsOfDateChange={setAsOfDate}
        inputId="supplier-ledger-as-of"
        exportBase="/api/reports/supplier-ledger"
      />
      {/* Summary cards */}
      <div className="grid md:grid-cols-3 gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">{t('total_outstanding')}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="font-display text-2xl tabular-nums">{formatCurrency(ledger.total_outstanding)}</p>
            <p className="text-xs text-muted-foreground">{t('invoice_count', { count: ledger.unpaid_count })}</p>
            {ledger.unconverted_fx_count > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('unconverted_fx_total', { count: ledger.unconverted_fx_count })}
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">{t('not_due')}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="font-display text-2xl tabular-nums text-success">{formatCurrency(ledger.total_current)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">{t('overdue')}</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="font-display text-2xl tabular-nums text-destructive">{formatCurrency(ledger.total_overdue)}</p>
          </CardContent>
        </Card>
      </div>

      {/* Aging table */}
      {ledger.entries.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t('ap_aging_title')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto -mx-2 px-2"><table className="w-full text-sm tabular-nums min-w-[500px]">
              <thead>
                <tr>
                  <th className={cn(VTH_CLASS, 'w-8')}></th>
                  <th className={VTH_CLASS}>{t('col_supplier')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('not_due')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('col_1_30')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('col_31_60')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('col_61_90')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('col_90_plus')}</th>
                  <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('col_total')}</th>
                </tr>
              </thead>
              <tbody>
                {ledger.entries.map((entry) => (
                  <SupplierLedgerRow key={entry.supplier_id} entry={entry} />
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td className={TOTAL_TD_CLASS}></td>
                  <td className={TOTAL_TD_CLASS}>{t('sum')}</td>
                  <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(ledger.entries.reduce((s, e) => s + e.current, 0))}</td>
                  <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(ledger.entries.reduce((s, e) => s + e.days_1_30, 0))}</td>
                  <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(ledger.entries.reduce((s, e) => s + e.days_31_60, 0))}</td>
                  <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(ledger.entries.reduce((s, e) => s + e.days_61_90, 0))}</td>
                  <td className={cn(TOTAL_TD_CLASS, 'text-right text-destructive')}>{formatAmount(ledger.entries.reduce((s, e) => s + e.days_90_plus, 0))}</td>
                  <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right')}>{formatAmount(ledger.total_outstanding)}</td>
                </tr>
              </tfoot>
            </table></div>
          </CardContent>
        </Card>
      )}

      {/* Reconciliation */}
      {reconciliation && (
        <Card>
          <CardHeader>
            <CardTitle>{t('reconcile_against')} <AccountNumber number="2440" /></CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span>{t('ap_ledger_sum')}{reconciliation.as_of_date && ` ${formatDate(reconciliation.as_of_date)}`}</span>
                <span className="tabular-nums">{formatCurrency(reconciliation.supplier_ledger_total)}</span>
              </div>
              <div className="flex justify-between">
                <span><AccountNumber number="2440" /> {t('balance_general_ledger')}</span>
                <span className="tabular-nums">{formatCurrency(reconciliation.account_2440_balance)}</span>
              </div>
              <div className="flex justify-between pt-2 border-t-total font-medium text-strong">
                <span>{t('difference')}</span>
                <span className={`tabular-nums ${reconciliation.is_reconciled ? 'text-success' : 'text-destructive'}`}>
                  {formatCurrency(reconciliation.difference)}
                </span>
              </div>
              <div className="pt-2 space-y-2">
                {reconciliation.is_reconciled ? (
                  <span className="text-sm text-muted-foreground">{t('reconciled')}</span>
                ) : (
                  <Badge variant="destructive">{t('not_reconciled')}</Badge>
                )}
                {reconciliation.unconverted_fx_count > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t('ap_unconverted_fx_recon', { count: reconciliation.unconverted_fx_count })}
                  </p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}

function makeSupplierFetcher(supplierId: string, loadFailed: string): ReportSourceFetcher {
  return async () => {
    const res = await fetch(
      `/api/reports/supplier-ledger/supplier/${encodeURIComponent(supplierId)}/invoices`
    )
    const json = await res.json()
    if (!res.ok) throw new Error(getErrorMessage(json, { fallback: loadFailed }))
    const lines: ReportSourceLine[] = json.data?.lines || []
    return { lines, next_cursor: json.data?.next_cursor ?? null }
  }
}

function SupplierLedgerRow({
  entry,
}: {
  entry: {
    supplier_id: string
    supplier_name: string
    current: number
    days_1_30: number
    days_31_60: number
    days_61_90: number
    days_90_plus: number
    total_outstanding: number
  }
}) {
  const t = useTranslations('reskontra')
  const loadFailed = t('ap_invoices_load_failed')
  const fetcher = React.useMemo(
    () => makeSupplierFetcher(entry.supplier_id, loadFailed),
    [entry.supplier_id, loadFailed]
  )
  const { toggle, panel } = useReportRowExpansion(fetcher, `sup-${entry.supplier_id}`)
  return (
    <>
      <tr className="hover:bg-secondary/35 transition-colors">
        <td className={VTD_CLASS}>{toggle}</td>
        <td className={VTD_CLASS}>{entry.supplier_name}</td>
        <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{agingCell(entry.current)}</td>
        <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{agingCell(entry.days_1_30)}</td>
        <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{agingCell(entry.days_31_60)}</td>
        <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{agingCell(entry.days_61_90)}</td>
        <td className={cn(VTD_CLASS, 'text-right tabular-nums text-destructive')}>{agingCell(entry.days_90_plus)}</td>
        <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums font-medium')}>{formatAmount(entry.total_outstanding)}</td>
      </tr>
      {panel(8)}
    </>
  )
}
