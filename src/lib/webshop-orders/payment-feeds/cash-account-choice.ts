/**
 * Which of a company's cash accounts may take the rows of a provider
 * balance. One rule, asked by the settings write (service.ts), by the run
 * before it reads a balance (sync.ts) and by the picker in Inställningar, so
 * the picker lists exactly what the server accepts.
 *
 * A cash account holds one feed: an account a bank connection feeds, a
 * company card, and an account marked as another provider's balance each
 * have their rows from somewhere else already, and rows of two feeds on one
 * account could not be told apart or reconciled against either balance.
 *
 * And it is an account in use: one that is switched off takes no rows. A
 * run would either switch it back on behind the person who switched it off,
 * or, for one that is printed on invoices, fail on it every time.
 *
 * Pure and free of server imports: the client bundles it.
 */

/** The columns of a cash account the rule reads. */
export interface FeedCashAccount {
  id: string
  currency: string
  bank_connection_id: string | null
  /** False for an account the company has switched off; absent reads as in use. */
  enabled?: boolean | null
  /** 'card' for a company card; absent or 'bank' for every other account. */
  kind?: string | null
  /** The provider whose balance the account is marked as (the Stripe feed's mark); absent or null for none. */
  payment_provider?: string | null
}

/** Why an account cannot take a balance's rows, as the code the settings write answers with. */
export type FeedCashAccountRefusal =
  | 'PAYMENT_FEED_CASH_ACCOUNT_CURRENCY'
  | 'PAYMENT_FEED_CASH_ACCOUNT_DISABLED'
  | 'PAYMENT_FEED_CASH_ACCOUNT_CARD'
  | 'PAYMENT_FEED_CASH_ACCOUNT_BANK_FED'
  | 'PAYMENT_FEED_CASH_ACCOUNT_PROVIDER_BALANCE'

/**
 * Why `cash` cannot take the rows of a provider balance kept in `currency`,
 * or null when it can. What the account is; whether another balance or
 * another connection already uses it is the caller's to ask
 * (cashAccountsOfOtherBalances, service.ts).
 */
export function feedCashAccountRefusal(cash: FeedCashAccount, currency: string): FeedCashAccountRefusal | null {
  if (cash.currency.toUpperCase() !== currency.toUpperCase()) return 'PAYMENT_FEED_CASH_ACCOUNT_CURRENCY'
  if (cash.enabled === false) return 'PAYMENT_FEED_CASH_ACCOUNT_DISABLED'
  if (cash.kind === 'card') return 'PAYMENT_FEED_CASH_ACCOUNT_CARD'
  if (cash.bank_connection_id) return 'PAYMENT_FEED_CASH_ACCOUNT_BANK_FED'
  if (cash.payment_provider) return 'PAYMENT_FEED_CASH_ACCOUNT_PROVIDER_BALANCE'
  return null
}

/** The cash account chosen for more than one balance, or null when each balance has its own. */
export function cashAccountChosenTwice(choices: ReadonlyArray<{ cash_account_id: string | null }>): string | null {
  const seen = new Set<string>()
  for (const choice of choices) {
    if (choice.cash_account_id === null) continue
    if (seen.has(choice.cash_account_id)) return choice.cash_account_id
    seen.add(choice.cash_account_id)
  }
  return null
}

/**
 * The cash accounts the balances of `others` are set to land on: every
 * choice of every other live connection of the company, and, with `ownRef`,
 * every other balance of the same connection (`own`).
 */
export function cashAccountsOfOtherBalances(
  others: ReadonlyArray<{ accounts: ReadonlyArray<{ cash_account_id: string | null }> }>,
  own?: { accounts: ReadonlyArray<{ ref: string; cash_account_id: string | null }>; ref: string },
): Set<string> {
  const taken = new Set<string>()
  for (const settings of others) {
    for (const entry of settings.accounts) if (entry.cash_account_id) taken.add(entry.cash_account_id)
  }
  for (const entry of own?.accounts ?? []) {
    if (entry.ref !== own?.ref && entry.cash_account_id) taken.add(entry.cash_account_id)
  }
  return taken
}
