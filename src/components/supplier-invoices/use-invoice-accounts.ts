'use client'

import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { attestAccountLine, type AttestViewTranslator } from '@/lib/supplier-invoices/account-text'
import { fetchDecisionFacts } from './attest/attest-doors'

/**
 * The accounts supplier invoices are booked on, by invoice id, for a payment
 * about to be matched to one: its own rows name only the skuld (2440). It adds
 * a line to a choice the person can already make: unread, there is none.
 */
export function useInvoiceAccounts(invoiceIds: ReadonlyArray<string | null | undefined>): (invoiceId: string | null | undefined) => string | null {
  const t = useTranslations('attest_view') as unknown as AttestViewTranslator
  const ids = [...new Set(invoiceIds.filter((id): id is string => Boolean(id)))].sort()
  const { data } = useSWR(ids.length > 0 ? ['invoice-accounts', ids.join(',')] : null, () => fetchDecisionFacts(ids))
  return (invoiceId) => {
    const facts = invoiceId ? data?.get(invoiceId) : undefined
    return facts && facts.accounts.length > 0 ? attestAccountLine({ ...facts, reason: null }, t) : null
  }
}
