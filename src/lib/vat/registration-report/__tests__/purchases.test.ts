import { describe, expect, it } from 'vitest'
import { bookLimitedDeduction, type LimitedDeductionRow } from '@/lib/supplier-invoices/limited-deduction'
import { purchaseDocument, type PurchaseInvoice } from '../purchases'

type Item = PurchaseInvoice['items'][number]
const item = (over: Partial<Item> = {}): Item =>
  ({ account_number: '4010', line_total: 100, vat_rate: 0.21, vat_amount: 21, reverse_charge_rate: null, reverse_charge_deduction_share: null, ...over })
const bought = (items: Item[], over: Partial<PurchaseInvoice> = {}): PurchaseInvoice => ({
  id: 's', invoice_date: '2026-08-10', delivery_date: null, credited_invoice_id: null, is_credit_note: false,
  currency: 'EUR', exchange_rate: '11.5', total: '121.00', registration_purchase: 'local_vat', items, ...over,
})
const rows = (...items: Item[]) => purchaseDocument([bought(items)])!.rows

describe('what the supplier invoices behind a verifikat say', () => {
  it('is their kind, currency and rate, and each row in the rate a registration writes', () => {
    expect(purchaseDocument([])).toBeNull()
    expect(purchaseDocument([bought([item(), item({ account_number: '1220', vat_rate: 0.055, vat_amount: 5.5 })])])).toEqual({
      purchase: 'local_vat', is_credit_note: false, currency: 'EUR', exchange_rate: 11.5, total: 121,
      rows: [
        { net: 100, vat: 21, rate: 21, deduction_share: null, fixed_asset: false },
        { net: 100, vat: 5.5, rate: 5.5, deduction_share: null, fixed_asset: true },
      ],
    })
    expect(purchaseDocument([bought([item()], { currency: 'SEK', exchange_rate: 1 })])).toMatchObject({ currency: 'SEK', exchange_rate: null })
  })

  it('is nothing for two that differ in kind, sign, currency or rate', () => {
    const one = bought([item()])
    const both = purchaseDocument([one, bought([item()], { id: 't' })])!
    expect([both.rows.length, both.total]).toEqual([2, 242])
    for (const other of [{ registration_purchase: 'local_reverse_charge' }, { is_credit_note: true }, { currency: 'USD' }, { exchange_rate: 11.6 }] as const) {
      expect(purchaseDocument([one, bought([item()], other)])).toBeNull()
    }
  })

  // The supplier charged 100 and 21: what is not deducted was booked as the row's cost.
  it.each([
    [100, 0.21, 0.5],
    [999.99, 0.09, 0.25],
  ])('is the supplier’s own amount where the VAT was deducted in part: %d at %d, share %d', (amount, vat_rate, vat_deduction_share) => {
    const { items: [booked] } = bookLimitedDeduction<LimitedDeductionRow>([{ amount, vat_rate, vat_deduction_share }], true)
    expect(booked!.amount).toBeGreaterThan(amount)
    const [row] = rows(item({ line_total: booked!.amount, vat_rate: booked!.vat_rate, vat_amount: booked!.vat_amount }))
    expect(row!.net).toBeCloseTo(amount, 2)
    expect(row!.vat).toBe(booked!.vat_amount)
  })

  it('is the same on a row that takes a purchase back', () => {
    expect(rows(item({ line_total: -110.5, vat_amount: -10.5 }))).toMatchObject([{ net: -100, vat: -10.5 }])
  })

  it('is the amount as it stands where the VAT is the rate’s, rounded or not, or the company’s own', () => {
    expect(rows(item({ vat_amount: 20.4 }), item({ vat_amount: 22.5 }), item({ vat_amount: 0, vat_rate: 0 }), item({ line_total: 0, vat_amount: 210 })).map((row) => row.net))
      .toEqual([100, 100, 100, 0])
    expect(rows(item({ vat_amount: 0, vat_rate: 0, reverse_charge_rate: 0.21, reverse_charge_deduction_share: 0.5 })))
      .toMatchObject([{ net: 100, vat: 0, rate: 21, deduction_share: 0.5 }])
  })
})
