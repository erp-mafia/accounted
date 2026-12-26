import { describe, expect, it } from 'vitest'
import { makeSupplierInvoice } from '@/tests/helpers'
import { sumOre } from '@/lib/money'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import type { SupplierInvoice, SupplierInvoiceItem } from '@/types'
import { supplierInvoiceRegistrationDate } from '../booking-mode'
import { buildSupplierInvoiceCashLines, buildSupplierInvoicePrivatelyPaidLines } from '../supplier-invoice-entries'
import {
  ForeignRegistrationVatDataError,
  foreignRegistrationVat,
  supplierInvoiceRegistrationLines,
  supplierInvoiceRowLines,
} from '../supplier-invoice-registration-lines'

// A purchase reported under the company's VAT registration in another country
// (here the Netherlands: 2681 owed as buyer, 2682 deducted). Every figure is
// worked out by hand at 11.4523 kr per euro.

const DESC = 'Leverantörsfaktura INV-1 (ankomstnr 7)'

function row(over: Partial<SupplierInvoiceItem> = {}): SupplierInvoiceItem {
  return {
    id: 'row-1',
    supplier_invoice_id: 'si-1',
    sort_order: 0,
    description: 'Goods',
    quantity: 1,
    unit: 'st',
    unit_price: 1000,
    line_total: 1000,
    account_number: '4010',
    vat_code: null,
    vat_rate: 0,
    vat_amount: 0,
    reverse_charge_rate: null,
    created_at: '2026-01-01T00:00:00Z',
    ...over,
  }
}

function invoice(purchase: RegistrationPurchase, over: Partial<SupplierInvoice> = {}): SupplierInvoice {
  return makeSupplierInvoice({
    currency: 'EUR',
    exchange_rate: 11.4523,
    subtotal: 1000,
    vat_amount: 0,
    total: 1000,
    reverse_charge: false,
    vat_treatment: 'foreign_registration',
    vat_registration_id: 'reg-nl',
    registration_purchase: purchase,
    ...over,
  })
}

const charged = (over: Partial<SupplierInvoiceItem> = {}) =>
  row({ vat_rate: 0.21, vat_amount: 210, vat_account: '2682', ...over })
const assessed = (over: Partial<SupplierInvoiceItem> = {}) =>
  row({ reverse_charge_rate: 0.21, vat_account: '2682', self_assessed_vat_account: '2681', ...over })

type Line = { account_number: string; debit_amount: number; credit_amount: number }
const amounts = (lines: Line[]) => lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
const registered = (header: SupplierInvoice, items: SupplierInvoiceItem[], supplierType = 'eu_business') =>
  supplierInvoiceRegistrationLines(header, items, supplierType, DESC, undefined)
const balance = (lines: Line[]) =>
  Math.round(lines.reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0) * 100)

