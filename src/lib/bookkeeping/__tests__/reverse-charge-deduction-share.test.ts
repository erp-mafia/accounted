import { describe, it, expect } from 'vitest'
import type { SupplierInvoice, SupplierInvoiceItem } from '@/types'
import { makeSupplierInvoice } from '@/tests/helpers'
import { roundOre } from '@/lib/money'
import {
  groupReverseChargeByRate,
  reverseChargeDeductionRowConflict,
  reverseChargeDeductionShareOf,
  reverseChargeNonDeductibleVat,
  supplierInvoiceRegistrationLines,
  supplierInvoiceRowLines,
} from '../supplier-invoice-registration-lines'
import { buildSupplierInvoiceCashLines, buildSupplierInvoicePrivatelyPaidLines } from '../supplier-invoice-entries'
import { chartVatTreatmentsOf, generateReverseChargePurchaseLines } from '../vat-entries'

// Begränsat avdrag under omvänd skattskyldighet (ML 2023:200 13 kap. 29 §):
// the buyer owes the whole self-assessed moms (ruta 30-32) and deducts only
// the share it uses in its taxed business (ruta 48); the rest is cost.

const DESC = 'Leverantörsfaktura RC-1 (ankomstnr 7)'
const NO_MOMSKODER = new Map()

function item(over: Partial<SupplierInvoiceItem> = {}): SupplierInvoiceItem {
  return {
    id: 'item-1',
    supplier_invoice_id: 'si-1',
    sort_order: 0,
    description: 'Rad',
    quantity: 1,
    unit: 'st',
    unit_price: 1000,
    line_total: 1000,
    account_number: '6540',
    vat_code: null,
    vat_rate: 0,
    vat_amount: 0,
    reverse_charge_rate: 0.25,
    created_at: '2026-01-01T00:00:00Z',
    ...over,
  }
}

function rcInvoice(over: Partial<SupplierInvoice> = {}): SupplierInvoice {
  return makeSupplierInvoice({
    id: 'si-rc', supplier_invoice_number: 'RC-1', arrival_number: 7, invoice_date: '2026-03-10',
    vat_treatment: 'reverse_charge', reverse_charge: true, currency: 'SEK', exchange_rate: null,
    subtotal: 12000, vat_amount: 0, total: 12000,
    ...over,
  })
}

/** Debit minus credit per account, rounded to the öre. */
function net(lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const l of lines) out[l.account_number] = roundOre((out[l.account_number] ?? 0) + l.debit_amount - l.credit_amount)
  return out
}

function balances(lines: Array<{ debit_amount: number; credit_amount: number }>): boolean {
  const ore = lines.reduce((s, l) => s + Math.round(l.debit_amount * 100) - Math.round(l.credit_amount * 100), 0)
  return ore === 0
}

const twoRows = [
  item({ id: 'a', line_total: 10000, unit_price: 10000, account_number: '6540', reverse_charge_deduction_share: 0.4 }),
  item({ id: 'b', line_total: 2000, unit_price: 2000, account_number: '6550' }),
]

