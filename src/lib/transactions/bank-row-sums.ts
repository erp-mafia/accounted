/**
 * What a set of bank rows adds up to, per currency, money out and money in
 * kept apart: a rent of 12 000 beside a deposit of 12 000 is two real
 * movements, and a net of 0 would hide both. Used where rows are set aside
 * in bulk (the confirm, the staged preview and the record of it).
 */
import { sumOre } from '@/lib/money'

export interface BankRowSum {
  currency: string
  /** Money out, as a positive amount; 0 when no row is negative. */
  amount_out: number
  /** Money in; 0 when no row is positive. */
  amount_in: number
}

/** The rows' sums, one entry per currency in currency order; a row without a currency is SEK. */
export function sumBankRows(rows: ReadonlyArray<{ amount: number | string; currency: string | null }>): BankRowSum[] {
  const byCurrency = new Map<string, number[]>()
  for (const row of rows) {
    const currency = (row.currency || 'SEK').toUpperCase()
    const amounts = byCurrency.get(currency)
    if (amounts) amounts.push(Number(row.amount))
    else byCurrency.set(currency, [Number(row.amount)])
  }
  return [...byCurrency.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amounts]) => ({
      currency,
      amount_out: sumOre(amounts.filter((amount) => amount < 0).map((amount) => -amount)),
      amount_in: sumOre(amounts.filter((amount) => amount > 0)),
    }))
}
