import { isEntityType, resultClosingAccounts, type ResultClosingAccounts } from '@/lib/company/entity-type'

/**
 * The account an opening balance that does not add up is evened out on: the
 * one the company's legal form closes its year to, where the SIE import books
 * the difference (differenceAccount in lib/import/sie-job-preparation.ts).
 * Null without a company of a known form: no account is named or used then.
 */
export function openingDifferenceAccount(entityType: unknown): ResultClosingAccounts | null {
  return isEntityType(entityType) ? resultClosingAccounts(entityType) : null
}

/** The values of `import.ob_difference_account`, which puts that account in a sentence. */
export function openingDifferenceAccountText(entityType: unknown): { account: string; name: string } {
  const account = openingDifferenceAccount(entityType)
  return { account: account?.closing ?? 'unknown', name: account?.closingName ?? '' }
}
