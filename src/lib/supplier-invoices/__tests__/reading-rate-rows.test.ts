import { describe, it, expect } from 'vitest'
import { readingRowsPerRate, type PartialReading } from '../reading-rate-rows'

/** A receipt as the inbox reads it: lines excl. moms with the sats in percent, totals incl. moms. */
function receipt(
  lines: Array<[description: string, net: number, vatRatePercent: number | null]>,
  totals: { vat: number | null; total: number | null; rounding?: number | null },
  extra: { currency?: string; vatBreakdown?: PartialReading['vatBreakdown'] } = {},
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
    vatBreakdown: extra.vatBreakdown ?? [],
    invoice: { currency: extra.currency ?? 'SEK' },
  }
}

const REGISTERED = { vatRegistered: true }
const sek = (amount: number, vat: number) => ({ amount, vat, currency: 'SEK' })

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
    expect(readingRowsPerRate(MIXED, sek(206, 26), REGISTERED)).toEqual([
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
    expect(readingRowsPerRate(oneRate, sek(125, 25), REGISTERED)).toBeNull()
  })

  it('takes a 0 % line as no sats: one sats with an öresavrundning line read as an item stays one row', () => {
    // 79,68 at 25 % (19,92) is 99,60, paid as 100,00: the 0,40 read as a line at 0 %.
    const rounded = receipt(
      [
        ['Lampa', 79.68, 25],
        ['Öresavrundning', 0.4, 0],
      ],
      { vat: 19.92, total: 100 },
    )
    expect(readingRowsPerRate(rounded, sek(100, 19.92), REGISTERED)).toBeNull()
  })

  it('counts a 0 % line (dricks) toward the amount, as no sats of its own', () => {
    // Food 100,00 at 12 % (12,00), wine 80,00 at 25 % (20,00) and 30,00 dricks: 242,00.
    const withTip = receipt(
      [
        ['Lunch', 100, 12],
        ['Vin', 80, 25],
        ['Dricks', 30, 0],
      ],
      { vat: 32, total: 242 },
    )
    expect(readingRowsPerRate(withTip, sek(242, 32), REGISTERED)).toEqual([
      { vat_rate: 0.12, net: 100 },
      { vat_rate: 0.25, net: 80 },
    ])
  })

  it('counts a refund at 0 % (pant back) toward the amount, as no sats of its own', () => {
    const pant = receipt(
      [
        ['Läsk', 100, 6],
        ['Batterier', 40, 25],
        ['Pant retur', -2, 0],
      ],
      { vat: 16, total: 154 },
    )
    expect(readingRowsPerRate(pant, sek(154, 16), REGISTERED)).toEqual([
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0.25, net: 40 },
    ])
  })

  it('takes the moms specification when the lines were read incl. moms', () => {
    // The lines carry their gross (106,00 and 100,00); the specification has the nets.
    const gross = receipt(
      [
        ['Bröd', 106, 6],
        ['Diskmedel', 100, 25],
      ],
      { vat: 26, total: 206 },
      {
        vatBreakdown: [
          { rate: 6, base: 100, amount: 6 },
          { rate: 25, base: 80, amount: 20 },
        ],
      },
    )
    expect(readingRowsPerRate(gross, sek(206, 26), REGISTERED)).toEqual([
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0.25, net: 80 },
    ])
  })

  it('reads a line without a sats at 25 %, and only keeps it when the moms says so', () => {
    const confirmed = receipt(
      [
        ['Bröd', 100, 6],
        ['Okänd vara', 80, null],
      ],
      { vat: 26, total: 206 },
    )
    expect(readingRowsPerRate(confirmed, sek(206, 26), REGISTERED)).toEqual([
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0.25, net: 80 },
    ])
    // The same line was food at 6 %: the receipt's moms (9,00) is not the rows' (18,50).
    const wrong = receipt(
      [
        ['Bröd', 100, 6],
        ['Okänd vara', 50, null],
      ],
      { vat: 9, total: 159 },
    )
    expect(readingRowsPerRate(wrong, sek(159, 9), REGISTERED)).toBeNull()
  })

  it('gives nothing once the amount or the moms no longer fit the receipt (the person changed them)', () => {
    expect(readingRowsPerRate(MIXED, sek(250, 26), REGISTERED)).toBeNull()
    expect(readingRowsPerRate(MIXED, sek(236, 26), REGISTERED)).toBeNull() // dricks added to Belopp
    expect(readingRowsPerRate(MIXED, sek(206, 40), REGISTERED)).toBeNull()
    expect(readingRowsPerRate(MIXED, sek(206, 0), REGISTERED)).toBeNull()
  })

  it('takes an amount off by no more than a seller rounds', () => {
    expect(readingRowsPerRate(MIXED, sek(206.01, 26), REGISTERED)).toHaveLength(2)
    expect(readingRowsPerRate(MIXED, sek(206.03, 26), REGISTERED)).toBeNull()
  })

  it('gives nothing for a company that is not momsregistrerad, or no reading with lines', () => {
    expect(readingRowsPerRate(MIXED, sek(206, 26), { vatRegistered: false })).toBeNull()
    expect(readingRowsPerRate(null, sek(206, 26), REGISTERED)).toBeNull()
    expect(readingRowsPerRate({ totals: { total: 206, vatAmount: 26 } }, sek(206, 26), REGISTERED)).toBeNull()
  })

  it('splits only in kronor: a receipt or a claim in another currency keeps its single row', () => {
    const inNok = receipt(
      [
        ['Mat', 100, 12],
        ['Annet', 80, 25],
      ],
      { vat: 32, total: 212 },
      { currency: 'NOK' },
    )
    expect(readingRowsPerRate(inNok, { amount: 212, vat: 32, currency: 'NOK' }, REGISTERED)).toBeNull()
    expect(readingRowsPerRate(inNok, sek(212, 32), REGISTERED)).toBeNull()
    expect(readingRowsPerRate(MIXED, { amount: 206, vat: 26, currency: 'EUR' }, REGISTERED)).toBeNull()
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
    expect(readingRowsPerRate(rounded, sek(120, 21.12), REGISTERED)).toEqual([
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
    expect(readingRowsPerRate(perLine, sek(10.99, 0.69), REGISTERED)).toEqual([
      { vat_rate: 0.25, net: 0.3 },
      { vat_rate: 0.06, net: 10 },
    ])
    // A moms further off than one öre per two lines is not the receipt's.
    expect(readingRowsPerRate(perLine, sek(11.03, 0.73), REGISTERED)).toBeNull()
  })
})
