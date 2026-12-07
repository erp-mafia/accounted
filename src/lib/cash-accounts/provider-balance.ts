import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import { currencyKey, overflowLedgerSlots } from '@/lib/cash-accounts/ledger-slots'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'

/**
 * Which cash account a payment provider's balance books on
 * (cash_accounts.payment_provider, migration 20261204141500).
 *
 * Stripe is the one provider whose balance is a feed of its own
 * (extensions/general/stripe): the sync creates a cash account for the
 * balance and binds every row it imports to it. That account was found by its
 * number, 1686, so the balance could book nowhere else. BAS 2026 puts a card
 * acquirer's or payment provider's balance on 1686 Fordringar för kontokort
 * och kuponger, and that stays the default; but the kontoplan is the
 * company's own (BAS is the standard, not the law), and a company that has
 * always kept Stripe on a number of its own, such as a 19xx account in a
 * ledger moved in from another system, had its balance split over two
 * accounts with no way to join them.
 *
 * The rule, in one place: the provider's balance is the cash account marked
 * with the provider; while none is marked (a balance never moved), it is the
 * account on 1686 that no bank connection holds, where the feed creates it.
 * The mark is written by the ledger change that moves the account
 * (lib/cash-accounts/ledger-change.ts), in the same UPDATE as the number, so
 * the row and the mark never disagree. Every reader asks here: the feed's
 * account and the ledger its rows settle on, the start rule that reads the
 * balance the books already carry, the backfill's "the books already hold
 * this day", and the ledger change's own door.
 *
 * A balance in another currency (a Stripe account that also, or only, holds
 * USD) is a cash account of its own in that currency, marked with the
 * provider as well (one per provider, currency and company, migration
 * 20261207030000): a cash account has one currency, and Stripe states each
 * balance transaction in its balance's currency. The feed creates it on the
 * first free-use bank account the chart does not have yet
 * (providerCurrencyBalanceSlot); its rows carry the Riksbank rate of their
 * day, as every row on a currency account does.
 *
 * A company may connect several Stripe accounts (migration 20261207160000),
 * and each one's balances are accounts of their own: every balance account
 * the feed makes names its Stripe account (payment_provider_account). One
 * made before names none: it is the company's one account's, and the
 * connection of a second account names it after the first before the second
 * is active (claimProviderBalanceAccounts). Until then only the company's
 * first connected account reads one that names none as its own, so an
 * unnamed one never belongs to two accounts, also when two accounts were
 * connected at once and the claim has not run yet. The company's first connected account
 * keeps 1686 for its kronor balance; a further account's goes on a free-use
 * bank account, so it never starts on a number that carries the first
 * account's history, and its accounts carry its name.
 */

/** The providers a cash account can be the balance of (the column's CHECK). */
export type PaymentProvider = 'stripe'

/** BAS 2026 1686 Fordringar för kontokort och kuponger: a provider's balance books here until the company chooses another account. */
export const PROVIDER_BALANCE_DEFAULT_LEDGER = resolveAccountRole(PINNED_JURISDICTION, 'payment_provider_balance')

/**
 * The cash account a provider's balance is kept on when it is created: its
 * name, and its one currency (Stripe states each balance transaction in its
 * balance's currency with no kronor value, so the feed keeps the kronor one).
 */
export const PROVIDER_BALANCE_ACCOUNT: Record<PaymentProvider, { name: string; currency: string }> = {
  stripe: { name: 'Stripe-saldo', currency: 'SEK' },
}

/**
 * The ledger accounts a provider's balance may book on: 1686, or a bank
 * account in 1920-1999 for a company that has always kept the balance there.
 * Not a till (1910-1919), not 1580 (BAS 2025's number for 1686, gone in BAS
 * 2026) and not another 168x receivable: the bookings and checks that treat
 * a cash account as money know 1686 and the bank accounts, nothing else.
 */
export function isProviderBalanceLedger(ledger: string | null | undefined): ledger is string {
  return !!ledger && (ledger === PROVIDER_BALANCE_DEFAULT_LEDGER || isBankCashAccount({ ledger_account: ledger }))
}

/** The columns the rule reads of a cash account. */
export interface ProviderBalanceRow {
  id: string
  ledger_account: string
  bank_connection_id: string | null
  /** Absent on rows read before migration 20261204141500 ran: none is marked. */
  payment_provider?: string | null
  /** The account's one currency; absent or empty reads as SEK, the column default. */
  currency?: string | null
  /**
   * The provider account (Stripe's acct_ id) whose balance a marked account
   * is; null on one made while a company could connect one account. Absent
   * on rows read before migration 20261207160000 ran: none names one.
   */
  payment_provider_account?: string | null
}

/** The provider account a marked row names, null when it names none. */
const stampOf = (row: ProviderBalanceRow): string | null => row.payment_provider_account ?? null

/**
 * The stamps a marked row may carry to be `account`'s balance: the account's
 * own, and none (made while the company had one account) for the company's
 * first connected account alone (`first`, read from its connections:
 * provider-balance-read.ts), whose balances those are. Without `first`, none
 * unless another account has a balance that names it: then the company has
 * several, and one that names none is not this account's to take.
 */
function stampsOf(
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  account: string | null | undefined,
  first?: boolean,
): Array<string | null> {
  if (!account) return [null]
  if (first !== undefined) return first ? [account, null] : [account]
  return hasOtherProviderAccountBalance(rows, provider, account) ? [account] : [account, null]
}

