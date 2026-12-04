import { describe, it, expect } from 'vitest'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { sumOre } from '@/lib/money'
import {
  primaryCostAccount,
  receiptCostRows,
  receiptRowsByRate,
  type ReceiptReading,
} from '../receipt-rows'

/** A receipt as the inbox reads it: lines excl. moms, totals incl. moms. */
function receipt(
  lines: Array<[description: string, net: number, vatRatePercent: number | null]>,
  totals: { vat: number | null; total: number | null; subtotal?: number | null; rounding?: number | null },
  currency = 'SEK',
): ReceiptReading {
  return {
    lineItems: lines.map(([description, net, vatRate]) => ({
      description,
      quantity: 1,
      unitPrice: net,
      lineTotal: net,
      vatRate,
      accountSuggestion: null,
    })),
    totals: {
      subtotal: totals.subtotal ?? null,
      vatAmount: totals.vat,
      total: totals.total,
      roundingAmount: totals.rounding ?? null,
    },
    vatBreakdown: [],
    invoice: { currency },
  }
}

const REGISTERED = { vatRegistered: true }

// Groceries at 6 % and household goods at 25 % on one receipt.
const MIXED = receipt(
  [
    ['Bröd', 60, 6],
    ['Diskmedel', 80, 25],
    ['Mjölk', 40, 6],
  ],
  { vat: 26, total: 206 },
)

/** The verifikat the expenses page posts: the cost rows, 2641 with the moms, the claim on the liability. */
function verifikat(costRows: ReturnType<typeof receiptCostRows>, vat: number, amount: number) {
  return [
    ...costRows.map((row) => ({
      account_number: row.account,
      debit_amount: row.amount > 0 ? row.amount : 0,
      credit_amount: row.amount < 0 ? -row.amount : 0,
    })),
    ...(vat > 0 ? [{ account_number: '2641', debit_amount: vat, credit_amount: 0 }] : []),
    { account_number: '2893', debit_amount: 0, credit_amount: amount },
  ]
}

