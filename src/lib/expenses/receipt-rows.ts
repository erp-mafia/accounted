/**
 * An utlägg's cost rows when its receipt has goods at several moms satser:
 * one per sats (readingRowsPerRate in lib/supplier-invoices/reading-rate-rows.ts
 * decides them from the receipt's reading), each on the account the person
 * picks for it.
 *
 * The receipt's moms stays one figure, the claim's own (Varav moms), booked
 * on 2641 as before: the momsdeklaration takes the deductible moms in one
 * ruta (48), whatever its sats. What the satser change is the cost rows.
 *
 * Pure and framework-free: the expenses page builds its booking rows from it,
 * and the posted verifikat is those rows (POST /api/expense-claims with
 * `lines`), so what the person reviews is what is booked.
 */

import { isBasCostAccount } from '@/lib/bookkeeping/result-account-ranges'
import { roundOre, sumOre } from '@/lib/money'
import type { ReadingRateRow } from '@/lib/supplier-invoices/reading-rate-rows'

/** A cost row of the claim: the account the person picked and its amount, negative for a credit. */
export interface ReceiptCostRow {
  account: string
  amount: number
}

/**
 * The claim's cost rows from its receipt's rows per sats: each sats on the
 * account the person picked for it (`accountFor`), satser on the same account
 * in one row, in the order the satser come. The rows come to Belopp less
 * Varav moms to the öre: what the receipt's rows leave of it (öresavrundning,
 * a seller's per-line rounding) goes on the largest of those rows, as it went
 * on the single cost row. With one account for every sats this is that single
 * row.
 */
export function receiptCostRows(
  rateRows: readonly ReadingRateRow[],
  accountFor: (vatRate: number) => string,
  claim: { amount: number; vat: number },
): ReceiptCostRow[] {
  const byAccount = new Map<string, number>()
  for (const row of rateRows) {
    const account = accountFor(row.vat_rate)
    byAccount.set(account, sumOre([byAccount.get(account) ?? 0, row.net]))
  }
  const rows = [...byAccount].map(([account, amount]) => ({ account, amount }))
  const left = roundOre(roundOre(claim.amount) - roundOre(claim.vat) - sumOre(rows.map((row) => row.amount)))
  const largest = rows.reduce((best, row, index) => (Math.abs(row.amount) > Math.abs(rows[best].amount) ? index : best), 0)
  if (rows.length > 0) rows[largest] = { ...rows[largest], amount: roundOre(rows[largest].amount + left) }
  return rows.filter((row) => row.amount !== 0)
}

/**
 * The account the claim is stored under (expense_claims.expense_account, what
 * the next receipt from the same merchant is proposed): the largest cost row's
 * when it is a result account in classes 4-8, which the claim requires, else
 * `fallback`. The caller leaves out the rows that are no cost of the
 * purchase: the moms legs and the reverse-charge basis pair.
 */
export function primaryCostAccount(costRows: readonly ReceiptCostRow[], fallback: string): string {
  const largest = costRows
    .filter((row) => isBasCostAccount(row.account) && row.amount > 0)
    .reduce<ReceiptCostRow | null>((best, row) => (!best || row.amount > best.amount ? row : best), null)
  return largest?.account ?? fallback
}
