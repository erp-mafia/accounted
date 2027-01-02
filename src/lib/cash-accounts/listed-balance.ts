/** One account's entry in Konton's balance list: the bank's figure and the books' figure, read together. */
export interface ListedBalance {
  balance: number | null
  balanceAt?: string | null
  booked: number | null
}

/**
 * The balance to show for an account and to compare with its booked balance. Once Konton's entry
 * is loaded its balance wins, even when it is null: it was read together with the booked balance,
 * while the cash-account cache can lag behind a sync made in another tab. The cached balance only
 * stands in until that entry arrives.
 */
export function listedOrCachedBalance(listed: ListedBalance | undefined, cached: number | null | undefined): number | null {
  return listed ? listed.balance : cached ?? null
}

/** Select the amount and its read time from the same refresh, including the cached fallback. */
export function listedOrCachedSnapshot(listed: ListedBalance | undefined, cached: { balance?: number | null; balance_updated_at?: string | null }): { balance: number | null; balanceAt: string | null } {
  return listed
    ? { balance: listed.balance, balanceAt: listed.balanceAt ?? null }
    : { balance: cached.balance ?? null, balanceAt: cached.balance_updated_at ?? null }
}