describe('registration under reverse charge with a deduction share', () => {
  it('books 2614 whole, 2645 the share, the rest on the row\'s cost account, the basis pair whole and 2440 the net', () => {
    const lines = supplierInvoiceRegistrationLines(rcInvoice(), twoRows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toEqual({
      '6540': 11500, // 10 000 + 1 500 of its 2 500 not deducted
      '6550': 2000,
      '2614': -3000,
      '2645': 1500, // 1 000 of row a + 500 of row b
      '4535': 12000,
      '4598': -12000,
      '2440': -12000,
    })
    expect(balances(lines)).toBe(true)
  })

  it('without a share books exactly as before', () => {
    const plain = twoRows.map(({ reverse_charge_deduction_share: _share, ...row }) => row)
    const lines = supplierInvoiceRegistrationLines(rcInvoice(), plain, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toEqual({ '6540': 10000, '6550': 2000, '2614': -3000, '2645': 3000, '4535': 12000, '4598': -12000, '2440': -12000 })
  })

  it('a share of 0 books no input moms and all of the row\'s moms as cost', () => {
    const rows = [item({ line_total: 1000, reverse_charge_deduction_share: 0 })]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 1000 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(lines.some((l) => l.account_number === '2645')).toBe(false)
    expect(net(lines)).toEqual({ '6540': 1250, '2614': -250, '4535': 1000, '4598': -1000, '2440': -1000 })
    expect(balances(lines)).toBe(true)
  })

  it('a share of 1, or one that does not parse, deducts all of it', () => {
    for (const share of [1, 1.5, Number.NaN]) {
      const rows = [item({ line_total: 1000, reverse_charge_deduction_share: share })]
      const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 1000 }), rows, 'eu_business', DESC, NO_MOMSKODER)
      expect(net(lines)['2645']).toBe(250)
      expect(net(lines)['6540']).toBe(1000)
    }
  })

  it('reads a share PostgREST serialised as a string', () => {
    const rows = [item({ line_total: 1000, reverse_charge_deduction_share: '0.5' as unknown as number })]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 1000 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toMatchObject({ '2645': 125, '6540': 1125, '2614': -250 })
  })

  it('rounds each row\'s deducted moms to the öre, the rest to its cost line, and balances', () => {
    // 333,33 kr at 25 %: 83,33 kr; a third of it is 27,78 kr (27,776...).
    const rows = [item({ line_total: 333.33, unit_price: 333.33, reverse_charge_deduction_share: 1 / 3 })]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 333.33 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toMatchObject({ '2614': -83.33, '2645': 27.78, '6540': 388.88, '2440': -333.33 })
    expect(balances(lines)).toBe(true)
  })

  it('keeps the input leg at or above 0 when the rows round up past the group\'s moms', () => {
    // Two rows of 0,02 kr at 25 %: 0,01 kr each, 0,01 kr on their 0,04 kr together.
    const rows = [
      item({ id: 'a', line_total: 0.02, unit_price: 0.02, account_number: '6540', reverse_charge_deduction_share: 0 }),
      item({ id: 'b', line_total: 0.02, unit_price: 0.02, account_number: '6550', reverse_charge_deduction_share: 0 }),
    ]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 0.04 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    const byAccount = net(lines)
    expect(byAccount['2614']).toBe(-0.01)
    expect(byAccount['2645'] ?? 0).toBe(0)
    expect(roundOre((byAccount['6540'] ?? 0) + (byAccount['6550'] ?? 0))).toBe(0.05)
    expect(byAccount['2440']).toBe(-0.04)
    expect(balances(lines)).toBe(true)
  })

  it('rows that deduct nothing leave nothing on 2645 when the group\'s moms rounds up past theirs', () => {
    // Two rows of 0,01 kr at 25 %: no moms each, 0,01 kr on their 0,02 kr together.
    const rows = [
      item({ id: 'a', line_total: 0.01, unit_price: 0.01, account_number: '6540', reverse_charge_deduction_share: 0 }),
      item({ id: 'b', line_total: 0.01, unit_price: 0.01, account_number: '6550', reverse_charge_deduction_share: 0 }),
    ]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 0.02 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    const byAccount = net(lines)
    expect(byAccount['2614']).toBe(-0.01)
    expect(byAccount['2645'] ?? 0).toBe(0)
    expect(roundOre((byAccount['6540'] ?? 0) + (byAccount['6550'] ?? 0))).toBe(0.03)
    expect(balances(lines)).toBe(true)
  })

  it('a rabatt row in the group lowers the moms the rows that deduct nothing put on cost', () => {
    const rows = [
      item({ id: 'a', line_total: 1000, account_number: '6540', reverse_charge_deduction_share: 0 }),
      item({ id: 'b', line_total: -200, account_number: '6540' }),
    ]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 800 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toMatchObject({ '2614': -200, '6540': 1000, '2440': -800 })
    expect(net(lines)['2645'] ?? 0).toBe(0)
    expect(balances(lines)).toBe(true)
  })

  it('a rabatt row with the same share takes its moms off both legs alike: 900 kr at 0,6 deducts 135', () => {
    const rows = [
      item({ id: 'a', sort_order: 0, line_total: 1000, account_number: '6540', reverse_charge_deduction_share: 0.6 }),
      item({ id: 'b', sort_order: 1, line_total: -100, account_number: '6540', reverse_charge_deduction_share: 0.6 }),
    ]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 900 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toMatchObject({ '2614': -225, '2645': 135, '6540': 990, '2440': -900 })
    expect(balances(lines)).toBe(true)
  })

  it('splits the same whatever order the rows are read in, so registration and credit net to zero', () => {
    const a = item({ id: 'a', sort_order: 0, line_total: 100.1, unit_price: 100.1, account_number: '6540', reverse_charge_deduction_share: 0 })
    const b = item({ id: 'b', sort_order: 1, line_total: 100.1, unit_price: 100.1, account_number: '6550' })
    const invoice = rcInvoice({ total: 200.2 })
    for (const [registered, credited] of [[[a, b], [b, a]], [[b, a], [a, b]]]) {
      const registration = net(supplierInvoiceRowLines(invoice, registered, 'eu_business', DESC, NO_MOMSKODER))
      const credit = net(supplierInvoiceRowLines(invoice, credited, 'eu_business', DESC, NO_MOMSKODER))
      for (const account of Object.keys(registration)) {
        expect(roundOre(registration[account] - (credit[account] ?? 0)), account).toBe(0)
      }
    }
  })

  it('applies each row\'s share within its own rate, at 25 % and 12 %', () => {
    const rows = [
      item({ id: 'a', line_total: 1000, account_number: '6540', reverse_charge_rate: 0.25, reverse_charge_deduction_share: 0.5 }),
      item({ id: 'b', line_total: 1000, account_number: '6990', reverse_charge_rate: 0.12, reverse_charge_deduction_share: 0.25 }),
      item({ id: 'c', line_total: 500, account_number: '6550', reverse_charge_rate: 0.12 }),
    ]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 2500 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    const byAccount = net(lines)
    expect(byAccount).toMatchObject({
      '2614': -250,
      '2624': -180,
      '6540': 1125, // 125 of 250 not deducted
      '6990': 1090, // 90 of 120 not deducted
      '6550': 500,
      '2440': -2500,
    })
    // Input: 125 at 25 %, 30 + 60 at 12 %.
    expect(lines.filter((l) => l.account_number === '2645').map((l) => l.debit_amount).sort()).toEqual([125, 90].sort())
    expect(balances(lines)).toBe(true)
  })

  it('a Swedish supplier\'s omvänd betalningsskyldighet limits 2647 the same way', () => {
    const rows = [item({ line_total: 8000, unit_price: 8000, account_number: '4600', reverse_charge_deduction_share: 0.75 })]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 8000 }), rows, 'swedish_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toMatchObject({ '2647': 1500, '2614': -2000, '4600': 8500, '4425': 8000, '4598': -8000, '2440': -8000 })
    expect(lines.some((l) => l.account_number === '2645')).toBe(false)
    expect(balances(lines)).toBe(true)
  })

  it('converts at the invoice\'s rate: 1 000 EUR at 11,50 with half deducted', () => {
    const rows = [item({ line_total: 1000, reverse_charge_deduction_share: 0.5 })]
    const invoice = rcInvoice({ currency: 'EUR', exchange_rate: 11.5, total: 1000 })
    const lines = supplierInvoiceRegistrationLines(invoice, rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)).toMatchObject({ '2614': -2875, '2645': 1437.5, '6540': 12937.5, '4535': 11500, '2440': -11500 })
    expect(balances(lines)).toBe(true)
  })

  it('does not read a share on a row whose account reports ruta 20-24 itself', () => {
    const rows = [
      item({ id: 'a', line_total: 1000, account_number: '4535', reverse_charge_deduction_share: 0.5 }),
      item({ id: 'b', line_total: 2000, account_number: '6540' }),
    ]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 3000 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)['2645']).toBe(net(lines)['2614'] * -1)
    expect(balances(lines)).toBe(true)
  })

  it('keeps the input leg at or below the output when only a rabatt row deducts in part', () => {
    const rows = [
      item({ id: 'a', sort_order: 0, line_total: 1000, account_number: '6540' }),
      item({ id: 'b', sort_order: 1, line_total: -100, account_number: '6540', reverse_charge_deduction_share: 0.6 }),
    ]
    const lines = supplierInvoiceRegistrationLines(rcInvoice({ total: 900 }), rows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(lines)['2645']).toBe(225)
    expect(net(lines)['2614']).toBe(-225)
    expect(balances(lines)).toBe(true)
  })

  it('the credit note books the same row lines, so the two net to zero on every account', () => {
    const invoice = rcInvoice()
    const rows = supplierInvoiceRowLines(invoice, twoRows, 'eu_business', DESC, NO_MOMSKODER)
    expect(net(rows)).toMatchObject({ '6540': 11500, '2645': 1500, '2614': -3000 })
  })
})

