'use client'

import { useTranslations } from 'next-intl'
import { useInvoiceAccounts } from '@/components/supplier-invoices/use-invoice-accounts'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { VTH_CLASS, VTD_CLASS } from '@/components/ui/dry-table'

/**
 * match_ready_supplier_payments: the bank rows one approval books as the
 * payments of the supplier invoices Accounted proposed for them
 * (gnubok_match_ready_supplier_payments, lib/invoices/
 * ready-supplier-payments.ts). Which row pays which invoice is what the
 * approver consents to, so the card is the list, in booking order, each
 * supplier beside the bank row's own text and each invoice with the account
 * it is booked on; the rows left out are only counted, since nothing happens
 * to them.
 */

interface PaymentRow {
  transaction_id?: string
  date?: string | null
  description?: string | null
  amount?: number | null
  currency?: string | null
  supplier_invoice_id?: string | null
  supplier_name?: string | null
  supplier_invoice_number?: string | null
  outcome?: string
}

function rowsOf(value: unknown): PaymentRow[] {
  return Array.isArray(value) ? value.filter((r): r is PaymentRow => typeof r === 'object' && r !== null) : []
}

export function ReadySupplierPaymentsPreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const all = rowsOf(data.payments)
  const rows = all.filter((row) => row.outcome === 'match')
  const accountOf = useInvoiceAccounts(rows.map((row) => row.supplier_invoice_id))
  // The answer lists at most 100 rows left out and counts them all.
  const skipped = typeof data.skip_count === 'number' ? data.skip_count : all.length - rows.length

  return (
    <div className="space-y-3 text-sm">
      <p>{t('ready_supplier_preview_count', { count: rows.length })}</p>
      {rows.length > 0 && (
        <div className="max-h-80 overflow-y-auto">
          <table className="w-full border-collapse text-xs" aria-label={t('ready_supplier_preview_table_label')}>
            <thead>
              <tr>
                <th className={VTH_CLASS}>{t('ready_supplier_preview_date')}</th>
                <th className={VTH_CLASS}>{t('ready_supplier_preview_supplier')}</th>
                <th className={VTH_CLASS}>{t('ready_supplier_preview_invoice')}</th>
                <th className={cn(VTH_CLASS, 'text-right')}>{t('ready_supplier_preview_amount')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={`${row.transaction_id ?? ''}-${i}`}>
                  <td className={cn(VTD_CLASS, 'whitespace-nowrap date-figures text-muted-foreground')}>
                    {row.date ? formatDate(row.date) : ''}
                  </td>
                  <td className={cn(VTD_CLASS, 'min-w-0 break-words')} data-ph-mask="">
                    <div>{row.supplier_name ?? row.description ?? '-'}</div>
                    {row.supplier_name && row.description && row.description !== row.supplier_name && (
                      <div className="text-muted-foreground">{row.description}</div>
                    )}
                  </td>
                  <td className={cn(VTD_CLASS, 'min-w-0')}>
                    <div className="break-all">{row.supplier_invoice_number ?? '-'}</div>
                    {accountOf(row.supplier_invoice_id) && <div className="text-muted-foreground">{accountOf(row.supplier_invoice_id)}</div>}
                  </td>
                  <td className={cn(VTD_CLASS, 'whitespace-nowrap text-right font-mono tabular-nums')}>
                    {typeof row.amount === 'number' ? formatCurrency(Math.abs(row.amount), row.currency) : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {skipped > 0 && <p className="text-xs text-muted-foreground">{t('ready_supplier_preview_skipped', { count: skipped })}</p>}
    </div>
  )
}
