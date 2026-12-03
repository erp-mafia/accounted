import { describe, it, expect } from 'vitest'
import { buildVatBreakdown, mapPurchaseToWebshopRows } from '../lib/order-sync'
import { buildOrderBooking } from '@/lib/webshop-orders/booking-lines'
import type { WebshopOrder } from '@/types'
import type { ZettlePurchase } from '../types'

/**
 * A purchase whose groupedVatAmounts does not give the VAT per rate: the
 * per-rate split comes from the product rows (vatPercentage and
 * rowTaxableAmount), checked against the purchase's vatAmount.
 */

// A sale with three rows at 25 % and one at 6 %.
// Gross 4 251,30 kr, of which 670,83 kr VAT (600,00 at 25 %, 70,83 at 6 %).
function mixedSale(overrides: Partial<ZettlePurchase> = {}): ZettlePurchase {
  return {
    purchaseUUID1: '33333333-3333-3333-3333-333333333333',
    globalPurchaseNumber: 150,
    amount: 425130,
    vatAmount: 67083,
    currency: 'SEK',
    country: 'SE',
    created: '2026-11-16T10:00:00.000+0000',
    refund: false,
    products: [
      { quantity: '1', type: 'PRODUCT', name: 'Book', vatPercentage: 6, rowTaxableAmount: 118047 },
      { quantity: '1', type: 'PRODUCT', name: 'Service', vatPercentage: 25, rowTaxableAmount: 200000 },
      { quantity: '1', type: 'PRODUCT', name: 'Mug', vatPercentage: 25, rowTaxableAmount: 20000 },
      { quantity: '1', type: 'PRODUCT', name: 'Plate', vatPercentage: 25, rowTaxableAmount: 20000 },
    ],
    payments: [{ type: 'IZETTLE_CARD', uuid: 'pay-150', amount: 425130 }],
    ...overrides,
  }
}

const SPLIT = [
  { rate: 25, net: 2400, tax: 600 },
  { rate: 6, net: 1180.47, tax: 70.83 },
]

function asOrder(purchase: ZettlePurchase): WebshopOrder {
  const [row] = mapPurchaseToWebshopRows({ id: 'conn-1', organization_name: 'Butiken' }, 'org-1', purchase)
  return { ...row, total_sek: null, exchange_rate: null } as unknown as WebshopOrder
}

