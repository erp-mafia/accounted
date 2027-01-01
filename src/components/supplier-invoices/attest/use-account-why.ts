'use client'

import { useTranslations } from 'next-intl'
import type { AccountReason } from '@/lib/supplier-invoices/account-reason'

/** Why an invoice's cost lands on its account, in a few words; null when there is nothing to compare with. */
export function useAccountWhy(): (reason: AccountReason | null) => string | null {
  const t = useTranslations('attest_view')
  return (reason) => {
    switch (reason?.kind) {
      case 'same':
        return t('why_same', { count: reason.count })
      case 'differs':
        return t('why_differs', { account: reason.usual })
      case 'first':
        return t('why_first')
      default:
        return null
    }
  }
}
