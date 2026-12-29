/**
 * An enskild firma that is not VAT-registered may leave its org number, the
 * owner's personnummer, off its invoices to private persons in Sweden
 * (company_settings.invoice_show_org_number). Every invoice and mail the
 * buyer gets must follow it, the bank-app QR code included.
 */
import { describe, expect, it } from 'vitest'
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailText,
  generatePaymentConfirmationEmailHtml,
  generatePaymentConfirmationEmailText,
} from '@/lib/email/invoice-templates'
import { resolveInvoicePaymentQr } from '@/lib/invoices/payment-qr'
import { InvoicePDF } from '@/lib/invoices/pdf-template'
import { mayHideSellerOrgNumber, sellerOrgNumber } from '@/lib/invoices/seller-org-number'
import { renderReminderEmail } from '@/lib/reminders/templates'
import { makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { treeText } from './pdf-tree'
import type { CompanySettings, Customer, Invoice } from '@/types'

/** A made-up number that fails the personnummer checksum. */
const PERSONNUMMER = '199001011234'
/** Its last ten digits, as every surface would print it, dashes aside. */
const PRINTED = /900101-?1234/

const landlord = (overrides: Partial<CompanySettings> = {}) =>
  makeCompanySettings({
    entity_type: 'enskild_firma',
    company_name: 'Hyresvärden',
    org_number: PERSONNUMMER,
    vat_registered: false,
    vat_number: null,
    f_skatt: true,
    bankgiro: '5050-1055',
    swish: null,
    invoice_qr_mode: 'auto',
    invoice_show_org_number: false,
    ...overrides,
  })

const tenant = (overrides: Partial<Customer> = {}) =>
  makeCustomer({ name: 'Hyresgästen', customer_type: 'individual', org_number: null, vat_number: null, ...overrides })

const business = () => makeCustomer({ customer_type: 'swedish_business' })

const rent = (overrides: Partial<Invoice> = {}) =>
  makeInvoice({
    invoice_number: '1001',
    status: 'sent',
    currency: 'SEK',
    subtotal: 8000,
    vat_rate: 0,
    vat_amount: 0,
    total: 8000,
    invoice_date: '2026-12-01',
    due_date: '2026-12-31',
    ...overrides,
  })

/** Everything the buyer gets, by name, as the text a person or a phone reads. */
function sentToBuyer(company: CompanySettings, customer: Customer, invoice: Invoice): Record<string, string> {
  const mail = { invoice: { ...invoice, payment_ore: 0 }, customer, company }
  const reminder = renderReminderEmail({
    level: 1,
    invoice,
    customer,
    company,
    amount: 8000,
    remaining: 8000,
    payBy: '2027-01-24',
    overdueDays: 15,
    actionUrl: null,
  })
  const qr = resolveInvoicePaymentQr({ invoice, company, customer, lang: 'sv' })
  return {
    pdf: treeText(InvoicePDF({ invoice, customer, items: [], company, paymentQr: null })),
    qr: qr.kind === null ? '' : qr.payload,
    invoiceHtml: generateInvoiceEmailHtml(mail),
    invoiceText: generateInvoiceEmailText(mail),
    confirmationHtml: generatePaymentConfirmationEmailHtml(mail),
    confirmationText: generatePaymentConfirmationEmailText(mail),
    reminderHtml: reminder.html,
    reminderText: reminder.text,
  }
}

const showing = (texts: Record<string, string>) =>
  Object.entries(texts)
    .filter(([, text]) => PRINTED.test(text))
    .map(([name]) => name)

const ALL = [
  'pdf',
  'qr',
  'invoiceHtml',
  'invoiceText',
  'confirmationHtml',
  'confirmationText',
  'reminderHtml',
  'reminderText',
]

describe('what a private person is sent', () => {
  it('shows the number everywhere until the owner turns it off', () => {
    expect(showing(sentToBuyer(landlord({ invoice_show_org_number: true }), tenant(), rent()))).toEqual(ALL)
    // A settings row read before the column exists.
    expect(showing(sentToBuyer(landlord({ invoice_show_org_number: undefined }), tenant(), rent()))).toEqual(ALL)
  })

  it('shows it nowhere once turned off, the QR code included', () => {
    expect(showing(sentToBuyer(landlord(), tenant(), rent()))).toEqual([])
  })

  it('shows it nowhere on the kreditfaktura of such an invoice', () => {
    const credit = rent({ credited_invoice_id: '3f0c2b1a-5d4e-4f6a-8b7c-9d0e1f2a3b4c', subtotal: -8000, total: -8000 })
    expect(showing(sentToBuyer(landlord(), tenant(), credit))).toEqual([])
  })

  it.each([null, '', 'SE', 'Sverige'])('a buyer whose country reads %j is in Sweden', (country) => {
    expect(sellerOrgNumber(landlord(), { customer_type: 'individual', country }, rent())).toBeNull()
  })

  it('does not let a stored VAT number give it away in a mail', () => {
    const company = landlord({ vat_number: `SE${PERSONNUMMER.slice(2)}01` })
    expect(showing(sentToBuyer(company, tenant(), rent()))).toEqual([])
  })

  it('keeps the rest of the PDF footer', () => {
    const pdf = sentToBuyer(landlord(), tenant(), rent()).pdf.replaceAll(' ', ' ')
    expect(pdf).toContain('Hyresvärden')
    expect(pdf).toContain('Godkänd för F-skatt')
    expect(pdf).not.toContain('Org.nr')
  })
})

describe('who always gets the number', () => {
  it.each([
    { name: 'a business buyer', company: landlord(), customer: business(), invoice: rent() },
    { name: 'a buyer of unknown type', company: landlord(), customer: tenant({ customer_type: undefined }), invoice: rent() },
    { name: 'a ROT or RUT buyer', company: landlord(), customer: tenant(), invoice: rent({ deduction_total: 2400 }) },
    { name: 'a buyer from a VAT-registered firm', company: landlord({ vat_registered: true }), customer: tenant(), invoice: rent() },
    { name: 'a buyer from an aktiebolag', company: landlord({ entity_type: 'aktiebolag' }), customer: tenant(), invoice: rent() },
  ])('$name', ({ company, customer, invoice }) => {
    expect(showing(sentToBuyer(company, customer, invoice))).toEqual(ALL)
  })

  // No bank-app code prints for any of these, so there is none to carry it.
  it.each([
    // A new vehicle sent to another EU country is invoiced to a private person too (ML 17 kap. 11 § p. 1).
    { name: 'a private person abroad', customer: tenant({ country: 'DK' }), invoice: rent() },
    // A consumer gets the trader's org number before a distance contract (distansavtalslagen 2 kap. 2 §).
    { name: 'a private person who is sent a quote', customer: tenant(), invoice: rent({ document_type: 'quote' }) },
    { name: 'a private person who is sent a proforma', customer: tenant(), invoice: rent({ document_type: 'proforma' }) },
    { name: 'a private person who is sent a delivery note', customer: tenant(), invoice: rent({ document_type: 'delivery_note' }) },
  ])('$name', ({ customer, invoice }) => {
    expect(showing(sentToBuyer(landlord(), customer, invoice))).toEqual(ALL.filter((name) => name !== 'qr'))
  })

  it('a private person whose country cannot be read', () => {
    expect(sellerOrgNumber(landlord(), { customer_type: 'individual', country: 'Atlantis' }, rent())).toBe(PERSONNUMMER)
  })

  it('a missing customer', () => {
    expect(sellerOrgNumber(landlord(), null, rent())).toBe(PERSONNUMMER)
  })

  it('a company without a number has none to show', () => {
    expect(sellerOrgNumber(landlord({ org_number: null, invoice_show_org_number: true }), tenant(), rent())).toBeNull()
  })
})

describe('the QR code that carries the number', () => {
  const qr = (company: CompanySettings) => resolveInvoicePaymentQr({ invoice: rent(), company, customer: tenant(), lang: 'sv' })

  it('says why there is none', () => {
    expect(qr(landlord())).toEqual({ kind: null, mode: 'auto', reason: 'org_number_hidden' })
    expect(qr(landlord({ invoice_qr_mode: 'bank_app' }))).toMatchObject({ reason: 'org_number_hidden' })
    // A company without a number is told that, not that it is hidden.
    expect(qr(landlord({ org_number: null }))).toMatchObject({ reason: 'no_org_number' })
  })

  it('leaves a code that does not carry it alone', () => {
    expect(qr(landlord({ swish: '1234567890', invoice_show_swish: true })).kind).toBe('swish')
  })
})

describe('mayHideSellerOrgNumber: who gets the switch', () => {
  it('an enskild firma without VAT registration, and no one else', () => {
    expect(mayHideSellerOrgNumber(landlord())).toBe(true)
    expect(mayHideSellerOrgNumber(landlord({ vat_registered: true }))).toBe(false)
    expect(mayHideSellerOrgNumber(landlord({ vat_registered: undefined }))).toBe(false)
    expect(mayHideSellerOrgNumber(landlord({ entity_type: undefined }))).toBe(false)
    expect(mayHideSellerOrgNumber(landlord({ entity_type: 'ideell_forening' }))).toBe(false)
  })
})
