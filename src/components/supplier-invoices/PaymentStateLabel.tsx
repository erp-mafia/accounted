'use client'

import type { ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { IntentLink } from '@/components/ui/intent-link'
import { bankRowMatchHref } from '@/lib/bookkeeping/to-book'
import type { SupplierInvoicePaymentState, SupplierInvoicePaymentStateFacts } from '@/lib/supplier-invoices/payment-state'
import { supplierInvoicePaymentDisplay, type PaymentMarkerKind } from '@/lib/supplier-invoices/payment-state-display'
import { cn } from '@/lib/utils'

/**
 * Whether a supplier invoice is paid, as every surface shows it: one chip, or
 * muted text for the normal path, and a marker chip where it adds a fact
 * (lib/supplier-invoices/payment-state-display.ts decides which). One line.
 * A payment that waits in Betalningar leads there; a bank row that looks like
 * the payment leads to that row's match (bankRowMatchHref), where the pair is
 * confirmed, and a posted verifikat that books it leads to the invoice's link
 * to that verifikat: the one action each state has.
 */
export function PaymentStateChips({
  invoice,
  state,
  attests,
  size = 'xs',
  hideMarkers,
  note,
  className,
}: {
  invoice: SupplierInvoicePaymentStateFacts
  /** payment-state.ts's answer for the invoice; null for a status this build does not know. */
  state: SupplierInvoicePaymentState | null
  /** Whether the company attests supplier invoices (companyAttestsSupplierInvoices). */
  attests?: boolean
  /** The muted text's size: text-xs in lists, text-sm in a record's header. */
  size?: 'xs' | 'sm'
  /** Markers the surface shows another way (the list's "I banken" tick). */
  hideMarkers?: readonly PaymentMarkerKind[]
  /** What only this surface knows (who the attest waits for), after the state. */
  note?: ReactNode
  className?: string
}) {
  const t = useTranslations('supplier_invoices')
  const locale = useLocale()
  const display = supplierInvoicePaymentDisplay(t, invoice, state, { locale, attests })
  const toPayments = (node: ReactNode) => (
    <IntentLink href="/payments" onClick={(e) => e.stopPropagation()} title={t('bank_payment_unsigned_link_title')}>
      {node}
    </IntentLink>
  )
  const toBankRow = (node: ReactNode, transactionId: string) => (
    <IntentLink href={bankRowMatchHref(transactionId)} onClick={(e) => e.stopPropagation()} title={t('looks_paid_link_title')}>
      {node}
    </IntentLink>
  )
  // The link to a posted verifikat is made on the invoice (its "Befintlig
  // verifikation"), opened with that verifikat picked: ?action=link.
  const toVerifikat = (node: ReactNode) => (
    <IntentLink href={`/supplier-invoices/${invoice.id}?action=link`} onClick={(e) => e.stopPropagation()} title={t('looks_booked_link_title')}>
      {node}
    </IntentLink>
  )
  const linked = display.toPayments || display.toBankRow !== null || (display.toVerifikat !== null && !!invoice.id)
  const main = display.chip ? (
    <Badge
      variant={display.chip}
      className={cn('font-normal', display.attn && 'text-attn', linked && 'hover:bg-secondary/60')}
    >
      {display.label}
    </Badge>
  ) : (
    <span className={cn('text-muted-foreground', size === 'sm' ? 'text-sm' : 'text-xs')}>{display.label}</span>
  )
  return (
    <span className={cn('inline-flex items-center gap-1 whitespace-nowrap', className)}>
      {display.toBankRow !== null
        ? toBankRow(main, display.toBankRow)
        : display.toVerifikat !== null && invoice.id
          ? toVerifikat(main)
          : display.toPayments
            ? toPayments(main)
            : main}
      {note}
      {display.markers
        .filter((marker) => !hideMarkers?.includes(marker.kind))
        .map((marker) => {
          const chip = (
            <Badge key={marker.kind} variant="outline" className={cn('font-normal', marker.toPayments && 'hover:bg-secondary/60')}>
              {marker.label}
            </Badge>
          )
          return marker.toPayments ? <span key={marker.kind}>{toPayments(chip)}</span> : chip
        })}
    </span>
  )
}
