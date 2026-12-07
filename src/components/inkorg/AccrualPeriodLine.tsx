'use client'

import { useLocale, useTranslations } from 'next-intl'
import { formatPeriodMonth } from '@/components/bookkeeping/AccrualPeriodControl'
import { formatCurrency } from '@/lib/utils'
import type { OneClickAccrual } from '@/lib/operations/inkorg-one-click'

/**
 * Why one click asks for the supplier invoice editor (reason accrual_period):
 * the months the invoice states, and the kronor each books (the plan's split,
 * lib/bookkeeping/accruals/stated-period.ts).
 */
export function AccrualPeriodLine({ accrual }: { accrual: OneClickAccrual }) {
  const t = useTranslations('stated_period_accrual')
  const locale = useLocale()
  const values = {
    first: formatPeriodMonth(accrual.start, locale),
    last: formatPeriodMonth(accrual.end, locale),
    months: accrual.months,
  }
  const first = accrual.split?.[0]
  return (
    <p className="text-xs text-muted-foreground">
      {first
        ? t('inkorg_reason', { ...values, amount: formatCurrency(first.amount, 'SEK') })
        : t('inkorg_reason_no_amount', values)}
    </p>
  )
}
