import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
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
}

/**
 * Which of the company's cash accounts is the provider's balance, from all of
 * them: the one marked with the provider, else the unmarked one on 1686 that
 * no bank connection holds (where the feed creates it: the reader confirms
 * the company has the provider's feed before it takes that one). Never an
 * account a bank connection holds (the database refuses such a mark too).
 * Null when there is none yet: the feed creates it on 1686 when its first
 * row arrives.
 */
export function providerBalanceAccount<R extends ProviderBalanceRow>(
  rows: readonly R[],
  provider: PaymentProvider,
): R | null {
  return (
    rows.find((row) => row.payment_provider === provider && !row.bank_connection_id)
    ?? rows.find((row) => !row.payment_provider && row.ledger_account === PROVIDER_BALANCE_DEFAULT_LEDGER && !row.bank_connection_id)
    ?? null
  )
}
