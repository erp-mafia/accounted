'use client'

import { useTranslations } from 'next-intl'
import type { AccountReason } from '@/lib/supplier-invoices/account-reason'
import { accountWhyText, type AttestViewTranslator } from '@/lib/supplier-invoices/account-text'

/** Why an invoice's cost lands on its account, in a few words; null when there is nothing to compare with. */
export function useAccountWhy(): (reason: AccountReason | null) => string | null {
  const t = useTranslations('attest_view') as unknown as AttestViewTranslator
  return (reason) => accountWhyText(reason, t)
}
