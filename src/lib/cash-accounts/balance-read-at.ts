/**
 * When a sum of account balances was read from the bank: as old as its
 * oldest part. Null when there is nothing to sum, or when one part has no
 * known time: a sum of unknown age is never given one.
 */
export function oldestBalanceRead(accounts: ReadonlyArray<{ balance_updated_at: string | null }>): string | null {
  let oldest: string | null = null
  for (const { balance_updated_at: at } of accounts) {
    if (at === null || Number.isNaN(Date.parse(at))) return null
    if (oldest === null || Date.parse(at) < Date.parse(oldest)) oldest = at
  }
  return oldest
}