describe('zettle VAT per rate from the product rows', () => {
  it('splits a mixed-rate sale without groupedVatAmounts per rate', () => {
    expect(buildVatBreakdown(mixedSale())).toEqual(SPLIT)
  })

  describe('a mixed-rate sale whose 25 % row drifts an öre', () => {
    // 33,37 kr at 25 % (Zettle net 26,70, VAT 6,67; 25 % of 26,70 is 6,675)
    // and 10,60 kr at 6 %: gross 43,97 kr, of which 7,27 kr VAT.
    const drifting = (groupedVatAmounts?: Record<string, number>) =>
      mixedSale({
        amount: 4397,
        vatAmount: 727,
        products: [
          { quantity: '1', type: 'PRODUCT', name: 'Bun', vatPercentage: 25, rowTaxableAmount: 2670 },
          { quantity: '1', type: 'PRODUCT', name: 'Book', vatPercentage: 6, rowTaxableAmount: 1000 },
        ],
        groupedVatAmounts,
      })
    const charged = [
      { rate: 25, net: 26.7, tax: 6.67 },
      { rate: 6, net: 10, tax: 0.6 },
    ]

    it('takes the VAT Zettle charged when groupedVatAmounts holds the gross per rate, as in Zettle\'s own examples', () => {
      expect(buildVatBreakdown(drifting({ '25.0': 3337, '6.0': 1060 }))).toEqual(charged)
    })

    it('keeps reading groupedVatAmounts as the VAT when it adds up to vatAmount', () => {
      expect(buildVatBreakdown(drifting({ '25.0': 667, '6.0': 60 }))).toEqual(charged)
    })

    it('falls back to the VAT on each row\'s net without the map', () => {
      expect(buildVatBreakdown(drifting())).toEqual([
        { rate: 25, net: 26.7, tax: 6.68 },
        { rate: 6, net: 10, tax: 0.6 },
      ])
    })
  })

  it('splits a gross-per-rate map without drift the same as the rows', () => {
    expect(buildVatBreakdown(mixedSale({ groupedVatAmounts: { '25.0': 300000, '6.0': 125130 } }))).toEqual(SPLIT)
  })

  it('does not book a VAT-bearing sale as momsfri on an empty groupedVatAmounts', () => {
    expect(buildVatBreakdown(mixedSale({ groupedVatAmounts: {} }))).toEqual(SPLIT)
  })

  it('books the sale per rate: 3001/2611 and 3003/2631, balanced, not one inferred rate', () => {
    // 600 kr at 25 % and 1 300,47 kr at 6 %: the tax/net ratio is 12,0 %,
    // which the no-split fallback would book as 12 % on 3002/2621.
    const order = asOrder(
      mixedSale({
        amount: 212850,
        vatAmount: 22803,
        products: [
          { quantity: '1', type: 'PRODUCT', name: 'Service', vatPercentage: 25, rowTaxableAmount: 60000 },
          { quantity: '1', type: 'PRODUCT', name: 'Book', vatPercentage: 6, rowTaxableAmount: 130047 },
        ],
      }),
    )
    expect(order.vat_breakdown).toEqual([
      { rate: 25, net: 600, tax: 150 },
      { rate: 6, net: 1300.47, tax: 78.03 },
    ])
    const { lines, gap } = buildOrderBooking({ order, settings: null })
    expect(gap).toBeNull()
    const credit = (account: string) => lines.find((l) => l.account_number === account)?.credit_amount
    expect(credit('3001')).toBe(600)
    expect(credit('2611')).toBe(150)
    expect(credit('3003')).toBe(1300.47)
    expect(credit('2631')).toBe(78.03)
    expect(lines.some((l) => l.account_number === '3002' || l.account_number === '2621')).toBe(false)
    const debit = lines.reduce((s, l) => s + (l.debit_amount || 0), 0)
    const creditSum = lines.reduce((s, l) => s + (l.credit_amount || 0), 0)
    expect(Math.round(debit * 100)).toBe(212850)
    expect(Math.round(creditSum * 100)).toBe(212850)
  })

  it('takes Zettle\'s own VAT for a single rate when the row\'s re-derived VAT drifts an öre', () => {
    // 33,37 kr at 25 %: Zettle net 26,70 and VAT 6,67; 25 % of 26,70 is 6,675.
    const drifted = mixedSale({
      amount: 3337,
      vatAmount: 667,
      products: [{ quantity: '1', type: 'PRODUCT', name: 'Bulle', vatPercentage: 25, rowTaxableAmount: 2670 }],
    })
    expect(buildVatBreakdown(drifted)).toEqual([{ rate: 25, net: 26.7, tax: 6.67 }])
  })

  it('stores a refund\'s split as magnitudes, which the booking reverses', () => {
    const [row] = mapPurchaseToWebshopRows(
      { id: 'conn-1', organization_name: 'Butiken' },
      'org-1',
      mixedSale({
        purchaseUUID1: '44444444-4444-4444-4444-444444444444',
        refund: true,
        amount: -425130,
        vatAmount: -67083,
        refundsPurchaseUUID1: '33333333-3333-3333-3333-333333333333',
        products: mixedSale().products!.map((p) => ({
          ...p,
          quantity: '-1',
          rowTaxableAmount: -(p.rowTaxableAmount as number),
        })),
        groupedVatAmounts: { '25.0': -300000, '6.0': -125130 },
      }),
    )
    expect(row.vat_breakdown).toEqual(SPLIT)
    const order = { ...row, total_sek: null, exchange_rate: null } as unknown as WebshopOrder
    const { lines, gap } = buildOrderBooking({ order, settings: null })
    expect(gap).toBeNull()
    const debit = (account: string) => lines.find((l) => l.account_number === account)?.debit_amount
    expect(debit('3001')).toBe(2400)
    expect(debit('2611')).toBe(600)
    expect(debit('3003')).toBe(1180.47)
    expect(debit('2631')).toBe(70.83)
    expect(lines.filter((l) => (l.credit_amount || 0) > 0)).toEqual([
      expect.objectContaining({ credit_amount: 4251.3 }),
    ])
  })

  it('signs a refund\'s VAT like its total also when the purchase has no vatAmount', () => {
    const refundRow = (vatAmount: number | undefined) =>
      mapPurchaseToWebshopRows(
        { id: 'conn-1', organization_name: 'Butiken' },
        'org-1',
        mixedSale({
          purchaseUUID1: '44444444-4444-4444-4444-444444444444',
          refund: true,
          amount: -425130,
          vatAmount,
          refundsPurchaseUUID1: '33333333-3333-3333-3333-333333333333',
          products: mixedSale().products!.map((p) => ({
            ...p,
            quantity: '-1',
            rowTaxableAmount: -(p.rowTaxableAmount as number),
          })),
        }),
      )[0]
    const withoutVatAmount = refundRow(undefined)
    expect(withoutVatAmount.vat_breakdown).toEqual(SPLIT)
    expect(withoutVatAmount.total).toBe(-4251.3)
    expect(withoutVatAmount.total_tax).toBe(-670.83)
    // The same refund read from Zettle's own vatAmount stores the same VAT.
    expect(refundRow(-67083).total_tax).toBe(withoutVatAmount.total_tax)
  })

  it('gives no split when a row names no rate', () => {
    // The rows make up the gross only if the unnamed row is VAT-free: a guess.
    const purchase = mixedSale({
      amount: 300000,
      vatAmount: 50000,
      products: [
        { quantity: '1', type: 'PRODUCT', name: 'Service', vatPercentage: 25, rowTaxableAmount: 200000 },
        { quantity: '1', type: 'PRODUCT', name: 'Deposit', vatPercentage: null, rowTaxableAmount: 50000 },
      ],
    })
    expect(buildVatBreakdown(purchase)).toEqual([])
  })

  it('gives no split when the rows\' VAT is not the purchase\'s VAT', () => {
    expect(buildVatBreakdown(mixedSale({ vatAmount: 80000 }))).toEqual([])
  })

  it('does not widen the öre tolerance for rows that were not sold (quantity 0)', () => {
    // Two sold rows allow 2,5 öre; the rows' VAT is 4 öre off vatAmount.
    // Three zero-quantity rows must not stretch that to 5,5 öre.
    const unsold = { quantity: '0', type: 'PRODUCT', name: 'Void', vatPercentage: 25, rowTaxableAmount: 0 }
    const purchase = mixedSale({
      amount: 4397,
      vatAmount: 732,
      products: [
        { quantity: '1', type: 'PRODUCT', name: 'Bun', vatPercentage: 25, rowTaxableAmount: 2670 },
        { quantity: '1', type: 'PRODUCT', name: 'Book', vatPercentage: 6, rowTaxableAmount: 1000 },
        unsold,
        unsold,
        unsold,
      ],
    })
    expect(buildVatBreakdown(purchase)).toEqual([])
  })

  it('gives no split when the rows do not make up the gross', () => {
    // A returned 6 % item inside a 25 % sale: 250,00 kr less 10,60 kr.
    const purchase = mixedSale({
      amount: 23940,
      vatAmount: 4940,
      products: [
        { quantity: '1', type: 'PRODUCT', name: 'Service', vatPercentage: 25, rowTaxableAmount: 20000 },
        { quantity: '-1', type: 'PRODUCT', name: 'Returned book', vatPercentage: 6, rowTaxableAmount: -1000 },
      ],
    })
    expect(buildVatBreakdown(purchase)).toEqual([])
  })
})
