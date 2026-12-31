'use client'

import { useTranslations } from 'next-intl'
import { useRepaymentPreview } from '@/lib/hooks/use-repayment-preview'

/**
 * In a booking review: a repayment of the owner's debt gets an underlag of its
 * own when booked, and it can be read before that. Renders nothing otherwise.
 */
export function RepaymentUnderlagLink({
  lines,
  date,
  text,
  className,
}: {
  lines: readonly { account: string; side: string; amount: number }[]
  date: string | null
  text: string
  className?: string
}) {
  const t = useTranslations('tx_quick_review')
  const href = useRepaymentPreview(lines, date, text)
  if (!href) return null
  return (
    <p className="text-[13px] text-muted-foreground">
      {t('repayment_underlag')}{' '}
      <a href={href} target="_blank" rel="noopener noreferrer" className={className ?? 'underline underline-offset-[3px] hover:text-foreground'}>
        {t('repayment_underlag_open')}
      </a>
    </p>
  )
}
