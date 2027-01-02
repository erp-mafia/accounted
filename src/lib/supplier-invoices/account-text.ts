/**
 * The account an invoice to attest lands on and why, in words: the app's
 * attest views (useTranslations) and the attest mail (createTranslator in
 * Swedish) say it from the same messages, `attest_view`.
 */
import type { AccountReason } from './account-reason'
import type { AttestFactsView } from './decision-facts'
import { formatCurrency } from '@/lib/utils'

/** The `attest_view` messages. */
export type AttestViewTranslator = (key: string, values?: Record<string, string | number>) => string

/** Why the cost lands on its account, in a few words; null when there is nothing to compare with. */
export function accountWhyText(reason: AccountReason | null, t: AttestViewTranslator): string | null {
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

/** Accounts a line names before it counts the rest. */
const ACCOUNTS_NAMED = 3

/**
 * The accounts on one line, the largest first with the why:
 * "4010 Inköp av varor, som de 6 senaste". Split over several, each says how
 * much of the invoice it takes.
 */
export function attestAccountLine(facts: Pick<AttestFactsView, 'accounts' | 'accounts_currency' | 'reason'>, t: AttestViewTranslator): string {
  const { accounts, reason } = facts
  if (accounts.length === 0) return t('account_none')
  const why = accountWhyText(reason, t)
  const named = accounts.slice(0, ACCOUNTS_NAMED).map(({ account, name, amount }, at) => {
    const label = [account, name, accounts.length > 1 ? formatCurrency(amount, facts.accounts_currency) : null].filter(Boolean).join(' ')
    return at === 0 && why ? `${label}, ${why}` : label
  })
  const more = accounts.length - named.length
  return [...named, ...(more > 0 ? [`+${more}`] : [])].join(' · ')
}