describe('a purchase under a VAT registration in another country', () => {
  it('books VAT the supplier charged on the registration input VAT account', () => {
    const lines = registered(invoice('local_vat', { vat_amount: 210, total: 1210 }), [charged()])
    expect(amounts(lines)).toEqual([
      ['4010', 11452.3, 0],
      ['2682', 2404.98, 0],
      ['2440', 0, 13857.28],
    ])
    // The foreign currency label sits on the debt alone, never on a VAT or cost line.
    expect(lines.map((l) => [l.account_number, l.amount_in_currency])).toEqual([
      ['4010', undefined], ['2682', undefined], ['2440', 1210],
    ])
    expect(lines[1]!.line_description).toBe(`Ingående moms i annat land 21 % ${DESC}`)
  })

  it.each(['eu_acquisition', 'local_reverse_charge', 'import'] as const)(
    'owes and deducts the VAT itself on %s, and the debt is the net',
    (purchase) => {
      const lines = registered(invoice(purchase), [assessed()])
      expect(amounts(lines)).toEqual([
        ['4010', 11452.3, 0],
        ['2682', 2404.98, 0],
        ['2681', 0, 2404.98],
        ['2440', 0, 11452.3],
      ])
    },
  )

  it('books nothing on an account of the Swedish return, whatever the supplier is', () => {
    for (const supplierType of ['swedish_business', 'eu_business', 'non_eu_business']) {
      const lines = [
        ...registered(invoice('local_vat', { vat_amount: 210, total: 1210 }), [charged()], supplierType),
        ...registered(invoice('eu_acquisition'), [assessed()], supplierType),
      ]
      expect(lines.filter((l) => /^(26[0-4]|44|45)/.test(l.account_number))).toEqual([])
    }
  })

  it('books VAT alone: import VAT the forwarder paid to Customs', () => {
    const lines = registered(
      invoice('local_vat', { currency: 'SEK', exchange_rate: null, subtotal: 0, vat_amount: 4300.5, total: 4300.5 }),
      [charged({ line_total: 0, unit_price: 0, vat_amount: 4300.5 })],
    )
    expect(amounts(lines)).toEqual([['2682', 4300.5, 0], ['2440', 0, 4300.5]])
  })

  it('keeps a VAT amount that is not the rate times the net', () => {
    // Half the 210 is deductible: the other 105 is in the row's cost already.
    const lines = registered(
      invoice('local_vat', { currency: 'SEK', exchange_rate: null, subtotal: 1105, vat_amount: 105, total: 1210 }),
      [charged({ line_total: 1105, vat_amount: 105 })],
    )
    expect(amounts(lines)).toEqual([['4010', 1105, 0], ['2682', 105, 0], ['2440', 0, 1210]])
  })

  it('sums each rate on its own line, and takes a discount row off its own rate', () => {
    // 1 000 at 21 % = 210, a discount of 100 at 21 % = -21, 500 at 9 % = 45.
    const lines = registered(
      invoice('local_vat', { currency: 'SEK', exchange_rate: null, subtotal: 1400, vat_amount: 234, total: 1634 }),
      [
        charged(),
        charged({ id: 'row-2', line_total: -100, vat_amount: -21 }),
        charged({ id: 'row-3', account_number: '4020', line_total: 500, vat_rate: 0.09, vat_amount: 45 }),
      ],
    )
    expect(amounts(lines)).toEqual([
      ['4010', 900, 0],
      ['4020', 500, 0],
      ['2682', 189, 0],
      ['2682', 45, 0],
      ['2440', 0, 1634],
    ])
  })

  it('assesses a rate with a decimal: 5.5 % is 0.055 on the row', () => {
    const lines = registered(
      invoice('eu_acquisition', { currency: 'SEK', exchange_rate: null }),
      [assessed({ reverse_charge_rate: 0.055 })],
    )
    expect(amounts(lines)).toEqual([['4010', 1000, 0], ['2682', 55, 0], ['2681', 0, 55], ['2440', 0, 1000]])
    expect(lines[1]!.line_description).toBe('Ingående moms i annat land 5,5 %, omvänd')
  })

  it('splits self-assessed VAT that is deducted only in part: the rest is cost', () => {
    // 1 000 at 21 % = 210 owed; 25 % deducted = 52.50; 157.50 on the cost account.
    const lines = registered(
      invoice('local_reverse_charge', { currency: 'SEK', exchange_rate: null }),
      [assessed({ reverse_charge_deduction_share: 0.25 })],
    )
    expect(amounts(lines)).toEqual([
      ['4010', 1157.5, 0],
      ['2682', 52.5, 0],
      ['2681', 0, 210],
      ['2440', 0, 1000],
    ])
  })

  it('deducts nothing at a share of 0, and keeps the rounding row out of the VAT', () => {
    const lines = registered(
      invoice('import', { currency: 'SEK', exchange_rate: null, subtotal: 1000.4, total: 1000.4 }),
      [
        assessed({ reverse_charge_deduction_share: 0 }),
        row({ id: 'row-2', account_number: '3740', line_total: 0.4, unit_price: 0.4 }),
      ],
    )
    expect(amounts(lines)).toEqual([
      ['4010', 1210, 0],
      ['3740', 0.4, 0],
      ['2681', 0, 210],
      ['2440', 0, 1000.4],
    ])
  })

  it('turns every line around for a purchase below zero', () => {
    const positive = registered(invoice('eu_acquisition'), [assessed({ line_total: 1000 })])
    const negative = registered(invoice('eu_acquisition', { subtotal: -1000, total: -1000 }), [assessed({ line_total: -1000 })])
    expect(amounts(negative)).toEqual(positive.map((l) => [l.account_number, l.credit_amount, l.debit_amount]))
  })

  it('books the same VAT when the invoice is booked at its payment', () => {
    const local = buildSupplierInvoiceCashLines(
      invoice('local_vat', { vat_amount: 210, total: 1210 }), [charged()], 'eu_business', { paymentAccount: '1930' },
    )
    expect(amounts(local.lines)).toEqual([['4010', 11452.3, 0], ['2682', 2404.98, 0], ['1930', 0, 13857.28]])
    const acquisition = buildSupplierInvoiceCashLines(
      invoice('eu_acquisition'), [assessed()], 'eu_business', { paymentAccount: '1930' },
    )
    expect(amounts(acquisition.lines)).toEqual([
      ['4010', 11452.3, 0], ['2682', 2404.98, 0], ['2681', 0, 2404.98], ['1930', 0, 11452.3],
    ])
  })

  it('books the same VAT in the invoice currency when a person paid', () => {
    expect(amounts(buildSupplierInvoicePrivatelyPaidLines(
      invoice('local_vat', { vat_amount: 210, total: 1210 }), [charged()], '2893', DESC, { supplierType: 'eu_business' },
    ))).toEqual([['4010', 1000, 0], ['2682', 210, 0], ['2893', 0, 1210]])
    expect(amounts(buildSupplierInvoicePrivatelyPaidLines(
      invoice('local_reverse_charge'), [assessed({ reverse_charge_deduction_share: 0.5 })], '2893', DESC, { supplierType: 'eu_business' },
    ))).toEqual([['4010', 1105, 0], ['2682', 105, 0], ['2681', 0, 210], ['2893', 0, 1000]])
  })

  it('balances to the öre over many rows at an awkward rate', () => {
    const items = Array.from({ length: 23 }, (_, i) =>
      assessed({ id: `row-${i}`, sort_order: i, line_total: 13.37 + i * 7.11, reverse_charge_rate: i % 3 ? 0.21 : 0.09 }))
    const total = sumOre(items.map((i) => i.line_total))
    const lines = registered(invoice('eu_acquisition', { subtotal: total, total, exchange_rate: 11.37895 }), items)
    expect(balance(lines)).toBe(0)
    expect(balance(lines.filter((l) => /^268/.test(l.account_number)))).toBe(0)
  })
})

