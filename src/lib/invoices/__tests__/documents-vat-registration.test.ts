/**
 * What the buyer sees of an invoice under a VAT registration in another
 * country: the form's preview, the PDF and the e-mail state that country's
 * VAT number and rates, and nothing of the Swedish VAT the invoice is not
 * part of.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { InvoicePreviewSchema } from '@/lib/api/schemas'
import { generateInvoiceEmailHtml, generateInvoiceEmailText, generatePaymentConfirmationEmailText } from '@/lib/email/invoice-templates'
import { InvoicePDF, type InvoicePdfInvoice } from '@/lib/invoices/pdf-template'
import { renderReminderEmail } from '@/lib/reminders/templates'
import {
  createRowsMockSupabase,
  makeCompanySettings,
  makeCustomer,
  makeInvoice,
  makeVatRegistration,
  vatRegistrationRow,
} from '@/tests/helpers'
import type { CompanySettings, InvoiceItem, PrintedInvoice } from '@/types'
import { treeText } from './pdf-tree'

vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: vi.fn(async () => ({ rate: 11.4523, date: '2027-01-14' })),
}))

import { buildInvoicePreviewDraft } from '../preview-draft'

const CUSTOMER_ID = '6f1c2a3e-0000-4000-8000-000000000001'
const SWEDISH_NUMBER = 'SE556677889901'
const NL = makeVatRegistration({ vat_registration_id: '6f1c2a3e-0000-4000-8000-000000000009', valid_from: '2026-07-01' })
const company = makeCompanySettings({ vat_registered: true, vat_number: SWEDISH_NUMBER, f_skatt: true, accounting_method: 'accrual' })
const buyer = (language: 'sv' | 'en') =>
  makeCustomer({ id: CUSTOMER_ID, language, customer_type: 'eu_business', country: 'NL', vat_number: 'NL811234567B01', vat_number_validated: true })

describe('the preview of a draft', () => {
  const body = {
    customer_id: CUSTOMER_ID,
    invoice_date: '2027-01-15',
    due_date: '2027-02-14',
    currency: 'EUR',
    vat_registration_id: NL.vat_registration_id,
    vat_treatment: 'standard',
    items: [{ description: 'Hundfoder 12 kg', quantity: 10, unit: 'st', unit_price: 100, vat_rate: 21 }],
  }

  function preview(over: Record<string, unknown> = {}, settings: Partial<CompanySettings> = {}) {
    const { supabase } = createRowsMockSupabase({
      company_settings: [{ ...company, ...settings, company_id: 'company-1' }],
      customers: [{ ...buyer('sv'), company_id: 'company-1' }],
      vat_registrations: [vatRegistrationRow(NL)],
      cash_accounts: [],
    })
    return buildInvoicePreviewDraft({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      userId: 'user-1',
      input: InvoicePreviewSchema.parse({ ...body, ...over }),
      today: '2027-01-15',
    })
  }

  it("states the registration's number and VAT, in no Swedish ruta", async () => {
    const result = await preview()
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.draft.invoice).toMatchObject({
      vat_treatment: 'foreign_registration',
      seller_vat_number: 'NL123456789B13',
      vat_rate: 21,
      subtotal: 1000,
      vat_amount: 210,
      total: 1210,
      reverse_charge_text: null,
    })
    expect(result.draft.invoice.moms_ruta ?? null).toBeNull()
  })

  it('says why there is no VAT when the buyer owes it', async () => {
    const result = await preview({ vat_treatment: 'reverse_charge_domestic', items: [{ ...body.items[0], vat_rate: 0 }] })
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.draft.invoice).toMatchObject({
      vat_amount: 0,
      total: 1000,
      reverse_charge_text: expect.stringMatching(/^Btw verlegd \/ Reverse charge/),
    })
  })

  it.each([
    ['a date before the registration', { invoice_date: '2026-06-30' }, {}, 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE'],
    ["another currency than the country's", { currency: 'SEK' }, {}, 'INVOICE_VAT_REGISTRATION_CURRENCY'],
    ['a rate the country does not have', { items: [{ ...body.items[0], vat_rate: 25 }] }, {}, 'INVOICE_CREATE_VAT_RULE_VIOLATION'],
    ['the cash method', {}, { accounting_method: 'cash' }, 'INVOICE_VAT_REGISTRATION_CASH_METHOD'],
    ['a registration of another company', { vat_registration_id: '6f1c2a3e-0000-4000-8000-00000000000a' }, {}, 'VAT_REGISTRATION_NOT_FOUND'],
  ] as const)('refuses %s as saving it does', async (_label, over, settings, code) => {
    expect(await preview(over, settings)).toMatchObject({ ok: false, code })
  })
})

const items = [
  { vat_rate: 20, vat_amount: 200, line_total: 1000 },
  { vat_rate: 5.5, vat_amount: 55, line_total: 1000 },
].map((row, index) => ({
  id: `item-${index}`,
  invoice_id: 'inv-1',
  sort_order: index,
  line_type: 'product',
  description: 'Hundfoder',
  quantity: 1,
  unit: 'st',
  unit_price: 1000,
  created_at: '2027-01-15T00:00:00Z',
  ...row,
})) as InvoiceItem[]

const french = (over: Partial<InvoicePdfInvoice> = {}) =>
  makeInvoice({
    id: 'inv-1',
    status: 'sent',
    currency: 'EUR',
    exchange_rate: 11.4523,
    subtotal: 2000,
    subtotal_sek: 22904.6,
    vat_rate: undefined,
    vat_amount: 255,
    vat_amount_sek: 2920.34,
    total: 2255,
    total_sek: 25824.94,
    vat_treatment: 'foreign_registration',
    vat_treatment_override: 'standard',
    vat_registration_id: 'registration-fr',
    seller_vat_number: 'FR12345678901',
    moms_ruta: null,
    reverse_charge_text: null,
    ...over,
  })

const pdfText = (invoice: InvoicePdfInvoice, language: 'sv' | 'en', seller = company) =>
  treeText(InvoicePDF({ invoice, customer: buyer(language), items, company: seller, paymentQr: null })).replaceAll('\u00a0', ' ')

describe('the PDF', () => {
  it("prints the registration's number in place of the Swedish one, and no VAT in kronor", () => {
    const text = pdfText(french(), 'sv')
    expect(text).toContain('Momsreg.nr FR12345678901')
    expect(text).not.toContain(SWEDISH_NUMBER)
    expect(text).not.toContain('SEK')
    // The control: the same invoice under the Swedish number has both.
    const swedish = pdfText(french({ vat_treatment: 'standard_25', seller_vat_number: null, vat_registration_id: null }), 'sv')
    expect(swedish).toContain(`Momsreg.nr ${SWEDISH_NUMBER}`)
    expect(swedish).toContain('SEK')
  })

  it('still has the number when the company has left the Swedish VAT register since', () => {
    const left = { ...company, vat_registered: false }
    expect(pdfText(french(), 'sv', left)).toContain('Momsreg.nr FR12345678901')
    const swedish = french({ vat_treatment: 'exempt', seller_vat_number: null, vat_registration_id: null })
    expect(pdfText(swedish, 'sv', left)).not.toContain('Momsreg.nr')
  })

  it('writes a rate with a decimal as the language does', () => {
    expect(pdfText(french(), 'sv')).toContain('Moms 5,5%')
    expect(pdfText(french(), 'sv')).toContain('Netto 20%')
    expect(pdfText(french(), 'en')).toContain('VAT 5.5%')
  })
})

describe('the e-mail', () => {
  const data = (language: 'sv' | 'en', over: Partial<InvoicePdfInvoice> = {}) => ({
    invoice: { ...(french(over) as PrintedInvoice), payment_ore: 0 },
    customer: buyer(language),
    company,
  })

  it("signs with the registration's number", () => {
    for (const body of [
      generateInvoiceEmailHtml(data('sv')),
      generateInvoiceEmailText(data('en')),
      generatePaymentConfirmationEmailText(data('sv')),
    ]) {
      expect(body).toContain('FR12345678901')
      expect(body).not.toContain(SWEDISH_NUMBER)
    }
    expect(generateInvoiceEmailText(data('sv', { seller_vat_number: null }))).toContain(SWEDISH_NUMBER)
  })

  it("the reminder signs with the registration's number too", () => {
    const reminder = (over: Partial<InvoicePdfInvoice> = {}) =>
      renderReminderEmail({
        invoice: french(over),
        customer: buyer('sv'),
        company,
        level: 1,
        amount: 2255,
        remaining: 2255,
        payBy: '2027-02-24',
        overdueDays: 10,
        actionUrl: null,
      }).text
    expect(reminder()).toContain('FR12345678901')
    expect(reminder()).not.toContain(SWEDISH_NUMBER)
    expect(reminder({ seller_vat_number: null })).toContain(SWEDISH_NUMBER)
  })
})
