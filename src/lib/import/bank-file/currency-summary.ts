import { roundOre } from '@/lib/money'
import type { ParsedBankTransaction } from './types'

export interface BankFileCurrencyTotals {
  currency: string
  total_income: number
  total_expenses: number
}

/**
 * Per-currency income/expense totals for a parsed bank file.
 *
 * The parser-level stats (`stats.total_income` / `stats.total_expenses`) sum
 * every row regardless of currency, which is meaningless for multi-currency
 * exports (Wise emits per-row currencies, camt.053 reads Ccy per entry).
 * Sign convention matches the parsers: income positive, expenses negative.
 * A row whose file states no currency counts in `unstatedCurrency`: the
 * currency of the account it is imported to, once that is known.
 */
export function summarizeByCurrency(
  transactions: ParsedBankTransaction[],
  unstatedCurrency = 'SEK',
): BankFileCurrencyTotals[] {
  const perCurrency = new Map<string, { total_income: number; total_expenses: number }>()
  for (const tx of transactions) {
    const currency = tx.currency || unstatedCurrency
    const row = perCurrency.get(currency) ?? { total_income: 0, total_expenses: 0 }
    if (tx.amount > 0) row.total_income += tx.amount
    else row.total_expenses += tx.amount
    perCurrency.set(currency, row)
  }
  return [...perCurrency.entries()]
    .map(([currency, totals]) => ({
      currency,
      total_income: roundOre(totals.total_income),
      total_expenses: roundOre(totals.total_expenses),
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency))
}

/**
 * The currency of a file: the one more than half of its rows state, else null.
 * Rows that state no currency count against every stated one, so a bank
 * export without a currency column (its rows are in the currency of the
 * account they are imported to, which the file cannot say) is never read as
 * the currency of a stray row. One file is one physical account, so this is
 * that account's currency: the import binds every row of the batch to one
 * account, and Wise and camt.053 files may still carry a few rows in another
 * currency.
 */
export function dominantCurrency(transactions: Array<Pick<ParsedBankTransaction, 'currency'>>): string | null {
  const counts = new Map<string, number>()
  for (const tx of transactions) {
    if (!tx.currency) continue
    const currency = tx.currency.toUpperCase()
    counts.set(currency, (counts.get(currency) ?? 0) + 1)
  }
  for (const [currency, count] of counts) {
    if (count * 2 > transactions.length) return currency
  }
  return null
}
