/**
 * An utlägg's cost rows from its receipt's reading: one per moms sats, so a
 * receipt with goods at different satser (food at 6 % and the rest at 25 %,
 * say) opens with a row per sats that the person can put on an account each,
 * instead of one row with the whole net.
 *
 * Which rows a reading proposes is rowsFromReading's to decide (the
 * reading-rows rule: one row per sats, from the receipt's totals when its
 * lines do not add up); this module only asks whether those rows still
 * describe the claim as the person has it, and lays them out as cost rows.
 *
 * The receipt's moms stays one figure, the claim's own (Varav moms), booked
 * on 2641 as before: the momsdeklaration takes the deductible moms in one
 * ruta (48), whatever its sats. What the sats change is the cost rows.
 *
 * Pure and framework-free: the expenses page builds its booking rows from it,
 * and the posted verifikat is those rows (POST /api/expense-claims with
 * `lines`), so what the person reviews is what is booked.
 */

import { netVat } from '@/lib/bookkeeping/gross-split'
import { isBasCostAccount } from '@/lib/bookkeeping/result-account-ranges'
import { roundOre, sumOre } from '@/lib/money'
import { rowsFromReading } from '@/lib/supplier-invoices/reading-rows'
import { isWholeKronaRoundingOf } from '@/lib/supplier-invoices/total-first'
import { statedVatTolerance } from '@/lib/vat/document-vat'
import type { ExtractedInvoiceLineItem, InvoiceExtractionResult, VatBreakdownItem } from '@/types'

/** A receipt's reading as the inbox stores it; any part may be missing on an older or partial reading. */
export interface ReceiptReading {
  lineItems?: ReadonlyArray<Partial<ExtractedInvoiceLineItem>> | null
  totals?: Partial<InvoiceExtractionResult['totals']> | null
  vatBreakdown?: ReadonlyArray<Partial<VatBreakdownItem>> | null
  invoice?: { currency?: string | null } | null
}

/** The receipt's goods at one moms sats. */
export interface ReceiptRateRow {
  /** The moms sats as a fraction: 0.25, 0.12, 0.06 or 0. */
  vat_rate: number
  /** The goods at this sats, excl. moms, in the claim's currency. Negative for a refund line (pant). */
  net: number
}

