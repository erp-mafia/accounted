'use client'

import { useTranslations } from 'next-intl'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { VTH_CLASS, VTD_CLASS } from '@/components/ui/dry-table'

/**
 * bulk_send_invoices: the drafts one approval emails (gnubok_bulk_send_invoices).
 * Who gets which invoice is what the approver consents to, so the card is
 * the list: customer, address, date and amount per draft, in sending order.
 */

interface BulkSendRow {
  invoice_id?: string
  customer_name?: string
  customer_email?: string
  invoice_date?: string
  total?: number
  currency?: string
}

function rowsOf(value: unknown): BulkSendRow[] {
  return Array.isArray(value) ? value.filter((r): r is BulkSendRow => typeof r === 'object' && r !== null) : []
}

export function BulkSendInvoicesPreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const rows = rowsOf(data.invoices)
  const books = data.will_post_journal_entry === true

  return (
    <div className="space-y-3 text-sm">
      <p>
        {t(books ? 'bulk_send_preview_count_books' : 'bulk_send_preview_count', { count: rows.length })}
      </p>
      {rows.length > 0 && (
        <div className="max-h-80 overflow-y-auto">
          <table className="w-full border-collapse text-xs" aria-label={t('bulk_send_preview_table_label')}>
            <thead>
              <tr>
                <th className={VTH_CLASS}>{t('bulk_send_preview_customer')}</th>
                <th className={VTH_CLASS}>{t('bulk_send_preview_email')}</th>
                <th className={VTH_CLASS}>{t('bulk_send_preview_date')}</th>
                <th className={cn(VTH_CLASS, 'text-right')}>{t('bulk_send_preview_amount')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={`${row.invoice_id ?? ''}-${i}`}>
                  <td className={cn(VTD_CLASS, 'min-w-0 break-words')} data-ph-mask="">
                    {row.customer_name ?? '-'}
                  </td>
                  <td className={cn(VTD_CLASS, 'min-w-0 break-all')} data-ph-mask="">
                    {row.customer_email ?? '-'}
                  </td>
                  <td className={cn(VTD_CLASS, 'whitespace-nowrap date-figures text-muted-foreground')}>
                    {row.invoice_date ? formatDate(row.invoice_date) : ''}
                  </td>
                  <td className={cn(VTD_CLASS, 'whitespace-nowrap text-right font-mono tabular-nums')}>
                    {typeof row.total === 'number' ? formatCurrency(row.total, row.currency) : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
