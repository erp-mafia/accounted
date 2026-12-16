'use client'

import type { ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { CheckIcon } from '@/components/icons'
import { IntentLink } from '@/components/ui/intent-link'
import type { SupplierInvoicePaymentState, SupplierInvoicePaymentTone } from '@/lib/supplier-invoices/payment-state'
import {
  joinStateDetails,
  supplierInvoicePaymentStateText,
  type SupplierInvoicePaymentStateText,
} from '@/lib/supplier-invoices/payment-state-text'
import { cn } from '@/lib/utils'

/** The colour sits in the text, never on the row: ochre waits for a person, red is past due, settled and closed are muted. */
const TONE_CLASS: Record<SupplierInvoicePaymentTone, string> = {
  plain: 'text-foreground',
  waits: 'text-attn',
  overdue: 'text-destructive',
  settled: 'text-muted-foreground',
  closed: 'text-muted-foreground',
}

/** What is known beside the state, as one line; the part that says it is past due is red. */
export function PaymentStateDetails({ details }: { details: SupplierInvoicePaymentStateText['details'] }) {
  return details.map((detail, i) => (
    <span key={detail.text}>
      {i > 0 && ', '}
      <span className={detail.overdue ? 'text-destructive' : undefined}>{detail.text}</span>
    </span>
  ))
}

/**
 * Whether a supplier invoice is paid, as every surface shows it
 * (lib/supplier-invoices/payment-state.ts decides, payment-state-text.ts
 * words it): the headline, and what is known beside it as muted text. A
 * settled one carries a small green check, so paid and unpaid never look
 * alike.
 *
 * `stacked` puts the details on a second line and fits the 44px list row;
 * `wrapped` is the same with room for every word, for a phone; `inline` is
 * one line with a "·". `headline` is the headline alone.
 */
export function PaymentStateLabel({
  state,
  status,
  currency,
  layout = 'inline',
  dueDateShown,
  note,
  noteTitle,
  href,
  hrefTitle,
  className,
}: {
  /** Null for a status this build does not know: the raw value shows. */
  state: SupplierInvoicePaymentState | null
  status: string
  currency?: string | null
  layout?: 'inline' | 'stacked' | 'wrapped' | 'headline'
  /** The due date stands in a column beside the state. */
  dueDateShown?: boolean
  /** What only this surface knows (who the attest waits for), before the details. */
  note?: ReactNode
  noteTitle?: string
  /** Where the headline leads (a payment that waits for its signature: Betalningar). */
  href?: string
  hrefTitle?: string
  className?: string
}) {
  const t = useTranslations('supplier_invoices')
  const locale = useLocale()
  if (!state) return <span className={cn('text-muted-foreground', className)}>{status}</span>

  const { headline, details, tone } = supplierInvoicePaymentStateText(t, state, { locale, currency, dueDateShown })
  const words = (
    <span className={cn(layout !== 'wrapped' && 'whitespace-nowrap', layout === 'stacked' && 'min-w-0 truncate', TONE_CLASS[tone])} title={layout === 'stacked' ? headline : undefined}>
      {tone === 'settled' && <CheckIcon aria-hidden="true" className="-ml-px mr-1 inline-block h-3 w-3 align-[-1px] text-success" />}
      {headline}
    </span>
  )
  const head = href ? (
    <IntentLink href={href} title={hrefTitle} onClick={(e) => e.stopPropagation()} className="hover:underline underline-offset-4">
      {words}
    </IntentLink>
  ) : (
    words
  )
  if (layout === 'headline') return <span className={className}>{head}</span>

  const joined = joinStateDetails(details)
  const hasDetails = joined !== '' || !!note
  const rest = hasDetails && (
    <span
      data-ph-mask=""
      className={cn('min-w-0 text-xs text-muted-foreground', layout === 'stacked' ? 'truncate' : 'text-pretty')}
      title={layout === 'stacked' ? [noteTitle, joined].filter(Boolean).join(', ') || undefined : undefined}
    >
      {note}
      {note && details.length > 0 ? ', ' : null}
      <PaymentStateDetails details={details} />
    </span>
  )
  if (layout === 'stacked' || layout === 'wrapped') {
    return (
      <span className={cn('flex min-w-0 flex-col leading-4', className)}>
        {head}
        {rest}
      </span>
    )
  }
  return (
    <span className={cn('inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5', className)}>
      {head}
      {rest && (
        <>
          <span aria-hidden="true" className="text-xs text-muted-foreground">·</span>
          {rest}
        </>
      )}
    </span>
  )
}
