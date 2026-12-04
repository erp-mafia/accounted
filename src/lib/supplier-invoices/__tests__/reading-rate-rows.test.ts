import { describe, it, expect } from 'vitest'
import { readingRowsPerRate, type PartialReading } from '../reading-rate-rows'

/** A receipt as the inbox reads it: lines excl. moms with the sats in percent, totals incl. moms. */
function receipt(
  lines: Array<[description: string, net: number, vatRatePercent: number | null]>,
  totals: { vat: number | null; total: number | null; rounding?: number | null },
  currency = 'SEK',
): PartialReading {
  return {
    lineItems: lines.map(([description, net, vatRate]) => ({
      description,
      quantity: 1,
      unitPrice: net,
      lineTotal: net,
      vatRate,
      accountSuggestion: null,
    })),
    totals: { subtotal: null, vatAmount: totals.vat, total: totals.total, roundingAmount: totals.rounding ?? null },
    vatBreakdown: [],
    invoice: { currency },
  }
}

const REGISTERED = { vatRegistered: true }

// Food at 6 % and household goods at 25 % on one receipt: 100,00 + 6,00 and 80,00 + 20,00.
const MIXED = receipt(
  [
    ['Bröd', 60, 6],
    ['Diskmedel', 80, 25],
    ['Mjölk', 40, 6],
  ],
  { vat: 26, total: 206 },
)

describe('readingRowsPerRate: a receipt with goods at several satser', () => {
  it('gives one row per sats, the read lines summed, in the order the satser come', () => {
    expect(readingRowsPerRate(MIXED, { amount: 206, vat: 26, currency: 'SEK' }, REGISTERED)).toEqual([
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0.25, net: 80 },
    ])
  })

  it('gives nothing for a receipt with one sats: the claim keeps its single cost row', () => {
    const oneRate = receipt(
      [
        ['Kaffe', 40, 25],
        ['Kopp', 60, 25],
      ],
      { vat: 25, total: 125 },
    )
    expect(readingRowsPerRate(oneRate, { amount: 125, vat: 25, currency: 'SEK' }, REGISTERED)).toBeNull()
  })

  it('gives nothing once the amount or the moms no longer fit the receipt (the person changed them)', () => {
    expect(readingRowsPerRate(MIXED, { amount: 250, vat: 26, currency: 'SEK' }, REGISTERED)).toBeNull()
    expect(readingRowsPerRate(MIXED, { amount: 206, vat: 40, currency: 'SEK' }, REGISTERED)).toBeNull()
    expect(readingRowsPerRate(MIXED, { amount: 206, vat: 0, currency: 'SEK' }, REGISTERED)).toBeNull()
  })

  it('gives nothing for a company that is not momsregistrerad, another currency, or no lines', () => {
    const figures = { amount: 206, vat: 26, currency: 'SEK' }
    expect(readingRowsPerRate(MIXED, figures, { vatRegistered: false })).toBeNull()
    expect(readingRowsPerRate(MIXED, { ...figures, currency: 'EUR' }, REGISTERED)).toBeNull()
    expect(readingRowsPerRate(null, figures, REGISTERED)).toBeNull()
    expect(readingRowsPerRate({ totals: { total: 206, vatAmount: 26 } }, figures, REGISTERED)).toBeNull()
  })

  it('compares the currency without case, and reads a reading without one as SEK', () => {
    const noCurrency: PartialReading = { ...MIXED, invoice: null }
    expect(readingRowsPerRate(noCurrency, { amount: 206, vat: 26, currency: 'sek' }, REGISTERED)).toHaveLength(2)
  })

  it('takes a total rounded to whole kronor (öresavrundning) as the receipt does', () => {
    // 80,00 at 25 % (20,00) and 18,70 at 6 % (1,12): 119,82, paid 120,00.
    const rounded = receipt(
      [
        ['Batterier', 80, 25],
        ['Frukt', 18.7, 6],
      ],
      { vat: 21.12, total: 120, rounding: 0.18 },
    )
    expect(readingRowsPerRate(rounded, { amount: 120, vat: 21.12, currency: 'SEK' }, REGISTERED)).toEqual([
      { vat_rate: 0.25, net: 80 },
      { vat_rate: 0.06, net: 18.7 },
    ])
  })

  it('takes a moms the seller rounded line by line, within that rounding', () => {
    // Three lines of 0,10 at 25 % carry 0,03 each when rounded one by one
    // (0,09); on their sum the moms is 0,08. The receipt states 0,69 in all.
    const perLine = receipt(
      [
        ['Gem', 0.1, 25],
        ['Gem', 0.1, 25],
        ['Gem', 0.1, 25],
        ['Bulle', 10, 6],
      ],
      { vat: 0.69, total: 10.99 },
    )
    expect(readingRowsPerRate(perLine, { amount: 10.99, vat: 0.69, currency: 'SEK' }, REGISTERED)).toEqual([
      { vat_rate: 0.25, net: 0.3 },
      { vat_rate: 0.06, net: 10 },
    ])
    // A moms further off than one öre per two lines is not the receipt's.
    expect(readingRowsPerRate(perLine, { amount: 11.03, vat: 0.73, currency: 'SEK' }, REGISTERED)).toBeNull()
  })

  it('keeps a refund line at its own sats, negative (pant back on the receipt)', () => {
    const pant = receipt(
      [
        ['Läsk', 100, 6],
        ['Pant retur', -2, 0],
      ],
      { vat: 6, total: 104 },
    )
    expect(readingRowsPerRate(pant, { amount: 104, vat: 6, currency: 'SEK' }, REGISTERED)).toEqual([
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0, net: -2 },
    ])
  })
})