describe('receiptRowsByRate: an utlägg opens with a cost row per moms sats', () => {
  it('gives one row per sats, the read lines summed, in the order the satser come', () => {
    expect(receiptRowsByRate(MIXED, { amount: 206, vat: 26, currency: 'SEK' }, REGISTERED)).toEqual([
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
    expect(receiptRowsByRate(oneRate, { amount: 125, vat: 25, currency: 'SEK' }, REGISTERED)).toBeNull()
  })

  it('gives nothing once Belopp or Moms no longer fit the receipt (the person changed them)', () => {
    expect(receiptRowsByRate(MIXED, { amount: 250, vat: 26, currency: 'SEK' }, REGISTERED)).toBeNull()
    expect(receiptRowsByRate(MIXED, { amount: 206, vat: 40, currency: 'SEK' }, REGISTERED)).toBeNull()
    expect(receiptRowsByRate(MIXED, { amount: 206, vat: 0, currency: 'SEK' }, REGISTERED)).toBeNull()
  })

  it('gives nothing for a company that is not momsregistrerad, another currency, or no reading', () => {
    const claim = { amount: 206, vat: 26, currency: 'SEK' }
    expect(receiptRowsByRate(MIXED, claim, { vatRegistered: false })).toBeNull()
    expect(receiptRowsByRate(MIXED, { ...claim, currency: 'EUR' }, REGISTERED)).toBeNull()
    expect(receiptRowsByRate(null, claim, REGISTERED)).toBeNull()
    expect(receiptRowsByRate({ totals: { total: 206, vatAmount: 26 } }, claim, REGISTERED)).toBeNull()
  })

  it('compares the currency without case, and reads a reading without one as SEK', () => {
    const noCurrency: ReceiptReading = { ...MIXED, invoice: null }
    expect(receiptRowsByRate(noCurrency, { amount: 206, vat: 26, currency: 'sek' }, REGISTERED)).toHaveLength(2)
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
    expect(receiptRowsByRate(rounded, { amount: 120, vat: 21.12, currency: 'SEK' }, REGISTERED)).toEqual([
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
    const rows = receiptRowsByRate(perLine, { amount: 10.99, vat: 0.69, currency: 'SEK' }, REGISTERED)
    expect(rows).toEqual([
      { vat_rate: 0.25, net: 0.3 },
      { vat_rate: 0.06, net: 10 },
    ])
    // A moms further off than one öre per two lines is not the receipt's.
    expect(receiptRowsByRate(perLine, { amount: 11.03, vat: 0.73, currency: 'SEK' }, REGISTERED)).toBeNull()
  })

  it('keeps a refund line at its own sats, negative (pant back on the receipt)', () => {
    const pant = receipt(
      [
        ['Läsk', 100, 6],
        ['Pant retur', -2, 0],
      ],
      { vat: 6, total: 104 },
    )
    expect(receiptRowsByRate(pant, { amount: 104, vat: 6, currency: 'SEK' }, REGISTERED)).toEqual([
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0, net: -2 },
    ])
  })
})

describe('receiptCostRows: the claim cost rows from the rows per sats', () => {
  it('puts each sats on the account picked for it, and the verifikat balances', () => {
    const rates = receiptRowsByRate(MIXED, { amount: 206, vat: 26, currency: 'SEK' }, REGISTERED)!
    const accounts: Record<number, string> = { 0.06: '7690', 0.25: '5460' }
    const cost = receiptCostRows(rates, (rate) => accounts[rate], { amount: 206, vat: 26 })
    expect(cost).toEqual([
      { account: '7690', amount: 100 },
      { account: '5460', amount: 80 },
    ])
    expect(lineBalance(verifikat(cost, 26, 206)).difference).toBe(0)
  })

  it('books satser on the same account in one row: with one account it is the single cost row', () => {
    const rates = receiptRowsByRate(MIXED, { amount: 206, vat: 26, currency: 'SEK' }, REGISTERED)!
    expect(receiptCostRows(rates, () => '5410', { amount: 206, vat: 26 })).toEqual([
      { account: '5410', amount: 180 },
    ])
  })

  it('puts the öresavrundning on the largest row, so the rows come to Belopp less Moms to the öre', () => {
    const rates = [
      { vat_rate: 0.25, net: 80 },
      { vat_rate: 0.06, net: 18.7 },
    ]
    const cost = receiptCostRows(rates, (rate) => (rate === 0.25 ? '5410' : '5460'), { amount: 120, vat: 21.12 })
    expect(cost).toEqual([
      { account: '5410', amount: 80.18 },
      { account: '5460', amount: 18.7 },
    ])
    expect(sumOre(cost.map((row) => row.amount))).toBe(98.88)
    expect(lineBalance(verifikat(cost, 21.12, 120)).difference).toBe(0)
  })

  it('books a negative sats as a credit on its account, or nets it on a shared one', () => {
    const rates = [
      { vat_rate: 0.06, net: 100 },
      { vat_rate: 0, net: -2 },
    ]
    const apart = receiptCostRows(rates, (rate) => (rate === 0 ? '5990' : '7690'), { amount: 104, vat: 6 })
    expect(apart).toEqual([
      { account: '7690', amount: 100 },
      { account: '5990', amount: -2 },
    ])
    expect(lineBalance(verifikat(apart, 6, 104)).difference).toBe(0)
    expect(receiptCostRows(rates, () => '7690', { amount: 104, vat: 6 })).toEqual([{ account: '7690', amount: 98 }])
  })

  it('leaves out a row that nets to zero', () => {
    const rates = [
      { vat_rate: 0.25, net: 50 },
      { vat_rate: 0, net: -50 },
      { vat_rate: 0.06, net: 10 },
    ]
    expect(receiptCostRows(rates, (rate) => (rate === 0.06 ? '7690' : '5410'), { amount: 23.1, vat: 13.1 })).toEqual([
      { account: '7690', amount: 10 },
    ])
  })
})

describe('primaryCostAccount: the account the claim is stored under', () => {
  it('is the largest cost row in classes 4-8', () => {
    expect(
      primaryCostAccount(
        [
          { account: '5460', amount: 80 },
          { account: '7690', amount: 100 },
        ],
        '5410',
      ),
    ).toBe('7690')
  })

  it('falls back when no row is a result account with a debit', () => {
    expect(primaryCostAccount([{ account: '1220', amount: 900 }], '5410')).toBe('5410')
    expect(primaryCostAccount([{ account: '5990', amount: -2 }], '5410')).toBe('5410')
    expect(primaryCostAccount([], '5410')).toBe('5410')
  })
})
