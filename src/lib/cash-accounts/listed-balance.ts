/** One account's entry in Konton's balance list: the bank's figure and the books' figure, read together. */
export interface ListedBalance {
  balance: number | null
  balanceAt?: string | null
  booked: number | null
  /** The booked balance plus what is open on the account (Konton's balance_with_unbooked), when read. */
  withUnbooked?: number | null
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

/**
 * The skattekonto's balance to show where the account is picked. Skatteverket's own balance lags a
 * payment already made from the bank, so the balance including unbooked transactions wins: a paid
 * debt reads as paid. `skatteverket` is Skatteverket's own figure, set only when it differs.
 */
export function skattekontoShownBalance(listed: ListedBalance | undefined): { shown: number | null; skatteverket: number | null } {
  const balance = listed?.balance ?? null
  const shown = listed?.withUnbooked ?? balance
  const differs = balance != null && shown != null && Math.abs(shown - balance) >= 0.005
  return { shown, skatteverket: differs ? balance : null }
}

/** One of an account's balances in the source picker, by what it is. */
export type BalanceLine = { kind: 'booked' | 'own' | 'synced' | 'same'; amount: number }

/**
 * An account's balances for the source picker, one line each: booked, the bank's (or
 * Skatteverket's) own, and synced. Synced is left out when it equals the own balance: nothing is
 * on its way. When all three agree to the öre, one line says the balance once instead.
 */
export function balanceLines(booked: number | null | undefined, own: number | null | undefined, synced: number | null | undefined): BalanceLine[] {
  if (booked != null && own != null && synced != null && Math.abs(booked - own) < 0.005 && Math.abs(booked - synced) < 0.005) {
    return [{ kind: 'same', amount: booked }]
  }
  const lines: BalanceLine[] = []
  if (booked != null) lines.push({ kind: 'booked', amount: booked })
  if (own != null) lines.push({ kind: 'own', amount: own })
  if (synced != null && (own == null || Math.abs(synced - own) >= 0.005)) lines.push({ kind: 'synced', amount: synced })
  return lines
}

/** Select the amount and its read time from the same refresh, including the cached fallback. */
export function listedOrCachedSnapshot(listed: ListedBalance | undefined, cached: { balance?: number | null; balance_updated_at?: string | null }): { balance: number | null; balanceAt: string | null } {
  return listed
    ? { balance: listed.balance, balanceAt: listed.balanceAt ?? null }
    : { balance: cached.balance ?? null, balanceAt: cached.balance_updated_at ?? null }
}
