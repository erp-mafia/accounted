/**
 * The verifikat of an invoice made under a VAT registration in another
 * country: revenue and VAT on the two accounts each row was saved with, and
 * nothing on an account of the Swedish return, whatever the rate is. A row
 * and an invoice that disagree on it are refused, never guessed.
 *
 * Figures worked by hand at 11.4523 kr per EUR.
 */
import { describe, expect, it } from 'vitest'
import { sumOre } from '@/lib/money'
import { ACCOUNT_RUTA } from '@/lib/reports/vat-declaration'
import type { InvoiceItem, VatTreatment } from '@/types'
import { InvoiceVatRegistrationAccountError } from '../invoice-accounts'
import { computeLineVat } from '../invoice-line-amounts'
import { foreignInvoiceVatRate, resolveLineVatTreatment } from '../invoice-line-vat-treatment'
import { buildCreditNoteLines, buildInvoiceCashLines, buildInvoiceRegistrationLines } from '../invoice-lines'
import { proposeSendLines } from '../propose-send-lines'

const RATE = 11.4523

function row(line_total: number, vat_rate: number, over: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: `row-${line_total}-${vat_rate}`,
    invoice_id: 'inv-1',
    sort_order: 0,
    description: 'Hundfoder',
    quantity: 1,
    unit: 'st',
    unit_price: line_total,
    line_total,
    vat_rate,
    vat_amount: computeLineVat(line_total, vat_rate),
    revenue_account: '3110',
    vat_account: '2680',
    created_at: '2027-01-15T00:00:00Z',
    ...over,
  } as InvoiceItem
}

function invoice(items: InvoiceItem[], over: Record<string, unknown> = {}) {
  const subtotal = sumOre(items.map((item) => item.line_total))
  const vat_amount = sumOre(items.map((item) => item.vat_amount ?? 0))
  return {
    id: 'inv-1',
    invoice_number: '1001',
    subtotal,
    subtotal_sek: null,
    vat_amount,
    vat_amount_sek: null,
    total: sumOre([subtotal, vat_amount]),
    total_sek: null,
    currency: 'EUR',
    exchange_rate: RATE,
    vat_treatment: 'foreign_registration' as VatTreatment,
    delivery_country: null,
    default_dimensions: null,
    items,
    ...over,
  }
}

type Booked = { account_number: string; debit_amount: number; credit_amount: number }
const booked = (lines: readonly Booked[]) => lines.map(({ account_number, debit_amount, credit_amount }) => [account_number, debit_amount, credit_amount])
const balance = (lines: readonly Booked[]) => sumOre(lines.flatMap(({ debit_amount, credit_amount }) => [debit_amount, -credit_amount]))

describe('an invoice under a VAT registration in another country', () => {
  it("books the country's VAT on the registration's accounts, at the invoice's rate", () => {
    const lines = buildInvoiceRegistrationLines(invoice([row(1000, 21)]), 'aktiebolag')
    expect(booked(lines)).toEqual([
      ['1510', 13857.28, 0],
      ['3110', 0, 11452.3],
      ['2680', 0, 2404.98],
    ])
  })

  it('keeps a VAT account per rate apart, and adds up one account over several rows', () => {
    const lines = buildInvoiceRegistrationLines(
      invoice([
        row(1000, 21),
        row(500, 21),
        row(100, 9, { revenue_account: '3111', vat_account: '2685' }),
      ]),
      'aktiebolag',
    )
    // 1 500 and 315 at 21 %, 100 and 9 at 9 %. The receivable is the sum of the
    // rounded lines: 1 924 EUR on its own would be 22 034.23.
    expect(booked(lines)).toEqual([
      ['1510', 22034.22, 0],
      ['3110', 0, 17178.45],
      ['2680', 0, 3607.47],
      ['3111', 0, 1145.23],
      ['2685', 0, 103.07],
    ])
  })

  it('25, 12 and 6 % there are not Swedish VAT: nothing reaches a ruta', () => {
    for (const rate of [25, 12, 6]) {
      const lines = buildInvoiceRegistrationLines(invoice([row(1000, rate)]), 'aktiebolag')
      expect(lines.map((line) => line.account_number)).toEqual(['1510', '3110', '2680'])
      expect(lines.filter((line) => ACCOUNT_RUTA[line.account_number])).toEqual([])
      expect(resolveLineVatTreatment(rate, 'foreign_registration')).toBe('foreign_registration')
    }
  })

  it('a sale without VAT is the receivable and the sale alone', () => {
    const rows = [row(1000, 0, { revenue_account: '3112', vat_account: null })]
    expect(booked(buildInvoiceRegistrationLines(invoice(rows, { delivery_country: 'DE' }), 'aktiebolag'))).toEqual([
      ['1510', 11452.3, 0],
      ['3112', 0, 11452.3],
    ])
  })

  it('its credit note takes both back on the same accounts', () => {
    const creditRows = [row(-1000, 21, { quantity: -1, unit_price: 1000, vat_amount: -210 })]
    const lines = buildCreditNoteLines(invoice(creditRows, { credited_invoice_id: 'inv-0' }), 'aktiebolag')
    expect(new Map(lines.map((line) => [line.account_number, sumOre([line.debit_amount, -line.credit_amount])]))).toEqual(
      new Map([['3110', 11452.3], ['2680', 2404.98], ['1510', -13857.28]]),
    )
    expect(balance(lines)).toBe(0)
  })

  it('paid when it is issued, it is one verifikat against the bank account', () => {
    const { lines } = buildInvoiceCashLines(invoice([row(1000, 21)], { currency: 'SEK', exchange_rate: null }), 'aktiebolag', undefined, '1930')
    expect(new Map(lines.map((line) => [line.account_number, sumOre([line.debit_amount, -line.credit_amount])]))).toEqual(
      new Map([['1930', 1210], ['3110', -1000], ['2680', -210]]),
    )
  })

  it.each([
    ['no sales account', { revenue_account: null }],
    ['no VAT account', { vat_account: null }],
  ])('a row with %s is refused, and the send dialog proposes nothing', (_label, over) => {
    const broken = invoice([row(1000, 21, over)])
    expect(() => buildInvoiceRegistrationLines(broken, 'aktiebolag')).toThrow(InvoiceVatRegistrationAccountError)
    expect(proposeSendLines({ invoice: broken, entityType: 'aktiebolag' })).toEqual([])
  })

  it("the other country's VAT account under the Swedish number is refused too", () => {
    const mixed = invoice([row(1000, 25)], { vat_treatment: 'standard_25' })
    expect(() => buildInvoiceRegistrationLines(mixed, 'aktiebolag')).toThrow(InvoiceVatRegistrationAccountError)
  })
})

describe('foreignInvoiceVatRate', () => {
  it('a rate is foreign on a Swedish invoice only', () => {
    const items = [{ vat_rate: 21, line_type: 'product' }]
    expect(foreignInvoiceVatRate(items, 'standard_25')).toBe(21)
    expect(foreignInvoiceVatRate(items, 'foreign_registration')).toBeNull()
  })
})
