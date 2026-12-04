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
import { isGeneratedVatAccount, isReverseChargeBasisLeg } from '@/lib/bookkeeping/vat-entries'
import { roundOre, sumOre } from '@/lib/money'
import type { ReadingRateRow } from '@/lib/supplier-invoices/reading-rate-rows'

/** A cost row of the claim: the account and its amount, negative for a credit. */
export interface ReceiptCostRow {
  account: string
  amount: number
}

/** One sats of the receipt as the claim books it: its account and the amount on it. */
export interface ReceiptRateCost {
  vat_rate: number
  account: string
  amount: number
}

export interface ReceiptCostSplit {
  /** Per sats, in the order the satser come: what the person sees beside each sats' account. */
  rates: ReceiptRateCost[]
  /** The cost rows: the satser on one account summed, in the order the satser come. */
  rows: ReceiptCostRow[]
}

/**
 * The claim's cost rows from its receipt's rows per sats: each sats on the
 * account the person picked for it (`accountFor`), satser on the same account
 * in one row. The rows come to Belopp less Varav moms to the öre: what the
 * receipt's rows leave of it (öresavrundning, a seller's per-line rounding)
 * goes on the largest of those rows, as it went on the single cost row, and
 * within it on its largest sats, so the amount shown per sats is the amount
 * booked. With one account for every sats this is that single row.
 */
export function receiptCostSplit(
  rateRows: readonly ReadingRateRow[],
  accountFor: (vatRate: number) => string,
  claim: { amount: number; vat: number },
): ReceiptCostSplit {
  const rates = rateRows.map((row) => ({ vat_rate: row.vat_rate, account: accountFor(row.vat_rate), amount: row.net }))
  const sumsOf = (of: readonly ReceiptRateCost[]) => {
    const byAccount = new Map<string, number>()
    for (const rate of of) byAccount.set(rate.account, sumOre([byAccount.get(rate.account) ?? 0, rate.amount]))
    return [...byAccount].map(([account, amount]) => ({ account, amount }))
  }
  const grouped = sumsOf(rates)
  const left = roundOre(roundOre(claim.amount) - roundOre(claim.vat) - sumOre(grouped.map((row) => row.amount)))
  if (left !== 0 && rates.length > 0) {
    const biggest = (a: number, b: number) => Math.abs(b) > Math.abs(a)
    const account = grouped.reduce((best, row) => (biggest(best.amount, row.amount) ? row : best), grouped[0]).account
    const target = rates
      .filter((rate) => rate.account === account)
      .reduce((best, rate) => (biggest(best.amount, rate.amount) ? rate : best))
    target.amount = roundOre(target.amount + left)
  }
  return { rates, rows: sumsOf(rates).filter((row) => row.amount !== 0) }
}

/**
 * The account the claim is stored under (expense_claims.expense_account, what
 * the next receipt from the same merchant is proposed): the largest cost row
 * it books, when it is a result account in classes 4-8, which the claim
 * requires, else `fallback`. Of the rows a booking step submits, the moms legs
 * and a reverse-charge basis pair are no cost of the purchase and are left
 * out; every other row counts, generated, edited or from a template alike.
 */
export function claimExpenseAccount(
  rows: ReadonlyArray<{ account: string; debit: string | number; credit: string | number }>,
  fallback: string,
): string {
  const amountOf = (value: string | number) => (typeof value === 'number' ? value : parseFloat(value)) || 0
  const largest = rows
    .filter((row) => !isGeneratedVatAccount(row.account) && !isReverseChargeBasisLeg(row.account))
    .map((row) => ({ account: row.account, amount: roundOre(amountOf(row.debit) - amountOf(row.credit)) }))
    .filter((row) => isBasCostAccount(row.account) && row.amount > 0)
    .reduce<ReceiptCostRow | null>((best, row) => (!best || row.amount > best.amount ? row : best), null)
  return largest?.account ?? fallback
}