describe('a purchase whose VAT data is not complete is never booked elsewhere', () => {
  it.each([
    ['no kind of purchase', invoice('local_vat', { registration_purchase: null }), charged()],
    ['no account for charged VAT', invoice('local_vat'), charged({ vat_account: null })],
    ['no account for owed VAT', invoice('import'), assessed({ self_assessed_vat_account: undefined })],
    ['no account for deducted VAT', invoice('import'), assessed({ vat_account: undefined })],
    ['no rate', invoice('import'), assessed({ reverse_charge_rate: null })],
  ])('%s', (_, header, item) => {
    expect(() => supplierInvoiceRowLines(header, [item], 'eu_business', DESC, undefined)).toThrow(ForeignRegistrationVatDataError)
  })

  it('needs a rate for a foreign currency like every other line', () => {
    expect(() => foreignRegistrationVat(invoice('local_vat'), [charged()], null, DESC)).toThrow(/EUR/)
  })
})

describe('the date an acquisition in another country is booked', () => {
  const dated = (purchase: RegistrationPurchase) =>
    supplierInvoiceRegistrationDate(
      { invoice_date: '2026-11-30', delivery_date: '2026-09-04', registration_purchase: purchase }, 'eu_business')

  it('is no later than the 15th of the month after the delivery', () => {
    expect(dated('eu_acquisition')).toBe('2026-10-15')
  })

  it('is the invoice date for every other purchase', () => {
    expect(dated('local_vat')).toBe('2026-11-30')
    expect(dated('import')).toBe('2026-11-30')
  })
})
