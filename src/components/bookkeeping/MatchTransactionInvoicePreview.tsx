'use client'

import { useTranslations } from 'next-intl'
import { ArrowDownIcon } from '@/components/icons'
import { formatCurrency, formatDate } from '@/lib/utils'

interface MatchTransactionInvoicePreviewProps {
  data: Record<string, unknown>
}

/**
 * Two-card preview for `match_transaction_invoice` operations. Mirrors
 * AttachDocumentPreview's layout so reviewers learn one matching idiom.
 */
export function MatchTransactionInvoicePreview({ data }: MatchTransactionInvoicePreviewProps) {
  const t = useTranslations('transactions')
  const txDescription = (data.transaction_description as string) || '-'
  const txAmount = data.transaction_amount as number | undefined
  const txCurrency = (data.transaction_currency as string) || 'SEK'
  const txDate = data.transaction_date as string | undefined

  const invoiceNumber = (data.invoice_number as string) || '-'
  const invoiceTotal = data.invoice_total as number | undefined
  const invoiceCurrency = (data.invoice_currency as string) || txCurrency
  const invoiceDate = data.invoice_date as string | undefined
  const customerName = data.customer_name as string | undefined
  // The staged compliance_warning (the duplicate check could not run, or
  // force=true books over a voucher that already looks like this payment,
  // issue #2294) is rendered verbatim by OperationPreview above every preview
  // type, so the /pending card and the agent read the same warning.

  // BFL 5 kap 4§ requires bookings to be made "so soon as possible" relative
  // to the affärshändelse, so a transaction and invoice that diverge by more
  // than a calendar month deserve a second look before the reviewer approves
  // the match. The threshold is editorial, not legislated: it just nudges
  // the reviewer; it doesn't block.
  const showDateDriftHint =
    txDate &&
    invoiceDate &&
    Math.abs(new Date(txDate).getTime() - new Date(invoiceDate).getTime()) > 31 * 24 * 60 * 60 * 1000

  return (
    <div className="space-y-3 text-sm">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <PreviewCard label={t('match_preview_transaction')}>
          {txDate && <Row label={t('match_preview_date')} value={formatDate(txDate)} tabular />}
          <Row label={t('match_preview_description')} value={txDescription} />
          <Row
            label={t('match_preview_amount')}
            value={typeof txAmount === 'number' ? formatCurrency(txAmount, txCurrency) : '-'}
            tabular
          />
        </PreviewCard>

        <PreviewCard label={t('match_preview_invoice')}>
          <Row label={t('match_preview_number')} value={invoiceNumber} tabular />
          {invoiceDate && <Row label={t('match_preview_invoice_date')} value={formatDate(invoiceDate)} tabular />}
          {customerName && <Row label={t('match_preview_customer')} value={customerName} />}
          {typeof invoiceTotal === 'number' && (
            <Row label={t('match_preview_total')} value={formatCurrency(invoiceTotal, invoiceCurrency)} tabular />
          )}
        </PreviewCard>
      </div>

      <div className="flex items-center justify-center text-xs text-muted-foreground">
        <ArrowDownIcon className="h-3.5 w-3.5 mr-1" />
        {t('match_preview_matched_to')}
      </div>

      {showDateDriftHint && (
        <p className="text-xs text-muted-foreground">
          {t('match_preview_date_drift')}
        </p>
      )}
    </div>
  )
}

function PreviewCard({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg p-3 space-y-1.5 bg-control shadow-raised">
      <p className="text-xs font-medium text-muted-foreground">
        {label}
      </p>
      {children}
    </div>
  )
}

function Row({ label, value, tabular }: { label: string; value: string; tabular?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-xs text-muted-foreground shrink-0">{label}</span>
      <span className={`text-sm ${tabular ? 'tabular-nums' : ''} text-right truncate`}>{value}</span>
    </div>
  )
}