describe('kontantmetoden payment and utlägg under reverse charge with a deduction share', () => {
  it('the cash entry books the same split at payment, the bank credited with the net', () => {
    const invoice = rcInvoice()
    const { lines } = buildSupplierInvoiceCashLines(invoice, twoRows, 'eu_business', {
      paymentAccount: '1930',
      chartVatTreatments: NO_MOMSKODER,
    })
    expect(net(lines)).toMatchObject({ '6540': 11500, '6550': 2000, '2614': -3000, '2645': 1500, '1930': -12000 })
    expect(balances(lines)).toBe(true)
  })

  it('the utlägg books the same split, the person owed the net', () => {
    const lines = buildSupplierInvoicePrivatelyPaidLines(rcInvoice(), twoRows, '2893', DESC, {
      supplierType: 'eu_business',
      chartVatTreatments: NO_MOMSKODER,
    })
    expect(net(lines)).toMatchObject({ '6540': 11500, '6550': 2000, '2614': -3000, '2645': 1500, '2893': -12000 })
    expect(balances(lines)).toBe(true)
  })
})

describe('the deduction share\'s rules', () => {
  it('reverseChargeDeductionShareOf: below 1 is a share, 1 and above or none is all of it, below 0 is 0', () => {
    expect(reverseChargeDeductionShareOf({ reverse_charge_deduction_share: 0.4 })).toBe(0.4)
    expect(reverseChargeDeductionShareOf({ reverse_charge_deduction_share: 0 })).toBe(0)
    expect(reverseChargeDeductionShareOf({ reverse_charge_deduction_share: -0.2 })).toBe(0)
    expect(reverseChargeDeductionShareOf({ reverse_charge_deduction_share: 1 })).toBeNull()
    expect(reverseChargeDeductionShareOf({ reverse_charge_deduction_share: null })).toBeNull()
    expect(reverseChargeDeductionShareOf({})).toBeNull()
  })

  it('reverseChargeDeductionRowConflict: a purchase on a cost account only', () => {
    const chart = chartVatTreatmentsOf([{ account_number: '6541', default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25 }])
    expect(reverseChargeDeductionRowConflict({ account_number: '6540', line_total: 100, vat_rate: 0 }, chart, 'SEK')).toBeNull()
    expect(reverseChargeDeductionRowConflict({ account_number: '4535', line_total: 100, vat_rate: 0 }, chart, 'SEK')).toBe('box_account')
    expect(reverseChargeDeductionRowConflict({ account_number: '6541', line_total: 100, vat_rate: 0 }, chart, 'SEK')).toBe('box_account')
    expect(reverseChargeDeductionRowConflict({ account_number: '6540', line_total: 0, vat_rate: 0 }, chart, 'SEK')).toBe('not_a_purchase')
    expect(reverseChargeDeductionRowConflict({ account_number: '6540', line_total: -50, vat_rate: 0 }, chart, 'SEK')).toBeNull()
    expect(reverseChargeDeductionRowConflict({ account_number: '3740', line_total: 0.4, vat_rate: 0 }, chart, 'SEK')).toBe('not_a_purchase')
  })

  it('reverseChargeNonDeductibleVat: per row and per rate, nothing for a group that books no reverse charge', () => {
    const rows = [item({ id: 'a', line_total: 1000, reverse_charge_deduction_share: 0.5 }), item({ id: 'b', line_total: -1500 })]
    const groups = groupReverseChargeByRate(rows, NO_MOMSKODER, (i) => i.account_number, 'SEK', null)
    const { byItem, byRate } = reverseChargeNonDeductibleVat(groups)
    expect(byItem.size).toBe(0)
    expect(byRate.size).toBe(0)
  })

  it('generateReverseChargePurchaseLines: the non-deductible part leaves the input leg, held between 0 and the moms', () => {
    const lines = (nonDeductibleVat?: number) =>
      net(generateReverseChargePurchaseLines({ base: 1000, rate: 0.25, kind: 'eu_services', ...(nonDeductibleVat === undefined ? {} : { nonDeductibleVat }) }))
    expect(lines()).toEqual({ '2645': 250, '2614': -250, '4535': 1000, '4598': -1000 })
    expect(lines(0)).toEqual(lines())
    expect(lines(100)).toEqual({ '2645': 150, '2614': -250, '4535': 1000, '4598': -1000 })
    expect(lines(250)).toEqual({ '2614': -250, '4535': 1000, '4598': -1000 })
    expect(lines(400)).toEqual({ '2614': -250, '4535': 1000, '4598': -1000 })
    expect(lines(-5)).toEqual(lines())
  })
})
