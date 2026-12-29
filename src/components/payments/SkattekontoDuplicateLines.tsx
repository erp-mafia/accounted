'use client'

import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { PAYMENTS_PAGE_PATH } from '@/lib/payments/orders/page-path'
import { skattekontoDuplicateRank } from '@/lib/payments/orders/skattekonto-underway'
import { formatDate } from '@/lib/utils'
import type { SkattekontoPaymentWarning } from './payments-client'

/**
 * The payments to the skattekonto of the same amount that may already pay
 * what a payment pays (possible_duplicate: lib/payments/orders/skattekonto-day.ts),
 * said the same way where a skattekonto payment is made (the payment dialog)
 * and where one is signed (Betalningar, a signing link). The first is the
 * attention line, leading to Betalningar when one of them has not gone out
 * yet (`paymentsLink`: not on a signing link, whose signer has no login); the
 * others follow as quiet lines, those the bank pays first
 * (skattekontoDuplicateRank). Renders nothing without one.
 */
export function SkattekontoDuplicateLines({
  warnings,
  paymentsLink = true,
}: {
  warnings: readonly SkattekontoPaymentWarning[]
  paymentsLink?: boolean
}) {
  const t = useTranslations('skattekonto_bank_payment')
  const tb = useTranslations('bank_payments')
  // Several payments' lines in one place (signed together) keep the server's order across them.
  const rank = (w: SkattekontoPaymentWarning) => skattekontoDuplicateRank({ pays: w.pays_declaration === true || !w.status, status: w.status ?? 'executed' })
  const [first, ...rest] = [...warnings].sort((a, b) => rank(a) - rank(b))
  if (!first) return null

  const partName = (w: SkattekontoPaymentWarning) => t(w.source === 'agi' ? 'part_agi' : 'part_vat', { period: w.period ?? '' })
  // Executed: the day the bank paid it. Not gone out yet: the day it goes
  // out, and whether it is signed (the bank pays it), may be signed, waits
  // for a person, or is one the bank does not find (it has probably left).
  const text = (w: SkattekontoPaymentWarning): string => {
    if (!w.status || w.status === 'executed') {
      const date = w.executed_at ? formatDate(w.executed_at) : ''
      return w.period ? t('possible_duplicate_part', { name: partName(w), date }) : t('possible_duplicate', { date })
    }
    const values = {
      date: w.requested_execution_date ? formatDate(w.requested_execution_date) : '',
      state: w.not_found_at_bank ? 'not_found' : w.maybe_signed ? 'maybe_signed' : w.pays_declaration ? 'signed' : 'prepared',
    }
    return w.period ? t('possible_duplicate_open_part', { ...values, name: partName(w) }) : t('possible_duplicate_open', values)
  }
  const notOut = warnings.some((w) => w.status !== undefined && w.status !== 'executed')

  return (
    <>
      <AttnLine action={paymentsLink && notOut ? { label: tb('open_payments_page'), href: PAYMENTS_PAGE_PATH } : undefined}>
        {text(first)}
      </AttnLine>
      {rest.map((w) => (
        <p key={w.payment_order_id} className="text-xs text-muted-foreground">
          {text(w)}
        </p>
      ))}
    </>
  )
}