/** The claim as the person has it in the form: Belopp inkl. moms, Varav moms and the currency. */
export interface ReceiptClaimFigures {
  amount: number
  vat: number
  currency: string
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** The reading in the shape rowsFromReading reads; what is missing is read as not found. */
function asExtraction(
  reading: ReceiptReading,
  currency: string,
): Pick<InvoiceExtractionResult, 'lineItems' | 'totals' | 'vatBreakdown' | 'invoice'> {
  return {
    lineItems: (reading.lineItems ?? []).map((line) => ({
      description: line.description ?? '',
      quantity: finite(line.quantity) ?? 1,
      unitPrice: finite(line.unitPrice),
      lineTotal: finite(line.lineTotal) ?? 0,
      vatRate: finite(line.vatRate),
      accountSuggestion: line.accountSuggestion ?? null,
    })),
    totals: {
      subtotal: finite(reading.totals?.subtotal),
      vatAmount: finite(reading.totals?.vatAmount),
      total: finite(reading.totals?.total),
    },
    vatBreakdown: (reading.vatBreakdown ?? []).flatMap((entry) => {
      const rate = finite(entry.rate)
      const base = finite(entry.base)
      const amount = finite(entry.amount)
      return rate == null || base == null || amount == null ? [] : [{ rate, base, amount }]
    }),
    invoice: { invoiceNumber: null, invoiceDate: null, dueDate: null, paymentReference: null, currency },
  }
}

/**
 * The receipt's rows per moms sats, when they are more than one and still
 * add up to the claim: its moms is the moms of those rows, and the rows with
 * that moms come to Belopp inkl. moms. Null otherwise, and the claim books
 * one cost row as before:
 *
 * - a company that is not momsregistrerad deducts no moms, and nothing is
 *   split from a sats it does not book (rowsFromReading books its rows gross
 *   at 0 %);
 * - the reading is in another currency than the claim, has no lines at
 *   Swedish satser, or gives a single sats;
 * - the person changed Belopp or Moms so that the rows no longer fit them.
 *
 * "Add up" allows what a receipt itself does: a moms within the rounding a
 * seller may do line by line (statedVatTolerance, the rule a supplier
 * invoice's stated moms is held to), and a total that is the rows' exact
 * total rounded to whole kronor (öresavrundning, isWholeKronaRoundingOf).
 * receiptCostRows puts that difference on the largest row, where the single
 * cost row carries it today.
 */
export function receiptRowsByRate(
  reading: ReceiptReading | null | undefined,
  claim: ReceiptClaimFigures,
  company: { vatRegistered: boolean },
): ReceiptRateRow[] | null {
  if (!reading || !company.vatRegistered) return null
  const currency = (reading.invoice?.currency || 'SEK').toUpperCase()
  if (currency !== claim.currency.toUpperCase()) return null
  const amount = roundOre(claim.amount)
  const vat = roundOre(claim.vat)
  if (!(amount > 0) || vat < 0) return null

  const { rows } = rowsFromReading(asExtraction(reading, currency), { vatRegistered: true, reverseCharge: false })
  const netByRate = new Map<number, number>()
  for (const row of rows) netByRate.set(row.vat_rate, sumOre([netByRate.get(row.vat_rate) ?? 0, row.amount]))
  const rateRows = [...netByRate]
    .map(([vat_rate, net]) => ({ vat_rate, net }))
    .filter((row) => row.net !== 0)
  if (rateRows.length < 2) return null

  // The moms of the rows: per sats on its summed net, as a document states it.
  const rowsVat = sumOre(rateRows.map((row) => netVat(row.net, row.vat_rate)))
  const tolerance = statedVatTolerance(Math.max(reading.lineItems?.length ?? 0, rateRows.length))
  if (Math.abs(roundOre(vat - rowsVat)) > tolerance) return null

  const exact = roundOre(sumOre(rateRows.map((row) => row.net)) + vat)
  const left = Math.abs(roundOre(amount - exact))
  if (left !== 0 && left > tolerance && !isWholeKronaRoundingOf(exact, amount, currency)) return null
  return rateRows
}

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
 * a seller's per-line rounding) goes on the largest row, as it went on the
 * single cost row. With one account for every sats this is that single row.
 */
export function receiptCostRows(
  rateRows: readonly ReceiptRateRow[],
  accountFor: (vatRate: number) => string,
  claim: Pick<ReceiptClaimFigures, 'amount' | 'vat'>,
): ReceiptCostRow[] {
  const left = roundOre(roundOre(claim.amount) - roundOre(claim.vat) - sumOre(rateRows.map((row) => row.net)))
  const largest = rateRows.reduce(
    (best, row, index) => (Math.abs(row.net) > Math.abs(rateRows[best].net) ? index : best),
    0,
  )
  const byAccount = new Map<string, number>()
  rateRows.forEach((row, index) => {
    const account = accountFor(row.vat_rate)
    const net = index === largest ? roundOre(row.net + left) : row.net
    byAccount.set(account, sumOre([byAccount.get(account) ?? 0, net]))
  })
  return [...byAccount]
    .map(([account, amount]) => ({ account, amount }))
    .filter((row) => row.amount !== 0)
}

/**
 * The account the claim is stored under (expense_claims.expense_account, what
 * the next receipt from the same merchant is proposed): the largest cost row's
 * when it is a result account in classes 4-8, which the claim requires, else
 * `fallback`.
 */
export function primaryCostAccount(costRows: readonly ReceiptCostRow[], fallback: string): string {
  const largest = costRows
    .filter((row) => isBasCostAccount(row.account) && row.amount > 0)
    .reduce<ReceiptCostRow | null>((best, row) => (!best || row.amount > best.amount ? row : best), null)
  return largest?.account ?? fallback
}
