/**
 * The checks a persisted verifikat suggestion (transactions.
 * potential_journal_entry_id) passes before it is confirmed, on data already
 * read: the bulk confirm (confirmJournalEntrySuggestions, ./suggestions.ts)
 * runs them per pair at the press, and Att bokföra's ready-made matches
 * (lib/transactions/ready-matches.ts) run them on its own reads, so the list
 * never offers a pair the confirm is certain to refuse. Pure, so a browser
 * read can ask them without the link code.
 */
import { ledgerLineAmountIn, type LedgerLineAmount } from '@/lib/bookkeeping/ledger-line-amount'
import { holdersOnAccount, type BankLegHolder } from '@/lib/transactions/voucher-bank-leg'
import { DEFAULT_SETTLEMENT_ACCOUNT } from './cash-account-scope'

/** The bank row a suggestion is confirmed for, as the checks read it. */
export interface SuggestionCheckRow {
  amount: number | string | null
  currency: string | null
  cash_account_id: string | null
}

/** Fuzzy band tolerance: the widest amount slack any persisted suggestion was
 *  created under (auto_fuzzy, +-0.01), plus float headroom. */
export const CONFIRM_AMOUNT_TOLERANCE = 0.011

/**
 * Whether another row already holds the suggested verifikat on this row's
 * bank account in its direction, by its pointer or by a bank_line slice. A
 * suggestion is one row for the verifikat's whole bank movement, so such a
 * holder leaves no room for it (GitHub #3507).
 */
export function suggestionVoucherConsumed(holders: readonly BankLegHolder[], tx: SuggestionCheckRow): boolean {
  const txSign = Math.sign(Number(tx.amount))
  return holdersOnAccount(holders, {
    cashAccountId: tx.cash_account_id,
    currency: tx.currency || 'SEK',
  }).some((holder) => Math.sign(holder.amount) === txSign)
}

/**
 * Why the suggested verifikat's net movement on the settlement account no
 * longer agrees with the row, in the row's own currency, or null when it
 * does. `lines` are the verifikat's lines on that account. No comparable
 * amount is no honest link: a line that cannot be read in the row's currency
 * is a problem too.
 */
export function suggestionAmountProblem(
  lines: readonly LedgerLineAmount[],
  tx: SuggestionCheckRow,
  accountNumber: string,
): string | null {
  if (lines.length === 0) {
    return `Verifikationen saknar rad på ${accountNumber}`
  }
  const txCurrency = tx.currency ?? 'SEK'
  let movement = 0
  for (const line of lines) {
    const amount = ledgerLineAmountIn(line, txCurrency)
    if (amount === null) {
      return 'Verifikationens belopp kan inte jämföras i transaktionens valuta'
    }
    movement += amount
  }
  const txAmount = Number(tx.amount)
  if (!Number.isFinite(txAmount)) return 'Transaktionens belopp kunde inte läsas'
  if (Math.abs(Math.abs(txAmount) - Math.abs(movement)) > CONFIRM_AMOUNT_TOLERANCE) {
    return 'Beloppet stämmer inte längre med verifikationen'
  }
  if (Math.sign(txAmount) !== Math.sign(movement)) {
    return 'Riktningen stämmer inte längre med verifikationen'
  }
  return null
}

/** A company's cash account, as the settlement account is chosen from it. */
export interface SettlementCashAccount {
  id: string
  ledger_account: string | null
  is_primary: boolean | null
}

/**
 * The ledger account a suggestion is confirmed against: the row's cash
 * account's, or the primary cash account's for a row without one (the sweep
 * scoped such rows to the primary account), else the default bank account.
 * The same choice the confirm's own read makes (resolveSettlementAccount in
 * ./suggestions.ts), on the company's cash accounts already read.
 */
export function suggestionSettlementAccount(
  cashAccountId: string | null,
  cashAccounts: readonly SettlementCashAccount[],
): string {
  const account = cashAccountId
    ? cashAccounts.find((a) => a.id === cashAccountId)
    : cashAccounts.find((a) => a.is_primary === true)
  return account?.ledger_account ?? DEFAULT_SETTLEMENT_ACCOUNT
}