/**
 * Which of the company's cash accounts is the balance of the provider
 * account `account` (Stripe's acct_ id) in `currency` (default: the
 * balance's own, SEK), from all of them: the one marked with the provider in
 * that currency that names the account, else one that names none (made while
 * the company had one account), else, for the default currency only, the
 * unmarked one on 1686 that no bank connection holds (where the feed created
 * it: the reader confirms the company has the provider's feed before it takes
 * that one). The last two only for the company's first account (`first`), or
 * without it while no other account has a balance that names it (stampsOf).
 * Without `account`, only a balance that names none. Never an
 * account a bank connection holds (the database refuses such a mark too).
 * Null when there is none yet: the feed creates it when its first row in that
 * currency arrives.
 */
export function providerBalanceAccount<R extends ProviderBalanceRow>(
  rows: readonly R[],
  provider: PaymentProvider,
  currency: string = PROVIDER_BALANCE_ACCOUNT[provider].currency,
  account?: string | null,
  first?: boolean,
): R | null {
  const wanted = currencyKey(currency)
  const stamps = stampsOf(rows, provider, account, first)
  const markedFor = (stamp: string | null) => rows.find(
    (row) => row.payment_provider === provider && !row.bank_connection_id && currencyKey(row.currency) === wanted
      && stampOf(row) === stamp,
  )
  const marked = stamps.map(markedFor).find(Boolean)
  if (marked || wanted !== PROVIDER_BALANCE_ACCOUNT[provider].currency || !stamps.includes(null)) return marked ?? null
  return rows.find((row) => !row.payment_provider && row.ledger_account === PROVIDER_BALANCE_DEFAULT_LEDGER && !row.bank_connection_id)
    ?? null
}

/**
 * The provider account's balances in other currencies than its own: each
 * marked account that names it, or names none (stampsOf) in a currency it
 * has no balance of its own in, in any order.
 */
export function providerCurrencyBalanceAccounts<R extends ProviderBalanceRow>(
  rows: readonly R[],
  provider: PaymentProvider,
  account?: string | null,
  first?: boolean,
): R[] {
  const own = PROVIDER_BALANCE_ACCOUNT[provider].currency
  const stamps = stampsOf(rows, provider, account, first)
  const found = rows.filter(
    (row) => row.payment_provider === provider && !row.bank_connection_id && currencyKey(row.currency) !== own
      && stamps.includes(stampOf(row)),
  )
  const named = new Set(found.filter((row) => stampOf(row) === (account ?? null)).map((row) => currencyKey(row.currency)))
  return found.filter((row) => stampOf(row) === (account ?? null) || !named.has(currencyKey(row.currency)))
}

/**
 * Whether the cash account `id` is a provider balance in the provider's own
 * currency, of any of its accounts: it moves between 1686 and the bank
 * accounts (lib/cash-accounts/ledger-change.ts), where a balance in another
 * currency moves as a bank account.
 */
export function isProviderOwnCurrencyBalance(
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  id: string,
): boolean {
  const row = rows.find((candidate) => candidate.id === id)
  if (!row || row.bank_connection_id) return false
  if (row.payment_provider === provider) return currencyKey(row.currency) === PROVIDER_BALANCE_ACCOUNT[provider].currency
  return providerBalanceAccount(rows, provider)?.id === id
}

/** Whether another provider account than `account` has a balance account that names it. */
export function hasOtherProviderAccountBalance(
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  account: string,
): boolean {
  return rows.some((row) => row.payment_provider === provider && stampOf(row) !== null && stampOf(row) !== account)
}

/**
 * Where a provider account's balance in `currency` is made when it has no
 * account yet, as far as the rows decide it: the default (1686) for the own
 * currency of the company's first connected provider account (`first`, read
 * from its connections), when no cash account holds that number. Null for
 * every other balance (another currency, or a further account's): it goes on
 * a free-use bank account (providerCurrencyBalanceSlot), never on a number
 * that carries another account's history. Decided by when the accounts were
 * connected, not by which one's feed runs first, so two feeds that start at
 * once never both take 1686.
 */
export function providerBalanceStartLedger(
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  currency: string,
  first: boolean,
): string | null {
  if (!first || currencyKey(currency) !== PROVIDER_BALANCE_ACCOUNT[provider].currency) return null
  if (rows.some((row) => row.ledger_account === PROVIDER_BALANCE_DEFAULT_LEDGER)) return null
  return PROVIDER_BALANCE_DEFAULT_LEDGER
}

/**
 * The ledger account a new balance in another currency is created on: the
 * first free-use bank account (1931-1959) that no cash account holds and the
 * chart does not name yet. Never a currency's default number (1932, 1933,
 * 1934): that is where a bank connection puts the company's own account in
 * the currency, and a bank connection may not take over a provider's
 * balance. Never a number the chart already has: an imported chart names
 * real accounts there, with their history. Null when none is left.
 */
export function providerCurrencyBalanceSlot(taken: Iterable<string>, chart: Iterable<string>): string | null {
  const named = new Set(chart)
  return overflowLedgerSlots(taken, named).find((slot) => !named.has(slot)) ?? null
}

/** The name a provider's balance in another currency is created with: "Stripe-saldo USD". */
export function providerCurrencyBalanceName(provider: PaymentProvider, currency: string): string {
  return providerBalanceName(provider, currency)
}

/**
 * The name a provider's balance is created with: "Stripe-saldo", "Stripe-saldo
 * USD", and with `label` (the provider account's name, for a company with
 * several) "Stripe-saldo Butik", "Stripe-saldo Butik USD".
 */
export function providerBalanceName(provider: PaymentProvider, currency: string, label?: string | null): string {
  const base = [PROVIDER_BALANCE_ACCOUNT[provider].name, label?.trim() || null].filter(Boolean).join(' ')
  return currencyKey(currency) === PROVIDER_BALANCE_ACCOUNT[provider].currency ? base : `${base} ${currencyKey(currency)}`
}
