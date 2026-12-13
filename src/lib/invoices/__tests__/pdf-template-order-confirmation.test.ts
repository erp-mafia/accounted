/**
 * Orderbekräftelse PDF. Like a quote it is never a payment request: it is
 * titled ORDERBEKRÄFTELSE / ORDER CONFIRMATION, states the order's date and
 * the delivery the customer asked for instead of a due date, says it is no
 * invoice, and carries no payment area, payment terms or payment instruction.
 */
import { describe, expect, it } from 'vitest'
import { InvoicePDF, type PrintedPdfInvoice } from '@/lib/invoices/pdf-template'
import { makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { treeText } from './pdf-tree'
import type { InvoiceItem } from '@/types'

const items: InvoiceItem[] = [
  {
    id: 'item-1',
    invoice_id: 'order-1',
    sort_order: 0,
    line_type: 'product',
    description: 'Skrivbord',
    quantity: 2,
    unit: 'st',
    unit_price: 5000,
    line_total: 10000,
    vat_rate: 25,
    vat_amount: 2500,
    created_at: '2026-09-02T00:00:00Z',
  },
]

const company = makeCompanySettings({
  bankgiro: '123-4567',
  invoice_show_bankgiro: true,
  invoice_show_ocr: true,
  invoice_late_fee_text: 'Dröjsmålsränta enligt räntelagen.',
  invoice_credit_terms_text: 'Betalningsvillkor 30 dagar.',
})

function renderText(
  overrides: Partial<PrintedPdfInvoice> = {},
  language: 'sv' | 'en' = 'sv',
  seller = company,
): string {
  const invoice: PrintedPdfInvoice = {
    ...makeInvoice({
      status: 'sent',
      invoice_number: 'OR-7',
      invoice_date: '2026-09-02',
      due_date: '2026-09-02',
      delivery_date: '2026-09-20',
      subtotal: 10000,
      vat_amount: 2500,
      total: 12500,
    }),
    document_type: 'order_confirmation',
    ...overrides,
  }
  return treeText(InvoicePDF({ invoice, customer: makeCustomer({ language }), items, company: seller, paymentQr: null }))
}

describe('order confirmation PDF', () => {
  it('is titled ORDERBEKRÄFTELSE with the order date and the requested delivery', () => {
    const text = renderText()
    expect(text).toContain('ORDERBEKRÄFTELSE')
    expect(text).toContain('OR-7')
    expect(text).toContain('Orderdatum')
    expect(text).toContain('Önskad leverans')
    expect(text).toContain('2026-09-20')
    expect(text).not.toContain('FAKTURA')
    expect(text).not.toContain('Fakturadatum')
    expect(text).not.toContain('Förfallodatum')
    expect(text).not.toContain('Leveransdatum')
  })

  it('prints the requested delivery when it is the order date too, and no row without one', () => {
    expect(renderText({ delivery_date: '2026-09-02' })).toContain('Önskad leverans')
    expect(renderText({ delivery_date: null })).not.toContain('Önskad leverans')
  })

  it('asks for no payment: a neutral sum, the notice, no payment area and no payment terms', () => {
    const text = renderText()
    expect(text).toContain('Summa')
    expect(text).toContain('Detta är en orderbekräftelse och utgör ingen faktura eller betalningsanmodan.')
    expect(text).not.toContain('Att betala')
    expect(text).not.toContain('Bankgiro')
    expect(text).not.toContain('OCR')
    expect(text).not.toContain('Dröjsmålsränta enligt räntelagen.')
    expect(text).not.toContain('Betalningsvillkor 30 dagar.')
  })

  it('leaves out the seller\'s VAT number, which an invoice must carry', () => {
    const text = renderText()
    expect(company.vat_number).toBeTruthy()
    expect(text).not.toContain(company.vat_number!)
    expect(text).not.toContain('Momsreg')
    // The same seller's invoice does carry it.
    expect(renderText({ document_type: 'invoice' })).toContain(company.vat_number!)
  })

  it('reads in English for an English customer', () => {
    const text = renderText({}, 'en')
    expect(text).toContain('ORDER CONFIRMATION')
    expect(text).toContain('Order date')
    expect(text).toContain('Requested delivery')
    expect(text).toContain('This is an order confirmation and is not an invoice or a request for payment.')
    expect(text).not.toContain('Total due')
  })

  it('never calls itself an invoice when the seller is not VAT-registered', () => {
    const seller = makeCompanySettings({ ...company, vat_registered: false, vat_small_business_exemption: false })
    const noVat = { vat_amount: 0, total: 10000 }
    const en = renderText(noVat, 'en', seller)
    expect(en).toContain('The seller is not VAT-registered. No VAT is charged on this order.')
    expect(en).not.toContain('on this invoice')
    expect(renderText(noVat, 'sv', seller)).toContain('Företaget är inte momsregistrerat. Mervärdesskatt redovisas ej.')
    // The same seller's invoice keeps its own wording.
    expect(renderText({ ...noVat, document_type: 'invoice' }, 'en', seller)).toContain('No VAT is charged on this invoice.')
  })
})
