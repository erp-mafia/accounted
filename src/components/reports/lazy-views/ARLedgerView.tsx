'use client'

import React, { useMemo, useState } from 'react'
import Link from 'next/link'
import { ChevronDownIcon, ChevronRightIcon } from '@/components/icons'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { AccountNumber } from '@/components/ui/account-number'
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
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { todayIsoStockholm } from '@/lib/dates/iso'

// --- AR Ledger (Kundreskontra) ---

/**
 * The accounts the reconciliation card names, the ones generateARReconciliation
 * sums (1510 and 1513 in the SE pack). PINNED_JURISDICTION: the active company
 * in CompanyContext is loaded without its jurisdiction column.
 */
const RECEIVABLES_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'accounts_receivable')
const ROT_RUT_RECEIVABLE_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'rot_rut_receivable')

interface ARLedgerData {
  ledger: {
    entries: {
      customer_id: string
      customer_name: string
      invoices: {
        invoice_id: string
        invoice_number: string
        invoice_date: string
        due_date: string
        total: number
        paid_amount: number
        outstanding: number
        outstanding_sek: number | null
        days_overdue: number
        currency: string
      }[]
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
    register_coverage?: {
      covers_from: string | null
      has_pre_register_invoices: boolean
    }
  }
  reconciliation: {
    ar_ledger_total: number
    as_of_date: string | null
    account_1510_balance: number
    difference: number
    is_reconciled: boolean
    unconverted_fx_count: number
    pre_register_ar_in_period?: boolean
  } | null
}

// One line of /api/reports/ar-ledger/customer/[id]/invoices.
interface ARCustomerInvoiceLine {
  invoice_id?: string
  journal_entry_id?: string
  voucher_series: string
  voucher_number: number
}

// Inner expansion row component for AR ledger.
// Fetches per-customer invoices (with journal_entry_id) and renders each as a
// link to /bookkeeping/[id] when posted, /invoices/[id] when still draft.
function ARCustomerInvoiceRows({
  customerId,
  invoices,
}: {
  customerId: string
  invoices: {
    invoice_id: string
    invoice_number: string
    invoice_date: string
    due_date: string
    total: number
    paid_amount: number
    outstanding: number
    outstanding_sek: number | null
    days_overdue: number
    currency: string
  }[]
}) {
  // ARCustomerInvoiceRows is mounted lazily: only when a customer is
  // expanded. A failed fetch is silent: the rows still render, without the
  // verifikat link.
  const { data, loading } = useReportData<{ lines?: ARCustomerInvoiceLine[] }>(
    `/api/reports/ar-ledger/customer/${encodeURIComponent(customerId)}/invoices`,
    'Kunde inte hämta verifikat',
  )
  const enriched = useMemo(() => {
    const map: Record<string, { journal_entry_id: string; voucher_series: string; voucher_number: number } | undefined> = {}
    for (const line of data?.lines || []) {
      if (line.invoice_id && line.journal_entry_id) {
        map[line.invoice_id] = {
          journal_entry_id: line.journal_entry_id,
          voucher_series: line.voucher_series,
          voucher_number: line.voucher_number,
        }
      }
    }
    return map
  }, [data])

  return (
    <>
      {invoices.map((inv) => {
        const entry = enriched[inv.invoice_id]
        const targetHref = entry?.journal_entry_id
          ? `/bookkeeping/${entry.journal_entry_id}`
          : `/invoices/${inv.invoice_id}`
        return (
          <tr key={inv.invoice_id} className="bg-muted/30">
            <td className={VTD_CLASS} />
            <td className={cn(VTD_CLASS, 'text-xs date-figures')} colSpan={2}>
              <Link href={targetHref} className="font-mono hover:underline underline-offset-[3px]">
                {inv.invoice_number || '(utkast)'}
              </Link>
              {entry && (
                <span className="ml-2 text-muted-foreground font-mono">
                  {formatVoucher(entry)}
                </span>
              )}
              <span className="text-muted-foreground ml-2 tabular-nums">{formatDate(inv.invoice_date)}</span>
              <span className="text-muted-foreground ml-2 tabular-nums">förfaller {formatDate(inv.due_date)}</span>
            </td>
            <td className={cn(VTD_CLASS, 'text-right text-xs text-muted-foreground')} colSpan={2}>
              {inv.days_overdue > 0 ? `${inv.days_overdue} dagar förfallen` : 'Ej förfallen'}
            </td>
            <td className={cn(VTD_CLASS, 'text-right text-xs text-muted-foreground')}>
              {inv.paid_amount > 0 ? `Betalt: ${formatAmount(inv.paid_amount)} ${inv.currency}` : ''}
            </td>
            <td className={VTD_CLASS} />
            <td className={cn(VTD_CLASS, 'pr-0 text-right text-xs font-medium tabular-nums')}>
              {formatAmount(inv.outstanding)} {inv.currency}
            </td>
          </tr>
        )
      })}
      {loading && (
        <tr className="bg-muted/30">
          <td className={VTD_CLASS} />
          <td colSpan={7} className={cn(VTD_CLASS, 'text-xs text-muted-foreground')}>Letar verifikat…</td>
        </tr>
      )}
    </>
  )
}

export default function ARLedgerView({ periodId }: { periodId: string }) {
  const [expandedCustomers, setExpandedCustomers] = useState<Set<string>>(new Set())
  const [asOfDate, setAsOfDate] = useState(() => todayIsoStockholm())
  const { data, loading, error, refetch } = useReportData<ARLedgerData>(
    periodId ? `/api/reports/ar-ledger?period_id=${periodId}&as_of_date=${asOfDate}` : null,
    'Kunde inte hämta kundreskontra',
  )

  const toggleCustomer = (customerId: string) => {
    setExpandedCustomers((prev) => {
      const next = new Set(prev)
      if (next.has(customerId)) {
        next.delete(customerId)
      } else {
        next.add(customerId)
      }
      return next
    })
  }

  if (loading) {
    return <ReportLoadingCard />
  }

  if (error) {
    return <ReskontraErrorCard message={error} onRetry={refetch} asOfDate={asOfDate} onAsOfDateChange={setAsOfDate} inputId="ar-ledger-as-of" exportBase="/api/reports/ar-ledger" />
  }

  if (!data || !data.ledger) {
    return (
      <ReportEmptyState
        title="Ingen kundreskontra"
        description="Det finns inga kundfakturor att visa för den valda perioden."
      />
    )
  }

  const { ledger, reconciliation } = data

  return (
    <div className="space-y-4">
      <ReskontraToolbar
        asOfDate={asOfDate}
        onAsOfDateChange={setAsOfDate}
        inputId="ar-ledger-as-of"
        exportBase="/api/reports/ar-ledger"
      />
      {/* Summary cards */}
      <div className="grid md:grid-cols-3 gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">Totalt utestående</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="font-display text-2xl tabular-nums">{formatCurrency(ledger.total_outstanding)}</p>
            <p className="text-xs text-muted-foreground">{ledger.unpaid_count} fakturor</p>
            {ledger.unconverted_fx_count > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {ledger.unconverted_fx_count} faktura i utländsk valuta utan växelkurs är inte med i totalen.
              </p>
            )}
            {ledger.register_coverage?.has_pre_register_invoices && ledger.register_coverage.covers_from && (
              <p className="mt-1 text-xs text-muted-foreground">
                Fakturor före {formatDate(ledger.register_coverage.covers_from)} kan ligga som bokförda verifikat och ingår inte i reskontran.
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">Ej förfallet</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="font-display text-2xl tabular-nums text-success">{formatCurrency(ledger.total_current)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">Förfallet</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="font-display text-2xl tabular-nums text-destructive">{formatCurrency(ledger.total_overdue)}</p>
          </CardContent>
        </Card>
      </div>

      {/* Aging table with expandable invoice details */}
      {ledger.entries.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Ålderfördelning per kund</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto -mx-2 px-2"><table className="w-full text-sm tabular-nums min-w-[500px]">
              <thead>
                <tr>
                  <th className={cn(VTH_CLASS, 'w-8')}></th>
                  <th className={VTH_CLASS}>Kund</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>Ej förfallet</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>1-30 dagar</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>31-60 dagar</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>61-90 dagar</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>90+ dagar</th>
                  <th className={cn(VTH_CLASS, 'pr-0 text-right')}>Totalt</th>
                </tr>
              </thead>
              <tbody>
                {ledger.entries.map((entry) => {
                  const isExpanded = expandedCustomers.has(entry.customer_id)
                  return (
                    <React.Fragment key={entry.customer_id}>
                      <tr
                        className="cursor-pointer hover:bg-secondary/35"
                        onClick={() => toggleCustomer(entry.customer_id)}
                      >
                        <td className={VTD_CLASS}>
                          {isExpanded ? (
                            <ChevronDownIcon className="h-4 w-4" />
                          ) : (
                            <ChevronRightIcon className="h-4 w-4" />
                          )}
                        </td>
                        <td className={VTD_CLASS}>{entry.customer_name}</td>
                        <td className={cn(VTD_CLASS, 'text-right')}>{agingCell(entry.current)}</td>
                        <td className={cn(VTD_CLASS, 'text-right')}>{agingCell(entry.days_1_30)}</td>
                        <td className={cn(VTD_CLASS, 'text-right')}>{agingCell(entry.days_31_60)}</td>
                        <td className={cn(VTD_CLASS, 'text-right')}>{agingCell(entry.days_61_90)}</td>
                        <td className={cn(VTD_CLASS, 'text-right text-destructive')}>{agingCell(entry.days_90_plus)}</td>
                        <td className={cn(VTD_CLASS, 'pr-0 text-right font-medium')}>{formatAmount(entry.total_outstanding)}</td>
                      </tr>
                      {isExpanded && (
                        <ARCustomerInvoiceRows
                          customerId={entry.customer_id}
                          invoices={entry.invoices}
                        />
                      )}
                    </React.Fragment>
                  )
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td className={TOTAL_TD_CLASS}></td>
                  <td className={TOTAL_TD_CLASS}>Summa</td>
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
            <CardTitle>Avstämning mot <AccountNumber number={RECEIVABLES_ACCOUNT} /></CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span>Kundreskontra (summa utestående){reconciliation.as_of_date && ` ${formatDate(reconciliation.as_of_date)}`}</span>
                <span className="tabular-nums">{formatCurrency(reconciliation.ar_ledger_total)}</span>
              </div>
              <div className="flex justify-between">
                <span>Kundfordringar (<AccountNumber number={RECEIVABLES_ACCOUNT} /> + <AccountNumber number={ROT_RUT_RECEIVABLE_ACCOUNT} />) saldo</span>
                <span className="tabular-nums">{formatCurrency(reconciliation.account_1510_balance)}</span>
              </div>
              <div className="flex justify-between pt-2 border-t-total font-medium text-strong">
                <span>Differens</span>
                <span className={`tabular-nums ${reconciliation.is_reconciled ? 'text-success' : 'text-destructive'}`}>
                  {formatCurrency(reconciliation.difference)}
                </span>
              </div>
              <div className="pt-2 space-y-2">
                {reconciliation.is_reconciled ? (
                  <span className="text-sm text-muted-foreground">Avstämd</span>
                ) : (
                  <Badge variant="destructive">Ej avstämd - kontrollera bokföring</Badge>
                )}
                {reconciliation.unconverted_fx_count > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {reconciliation.unconverted_fx_count} kundfaktura i utländsk valuta saknar växelkurs: differensen kan bero på saknade kursuppgifter snarare än felbokning.
                  </p>
                )}
                {/* Only when pre-register AR debits exist IN the reconciled
                    period: prior-period migration history contributes nothing
                    to this period's balance, and offering it as an explanation
                    there would cushion a genuine felbokning. */}
                {!reconciliation.is_reconciled &&
                  reconciliation.pre_register_ar_in_period &&
                  ledger.register_coverage?.covers_from && (
                    <p className="text-xs text-muted-foreground">
                      Perioden innehåller verifikat med kundfordringar före {formatDate(ledger.register_coverage.covers_from)} som inte ligger i fakturaregistret (t.ex. efter en migrering): differensen kan bero på det. Kontrollera huvudboken på <AccountNumber number={RECEIVABLES_ACCOUNT} /> och <AccountNumber number={ROT_RUT_RECEIVABLE_ACCOUNT} /> innan du letar felbokning.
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
