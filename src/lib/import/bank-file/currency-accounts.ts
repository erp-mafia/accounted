/**
 * The account each currency of a bank file goes to. Client-safe: the
 * import wizard and the import doors share it.
 *
 * A payment service's own download (PayPal) is that service's balance,
 * never the company's bank account. A currency of it without a named account
 * would land on the account the company already has in that currency (the
 * primary, usually the bank feed's), so every door asks for an account per
 * currency instead and never defaults one.
 */
import type { BankFileFormatId, ParsedBankTransaction } from './types'

/**
 * The ledger each currency of a file goes to, for a file holding several (a
 * PayPal or Wise download): ISO code to ledger. A currency it does not name,
 * and a row stating none, goes to the file's one settlement account.
 */
export type BankFileCurrencyAccounts = Record<string, string>

/** Whether every currency of a file in this format must be given its own account. */
export function needsAccountPerCurrency(format: BankFileFormatId): boolean {
  return format === 'paypal'
}

/** The currencies the rows state that `currencyAccounts` names no account for, sorted. */
export function currenciesWithoutAccount(
  transactions: Array<Pick<ParsedBankTransaction, 'currency'>>,
  currencyAccounts: BankFileCurrencyAccounts | undefined,
): string[] {
  const missing = new Set<string>()
  for (const tx of transactions) {
    const currency = tx.currency?.toUpperCase()
    if (currency && !currencyAccounts?.[currency]) missing.add(currency)
  }
  return [...missing].sort()
}
