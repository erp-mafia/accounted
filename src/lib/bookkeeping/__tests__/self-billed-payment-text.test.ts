/**
 * A self-billed invoice has no number of ours: the customer issued it, so
 * invoice_number is null and their number is in external_invoice_number.
 * Every verifikat about its payment names it by that number. The bank match
 * booked "Inbetalning kundfaktura null", and the other doors named a draft
 * ("utkast 1a2b3c4d") that nobody can look up.
 */
import { describe, expect, it } from 'vitest'
import { makeInvoice } from '@/tests/helpers'
import { invoiceLabel } from '@/lib/customer-loss/text'
import type { InvoiceItem } from '@/types'
import { buildInvoicePaymentLines } from '../invoice-entries'
import { buildInvoiceCashLines, buildInvoiceCashPartialLines, invoiceTag } from '../invoice-lines'
import {
  buildInvoiceMatchClearingLines,
  invoiceMatchClearingInvoiceOf,
  invoiceMatchPaymentDescription,
} from '../invoice-payment-lines'
import { proposePaymentLines } from '../propose-payment-lines'

const item: InvoiceItem = {
  id: 'item-1', invoice_id: 'inv-1', description: 'Konsulttjänst', quantity: 1, unit: 'st',
  unit_price: 1000, line_total: 1000, vat_rate: 25, vat_amount: 250, sort_order: 0, created_at: '2026-01-01',
}

const selfBilled = {
  ...makeInvoice({
    id: '1a2b3c4d-0000-4000-8000-000000000000',
    invoice_number: null,
    external_invoice_number: 'S2263',
    is_self_billed: true,
    subtotal: 1000,
    vat_amount: 250,
    total: 1250,
    remaining_amount: 1250,
    paid_amount: 0,
    items: [item],
  }),
  customer: { name: 'Kund AB' },
}

type Built = { description?: string; lines: Array<{ line_description?: string | null }> }

const doors: Array<[string, () => Built]> = [
  ['a bank match', () => buildInvoiceMatchClearingLines(
    { amount: 1250, amount_sek: null, currency: 'SEK', exchange_rate: null },
    invoiceMatchClearingInvoiceOf(selfBilled, 1250),
    undefined,
    '1930',
  )],
  ['mark-paid', () => buildInvoicePaymentLines(selfBilled as never, 'Kund AB', '1930')],
  ['a part payment', () => buildInvoicePaymentLines(selfBilled as never, 'Kund AB', '1930', undefined, 500)],
  ['kontantmetoden', () => buildInvoiceCashLines(selfBilled, 'aktiebolag', 'Kund AB', '1930')],
  ['a part payment under kontantmetoden', () => {
    const built = buildInvoiceCashPartialLines(selfBilled, 'aktiebolag', { priorPaid: 0, amount: 500 }, 'Kund AB', '1930')
    if (!built.ok) throw new Error(built.reason)
    return built
  }],
  ['the rows the payment dialog proposes', () => ({
    lines: proposePaymentLines({
      invoice: { ...selfBilled, customer_name: 'Kund AB' },
      accountingMethod: 'accrual',
      entityType: 'aktiebolag',
      paymentAccount: '1930',
    }),
  })],
]

describe('the payment of a self-billed invoice', () => {
  it.each(doors)("%s names it by the customer's number", (_door, build) => {
    const { description, lines } = build()
    const said = [description, ...lines.map((line) => line.line_description)].filter((text): text is string => !!text)

    expect(said[0]).toContain('S2263')
    for (const text of said) expect(text).not.toMatch(/null|utkast/)
  })

  it('reads as the payment of an invoice of ours does', () => {
    expect(invoiceMatchPaymentDescription(selfBilled)).toBe('Inbetalning kundfaktura S2263, Kund AB')
    expect(invoiceMatchPaymentDescription({ invoice_number: 'F-1', customer: { name: 'Kund AB' } })).toBe('Inbetalning kundfaktura F-1, Kund AB')
    expect(invoiceMatchPaymentDescription({ invoice_number: 'F-1' })).toBe('Inbetalning kundfaktura F-1')
  })

  it('leaves the number out when the invoice has none at all', () => {
    expect(invoiceMatchPaymentDescription({ invoice_number: null, customer: { name: 'Kund AB' } })).toBe('Inbetalning kundfaktura, Kund AB')
  })

  it('is tagged alike in the rows and in a customer loss', () => {
    expect(invoiceTag(selfBilled)).toBe('S2263')
    expect(invoiceLabel(selfBilled)).toBe('S2263')
    const draft = { id: '1a2b3c4d-0000-4000-8000-000000000000', invoice_number: null }
    expect(invoiceTag(draft)).toBe('utkast 1a2b3c4d')
    expect(invoiceLabel(draft)).toBe('utkast 1a2b3c4d')
  })
})
