/**
 * A row that prints only its description and amount on the invoice PDF: no
 * quantity, unit or unit price, the amount in its column. A row that carries
 * the mark but does not qualify (another quantity, a discount) prints every
 * column, and rows without it print as before.
 */
import { describe, expect, it } from 'vitest'
import { InvoicePDF } from '@/lib/invoices/pdf-template'
import { formatPdfAmount } from '@/lib/invoices/pdf/format'
import { makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { treeText } from './pdf-tree'
import type { Customer, InvoiceDocumentType, InvoiceItem } from '@/types'

function row(overrides: Partial<InvoiceItem>): InvoiceItem {
  return {
    id: `item-${overrides.sort_order ?? 0}`,
    invoice_id: 'inv-1',
    sort_order: 0,
    line_type: 'product',
    description: 'Fast pris enligt bilaga',
    quantity: 1,
    unit: 'tim',
    unit_price: 12345.67,
    line_total: 12345.67,
    vat_rate: 25,
    vat_amount: 3086.42,
    created_at: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

function renderText(
  items: InvoiceItem[],
  customer: Partial<Customer> = {},
  documentType: InvoiceDocumentType = 'invoice',
): string {
  return treeText(
    InvoicePDF({
      invoice: makeInvoice({
        id: 'inv-1',
        status: 'sent',
        invoice_number: '1001',
        subtotal: 1,
        vat_amount: 1,
        total: 2,
        document_type: documentType,
      }),
      customer: makeCustomer(customer),
      items,
      company: makeCompanySettings({}),
      paymentQr: null,
    }),
  )
}

const amount = formatPdfAmount(12345.67, 'sv')
const occurrences = (text: string, needle: string) => text.split(needle).length - 1

describe('amount-only rows on the invoice PDF', () => {
  it('prints a row without the mark with its quantity, unit and unit price', () => {
    const text = renderText([row({})])
    expect(text).toContain('tim')
    expect(occurrences(text, amount)).toBe(2)
  })

  it('prints a marked row with its description and amount only', () => {
    const text = renderText([row({ amount_only: true })])
    expect(text).toContain('Fast pris enligt bilaga')
    expect(text).not.toContain('tim')
    expect(occurrences(text, amount)).toBe(1)
  })

  it('prints every column of a marked row that does not qualify', () => {
    const twoUnits = renderText([row({ amount_only: true, quantity: 2, unit_price: 12345.67, line_total: 24691.34 })])
    expect(twoUnits).toContain('tim')
    expect(occurrences(twoUnits, amount)).toBe(1)
    expect(twoUnits).toContain(formatPdfAmount(24691.34, 'sv'))

    const discounted = renderText([row({ amount_only: true, discount_percent: 10, line_total: 11111.1 })])
    expect(discounted).toContain('tim')
    expect(occurrences(discounted, amount)).toBe(1)
  })

  it('leaves the unit price including VAT out too for a private customer', () => {
    const inclVat = formatPdfAmount(15432.09, 'sv')
    const plain = renderText([row({})], { customer_type: 'individual' })
    const marked = renderText([row({ amount_only: true })], { customer_type: 'individual' })
    expect(occurrences(marked, inclVat)).toBe(occurrences(plain, inclVat) - 1)
    expect(occurrences(marked, amount)).toBe(occurrences(plain, amount) - 1)
  })

  it('prints a kreditfaktura row of a marked row (minus one) with its amount only', () => {
    const text = renderText([row({ amount_only: true, quantity: -1, line_total: -12345.67, vat_amount: -3086.42 })])
    expect(text).not.toContain('tim')
  })

  it('keeps the delivered quantity of a marked row on a följesedel', () => {
    const text = renderText([row({ amount_only: true })], {}, 'delivery_note')
    expect(text).toContain('tim')
  })
})
