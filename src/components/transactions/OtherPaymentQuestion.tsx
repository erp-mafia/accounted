'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { StatusGlyph } from '@/components/ui/status-glyph'
import type { OtherPayment } from './other-payment'

/**
 * The bank names another payment on the row than one of the invoice being
 * matched: the server's sentence, which says which, and the one way past it.
 */
export function OtherPaymentQuestion({
  payment,
  onMatchAnyway,
  disabled,
}: {
  payment: OtherPayment
  onMatchAnyway: () => void
  disabled?: boolean
}) {
  const t = useTranslations('tx_invoice_match')
  return (
    <div className="space-y-2" role="status" aria-live="polite">
      <div className="flex items-start gap-2 text-[13px] leading-5">
        <StatusGlyph tone="warning" size={16} className="mt-0.5" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-medium text-strong">{t('other_payment_title')}</div>
          <div className="text-muted-foreground" data-ph-mask="">
            {payment.message}
          </div>
        </div>
      </div>
      <div className="pl-6">
        <Button type="button" variant="outline" onClick={onMatchAnyway} disabled={disabled}>
          {t('other_payment_match_anyway')}
        </Button>
      </div>
    </div>
  )
}
