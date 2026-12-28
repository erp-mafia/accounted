import { splitGrossVat } from '@/lib/bookkeeping/gross-split'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { roundOre } from '@/lib/money'

/**
 * A row's price typed including VAT (the invoice editor's "Pris inkl. moms",
 * row menu). The row is stored as every row is, with its à-pris excluding
 * VAT: the price typed here only computes that à-pris.
 *
 * Pure: the editor renders what these return.
 */

/**
 * The à-pris excluding VAT for a price including VAT at a rate in percent:
 * the net of the one gross split (splitGrossVat), so the price and the VAT
 * inside it add up to what was typed, to the öre. A 0 % row keeps the price.
 */
export function unitPriceFromInclVat(priceInclVat: number, vatRatePercent: number): number {
  return splitGrossVat(priceInclVat, vatRatePercent / 100).net
}

/**
 * The typed price as a number, or null while the field is empty or not a
 * number. Written the Swedish way too: a decimal comma, spaces between the
 * thousands ("1 250,50").
 */
export function parseInclVatPrice(text: string): number | null {
  const compact = text.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.')
  if (compact === '') return null
  const value = Number(compact)
  return Number.isFinite(value) ? value : null
}

/** What the row's field holds: the text typed and the rate it was typed at. */
export interface InclVatEntry {
  text: string
  /** The row's VAT rate in percent when the à-pris was computed. */
  rate: number
}

export type InclVatSync =
  /** Only the row's rate moved: the à-pris for the typed price at the new rate. */
  | { kind: 'set'; unitPrice: number; rate: number }
  /** The à-pris was changed some other way (typed in its own cell, an article): the typed price no longer applies. */
  | { kind: 'drop' }

/**
 * What a typed price asks of its row now, or null when the row already
 * carries it. The row's à-pris is judged first, at the rate the price was
 * typed at: an article sets the à-pris and the rate at once, and its price
 * stands.
 */
export function syncInclVatEntry(
  entry: InclVatEntry,
  row: { unitPrice: number; vatRatePercent: number },
): InclVatSync | null {
  const price = parseInclVatPrice(entry.text)
  if (price === null) return null
  if (unitPriceFromInclVat(price, entry.rate) !== row.unitPrice) return { kind: 'drop' }
  if (row.vatRatePercent === entry.rate) return null
  return { kind: 'set', unitPrice: unitPriceFromInclVat(price, row.vatRatePercent), rate: row.vatRatePercent }
}

export interface InclVatReadout {
  /** The à-pris the row stores. */
  unitPriceExclVat: number
  /** The row including VAT as the invoice charges it (after any rabatt). */
  lineTotalInclVat: number
  /** Quantity times the typed price, before any rabatt. */
  typedLineTotal: number
  /** Quantity times the stored à-pris plus its VAT, before any rabatt. */
  roundedLineTotal: number
  /**
   * The à-pris to the öre moves the row off what was typed (1,26 kr at
   * 12 % holds 0,14 kr of VAT, but 1,12 kr is charged 0,13 kr): the editor
   * says so only then.
   */
  differs: boolean
}

/**
 * The figures beside a typed price: the à-pris it gives and the row
 * including VAT, with the line amount and line VAT every invoice surface
 * uses (computeLineNet, computeLineVat).
 */
export function inclVatReadout(input: {
  priceInclVat: number
  quantity: number
  vatRatePercent: number
  discountPercent?: number | null
}): InclVatReadout {
  const unitPriceExclVat = unitPriceFromInclVat(input.priceInclVat, input.vatRatePercent)
  const quantity = Number.isFinite(input.quantity) ? input.quantity : 0
  const inclVat = (net: number) => roundOre(net + computeLineVat(net, input.vatRatePercent))
  const lineTotalInclVat = inclVat(computeLineNet(quantity, unitPriceExclVat, input.discountPercent))
  const roundedLineTotal = inclVat(computeLineNet(quantity, unitPriceExclVat))
  const typedLineTotal = computeLineNet(quantity, input.priceInclVat)
  return {
    unitPriceExclVat,
    lineTotalInclVat,
    typedLineTotal,
    roundedLineTotal,
    differs: roundedLineTotal !== typedLineTotal,
  }
}
