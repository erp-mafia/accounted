/**
 * renderStoredInvoicePdf makes the PDF of the public API, of an agent and of
 * a resend. It has to print what the app's own download prints, so it has to
 * read every column the template reads.
 *
 * The real template, on the row as PostgREST answers the loader's select: the
 * columns it names, every column for `*`.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { pdfTextStrings } from '@/tests/pdf-text'
import { rowAsSelected } from '@/tests/row-as-selected'
import type { Logger } from '@/lib/logger'
import type { Invoice, InvoiceItem } from '@/types'
import { renderInvoicePdfBuffer } from '../render-invoice-pdf'
import { renderStoredInvoicePdf } from '../stored-invoice-pdf'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as unknown as Logger

const company = makeCompanySettings({
  company_name: 'Test AB',
  bankgiro: '5050-1055',
  invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } as never,
  invoice_late_fee_text: 'Efter förfallodagen debiteras dröjsmålsränta enligt räntelagen.',
})
const customer = makeCustomer({ name: 'Acme AB' })
const items = [
  { id: 'item-1', sort_order: 0, description: 'Konsultation', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, vat_rate: 25, vat_amount: 2500 },
] as InvoiceItem[]

/** The stored invoice as the loader prints it, and as the app's download does. */
async function print(overrides: Partial<Invoice>) {
  const stored = makeInvoice({ id: 'inv-1', status: 'sent', invoice_number: 'F-1042', ...overrides })
  const { supabase } = createTableMockSupabase({
    invoices: (chain) => ({ data: rowAsSelected(chain, { ...stored, customer, items }) }),
    company_settings: { data: company },
    invoice_payments: { data: [] },
  })
  const db = supabase as unknown as SupabaseClient
  const result = await renderStoredInvoicePdf(db, 'company-1', 'inv-1', log)
  if (!result.ok) throw new Error(result.code)
  const app = await renderInvoicePdfBuffer({ supabase: db, companyId: 'company-1', invoice: stored, customer, items, company })
  const text = (pdf: Buffer) => pdfTextStrings(pdf).join('\n')
  return { stored: text(result.buffer), app: text(app.buffer) }
}

const EURO: Partial<Invoice> = {
  currency: 'EUR',
  exchange_rate: 11.5,
  exchange_rate_date: '2024-06-14',
  subtotal_sek: 115000,
  vat_amount_sek: 28750,
  total_sek: 143750,
}

describe('renderStoredInvoicePdf prints what the app prints', () => {
  it('states the VAT of an invoice in a foreign currency in kronor (ML 17 kap. 29 §)', async () => {
    const pdf = await print(EURO)

    expect(pdf.stored).toContain('Moms i SEK (kurs 11.5)28 750,00 SEK')
    expect(pdf.stored).toContain('Totalt i SEK143 750,00 SEK')
    expect(pdf.stored).toBe(pdf.app)
  })

  it.each<[string, Partial<Invoice>, string]>([
    [
      'that the customer is debited by Autogiro, and nothing to pay to',
      { autogiro_payer_number: '1042' },
      'Beloppet dras från ditt konto via Autogiro på förfallodagen.',
    ],
    [
      'the delivery address',
      { delivery_address: { name: 'Lagret', address_line1: 'Hamngatan 2', postal_code: '111 47', city: 'Stockholm', country: 'SE' } as never },
      'Hamngatan 2',
    ],
    ['the day it was paid', { status: 'paid', paid_at: '2024-07-09', paid_amount: 12500, remaining_amount: 0 }, '2024-07-09'],
  ])('states %s', async (_what, invoice, words) => {
    const pdf = await print(invoice)

    expect(pdf.app).toContain(words)
    expect(pdf.stored).toBe(pdf.app)
  })

  it('states no dröjsmålsränta on a räntefaktura (räntelagen 4 §)', async () => {
    expect((await print({})).stored).toContain('dröjsmålsränta enligt räntelagen')

    const pdf = await print({ is_late_interest_invoice: true })

    expect(pdf.stored).not.toContain('dröjsmålsränta')
    expect(pdf.stored).toBe(pdf.app)
  })
})
