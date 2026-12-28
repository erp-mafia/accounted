'use client'

import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { shownStatus } from './payment-order-status'
import type { PaymentOrder } from './payments-client'

/** A payment's status on a row, as Betalningar and the salary run show it: a chip when it deviates, else muted text. */
export function PaymentOrderStatusMark({ order }: { order: PaymentOrder }) {
  const t = useTranslations('bank_payments')
  const { labelKey, badge } = shownStatus(order)
  const label = t.has(labelKey) ? t(labelKey) : order.status
  if (!badge) return <span className="text-muted-foreground">{label}</span>
  return (
    <Badge variant={badge} className="font-normal">
      {label}
    </Badge>
  )
}
