/** Keep cached rows from a previous company out of the active source picker. */
export function cashAccountsForPicker<T extends { id: string; company_id: string; enabled: boolean }>(accounts: readonly T[], companyId: string | null, selectedSource: string): T[] {
  return accounts.filter(account => account.company_id === companyId && (account.enabled || `acct:${account.id}` === selectedSource))
}
