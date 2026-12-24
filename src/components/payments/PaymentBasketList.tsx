'use client'

import { useTranslations } from 'next-intl'
import { executionDateFor } from '@/lib/payments/bank-days'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { payeeLabel, paymentReferenceLabel, type PaymentOrder } from './payments-client'

/** One payment as the person about to sign it reads it: what the bank is asked to pay. */
export interface BasketPayment {
  id: string
  payee_name: string
  /** The account paid, as a label ("BG 5050-1055"). */
  payee_label: string
  /** The day the bank is asked to pay on. */
  execution_date: string
  /** The day the payment was made for, when signing moves it to the next one the bank takes. */
  moved_from?: string | null
  reference_type: 'ocr' | 'message'
  reference: string
  amount: number
  currency: string
}

/**
 * An order as the sign dialog lists it. An approved order whose day has passed
 * is moved to the next banking day when it is signed (reattestWithBankDay,
 * lib/payments/orders/signing.ts), so that day is shown and not the old one.
 * An order already at the bank keeps the day the bank has.
 */
export function basketPaymentFromOrder(order: PaymentOrder, today: string): BasketPayment {
  const asked = order.requested_execution_date
  const day = order.status === 'approved' ? executionDateFor(asked, today) : asked
  return {
    id: order.id,
    payee_name: order.payee_name,
    payee_label: payeeLabel(order),
    execution_date: day,
    moved_from: day === asked ? null : asked,
    reference_type: order.reference_type,
    reference: order.reference,
    amount: Number(order.amount),
    currency: order.currency,
  }
}

/**
 * The payments one BankID signs, a row each: payee and amount, the account
 * and day, then the reference. Shown before the signing starts, in the sign
 * dialog and on the page a signing link opens. The reference has its own line
 * and is never cut: a long OCR number is read in full here, not first in the
 * BankID app.
 */
export function PaymentBasketList({ payments, className }: { payments: readonly BasketPayment[]; className?: string }) {
  const t = useTranslations('bank_payments')
  return (
    <ul className={cn('border-t-hairline', className)} data-ph-mask="">
      {payments.map((p) => (
        <li key={p.id} className="flex items-start justify-between gap-4 border-b-hairline py-2">
          <span className="min-w-0">
            <span className="block break-words">{p.payee_name}</span>
            <span className="block break-words text-xs tabular-nums text-muted-foreground">
              {[p.payee_label, formatDate(p.execution_date)].filter(Boolean).join(' · ')}
            </span>
            {p.moved_from && <span className="block text-xs text-muted-foreground">{t('date_moved', { from: formatDate(p.moved_from) })}</span>}
            <span className="block break-words text-xs tabular-nums text-muted-foreground">{paymentReferenceLabel(p.reference_type, p.reference)}</span>
          </span>
          <span className="shrink-0 tabular-nums">{formatCurrency(p.amount, p.currency)}</span>
        </li>
      ))}
    </ul>
  )
}
