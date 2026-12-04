/**
 * A reading's rows per moms sats, for a door that books one document as cost
 * rows of its own: the utlägg's booking step, where a receipt with goods at
 * several satser (food at 6 % and the rest at 25 %, say) opens with a row per
 * sats that the person can put on an account each, instead of one row with
 * the whole net (lib/expenses/receipt-rows.ts lays them out).
 *
 * Which rows a reading proposes is rowsFromReading's to decide (the
 * reading-rows rule: one row per sats, from the document's totals when its
 * lines do not add up); this only sums them per sats and asks whether they
 * still describe the document as the person has it in the form.
 */

import { netVat } from '@/lib/bookkeeping/gross-split'
import { roundOre, sumOre } from '@/lib/money'
import { statedVatTolerance } from '@/lib/vat/document-vat'
import type { ExtractedInvoiceLineItem, InvoiceExtractionResult, VatBreakdownItem } from '@/types'
import { rowsFromReading } from './reading-rows'
import { isWholeKronaRoundingOf } from './total-first'

/** A reading as the inbox stores it; any part may be missing on an older or partial reading. */
export interface PartialReading {
  lineItems?: ReadonlyArray<Partial<ExtractedInvoiceLineItem>> | null
  totals?: Partial<InvoiceExtractionResult['totals']> | null
  vatBreakdown?: ReadonlyArray<Partial<VatBreakdownItem>> | null
  invoice?: { currency?: string | null } | null
}

/** The document's goods at one moms sats. */
export interface ReadingRateRow {
  /** The moms sats as a fraction: 0.25, 0.12, 0.06 or 0. */
  vat_rate: number
  /** The goods at this sats, excl. moms, in the document's currency. Negative for a refund line (pant). */
  net: number
}

/** The document as the person has it in the form: its amount incl. moms, its moms and the currency. */
export interface DocumentFigures {
  amount: number
  vat: number
  currency: string
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** The reading in the shape rowsFromReading reads; what is missing is read as not found. */
function asExtraction(
  reading: PartialReading,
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
 * The reading's rows per moms sats, when they are more than one and still add
 * up to the document as the person has it: their moms is the moms in the
 * form, and the rows with that moms come to the amount. Null otherwise, and
 * the door books one cost row as before:
 *
 * - a company that is not momsregistrerad deducts no moms, and nothing is
 *   split from a sats it does not book (rowsFromReading books its rows gross
 *   at 0 %);
 * - the reading is in another currency than the form, has no lines at
 *   Swedish satser, or gives a single sats;
 * - the person changed the amount or the moms so that the rows no longer fit.
 *
 * "Add up" allows what a document itself does: a moms within the rounding a
 * seller may do line by line (statedVatTolerance, the rule a supplier
 * invoice's stated moms is held to), and an amount that is the rows' exact
 * total rounded to whole kronor (öresavrundning, isWholeKronaRoundingOf).
 */
export function readingRowsPerRate(
  reading: PartialReading | null | undefined,
  figures: DocumentFigures,
  company: { vatRegistered: boolean },
): ReadingRateRow[] | null {
  if (!reading || !company.vatRegistered) return null
  const currency = (reading.invoice?.currency || 'SEK').toUpperCase()
  if (currency !== figures.currency.toUpperCase()) return null
  const amount = roundOre(figures.amount)
  const vat = roundOre(figures.vat)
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
