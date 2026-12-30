'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { proposalReviewHref } from '@/lib/worklist/decision-inbox-address'

/**
 * Why an approval in the assistant's card was refused. A question the card
 * has no answer to (the invoice was booked from another copy meanwhile) leads
 * to the proposal in Att godkänna, which has "Bokför ändå".
 */
export function RefusedInChat({ message, code, operationId }: { message: string; code: string | null; operationId: string }) {
  const t = useTranslations('decision_inbox')
  return (
    <p className="text-xs text-destructive">
      {message}
      {code === 'VOUCHER_NEEDS_CONFIRMATION' && (
        <>
          {' '}
          <Link href={proposalReviewHref(operationId)} className="font-medium text-foreground hover:underline">
            {t('open_in_review')}
          </Link>
        </>
      )}
    </p>
  )
}
