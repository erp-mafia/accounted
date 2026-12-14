import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { roundOre, sumOre } from '@/lib/money'

export interface CurrencyTotal {
  currency: string
  amount: number
}

/**
 * What the supplier invoices picked for payment come to, one total per
 * currency, for the list's bulk bar. Each invoice counts with what is left on
 * it, the amount a payment of it sends by default
 * (lib/payments/batch-eligibility.ts), so a partly paid invoice adds its rest,
 * not its total. Euro is never added to kronor: a selection in two currencies
 * has two totals. Kronor first (a NULL currency is the legacy SEK), then the
 * other currencies in alphabetical order.
 *
 * The rows are the selected ones the list lets a payment pick (no credit
 * notes, nothing already paid); the payment's own preview may still leave a
 * line out, and states its total itself.
 */
export function selectionTotals(
  invoices: ReadonlyArray<{ remaining_amount: number | string; currency?: string | null }>,
): CurrencyTotal[] {
  const byCurrency = new Map<string, number[]>()
  for (const invoice of invoices) {
    const currency = isLedgerCurrency(invoice.currency) ? 'SEK' : String(invoice.currency)
    const amounts = byCurrency.get(currency) ?? []
    amounts.push(roundOre(Number(invoice.remaining_amount)))
    byCurrency.set(currency, amounts)
  }
  return Array.from(byCurrency, ([currency, amounts]) => ({ currency, amount: sumOre(amounts) })).sort(
    (a, b) => Number(isLedgerCurrency(b.currency)) - Number(isLedgerCurrency(a.currency)) || a.currency.localeCompare(b.currency),
  )
}
