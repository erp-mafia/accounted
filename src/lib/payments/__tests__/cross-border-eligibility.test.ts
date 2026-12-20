import { describe, expect, it } from 'vitest'
import { ABROAD_PAYMENT_SEK_LIMIT, evaluateForeignInvoiceForBank, evaluateInvoiceForBatch } from '../batch-eligibility'
import { foreignPaymentMessage, formatForeignPayeeLabel, resolveForeignPayee } from '../supplier-payee'
import { crossBorderPaymentsAdmitted } from '../orders/pilot'

// The IBAN Registry's own examples: the German one as the payee abroad, the Swedish one as an account at home.
const DE_IBAN = 'DE89370400440532013000'
const SE_IBAN = 'SE4550000000058398257466'

const card = {
  iban: 'DE89 3704 0044 0532 0130 00',
  bic: 'cobadeffxxx',
  bank_name: ' Commerzbank ',
  address_line1: 'Hauptstrasse 1',
  address_line2: 'Hinterhaus',
  postal_code: '10115',
  city: 'Berlin',
  country: 'de',
}

const invoice = {
  id: 'inv-1',
  status: 'approved',
  approved_at: '2026-11-20T08:00:00Z',
  due_date: '2026-12-15',
  remaining_amount: 130,
  currency: 'EUR',
  exchange_rate: 11.07,
  is_credit_note: false,
  payment_reference: 'RF18539007547034',
  supplier_invoice_number: '2026-118',
}

describe('resolveForeignPayee', () => {
  it('takes a foreign IBAN with its BIC, bank name and whole address from the card, normalised', () => {
    expect(resolveForeignPayee(card)).toEqual({
      ok: true,
      payee: {
        iban: DE_IBAN,
        bic: 'COBADEFFXXX',
        bankName: 'Commerzbank',
        address: { street: 'Hauptstrasse 1, Hinterhaus', postalCode: '10115', city: 'Berlin', country: 'DE' },
      },
    })
  })

  it('names everything a payment abroad still lacks, and never takes a Swedish account or a country name', () => {
    expect(resolveForeignPayee({ iban: SE_IBAN, bic: null, bank_name: '', address_line1: null, postal_code: null, city: null, country: 'Sverige' })).toEqual({
      ok: false,
      reason: 'payee_abroad_incomplete',
      missing: ['iban', 'bic', 'bank_name', 'address'],
    })
    expect(resolveForeignPayee({ ...card, country: 'Germany' })).toMatchObject({ ok: false, missing: ['address'] })
    expect(resolveForeignPayee({ ...card, iban: 'DE00370400440532013000' })).toMatchObject({ ok: false, missing: ['iban'] })
  })

  it('labels the payee by IBAN in groups of four and BIC', () => {
    expect(formatForeignPayeeLabel({ iban: DE_IBAN, bic: 'COBADEFFXXX' })).toBe('DE89 3704 0044 0532 0130 00 (COBADEFFXXX)')
  })
})

describe('foreignPaymentMessage', () => {
  it('carries the reference as the supplier wrote it, else the invoice number, at most 140 characters', () => {
    expect(foreignPaymentMessage(invoice)).toBe('RF18539007547034')
    expect(foreignPaymentMessage({ ...invoice, payment_reference: '  ' })).toBe('2026-118')
    expect(foreignPaymentMessage({ payment_reference: 'x'.repeat(200), supplier_invoice_number: null })).toHaveLength(140)
    expect(foreignPaymentMessage({ payment_reference: null, supplier_invoice_number: null })).toBe('')
  })

  it('names a text the bank would refuse as too short, under six characters, as the invoice it is', () => {
    expect(foreignPaymentMessage({ payment_reference: null, supplier_invoice_number: '12345' })).toBe('Invoice 12345')
    expect(foreignPaymentMessage({ payment_reference: ' 4711 ', supplier_invoice_number: '2026-118' })).toBe('Invoice 4711')
    expect(foreignPaymentMessage({ payment_reference: null, supplier_invoice_number: '7' })).toBe('Invoice 7')
    // Six are taken as they are.
    expect(foreignPaymentMessage({ payment_reference: null, supplier_invoice_number: '123456' })).toBe('123456')
    expect(foreignPaymentMessage({ payment_reference: 'RF18 53', supplier_invoice_number: null })).toBe('RF18 53')
  })
})

describe('evaluateForeignInvoiceForBank', () => {
  const options = { today: '2026-12-01' }

  it('pays the remainder in the invoice currency to the payee abroad, on the due date', () => {
    const evaluation = evaluateForeignInvoiceForBank(invoice, card, options)
    expect(evaluation).toMatchObject({
      eligible: true,
      defaults: { amount: 130, payment_date: '2026-12-15' },
      payee: { iban: DE_IBAN, bic: 'COBADEFFXXX' },
      message: 'RF18539007547034',
      warnings: [],
    })
  })

  it('holds the same open, payable and attest rules as every channel', () => {
    expect(evaluateForeignInvoiceForBank({ ...invoice, is_credit_note: true }, card, options)).toMatchObject({ eligible: false, reason: 'credit_note' })
    expect(evaluateForeignInvoiceForBank({ ...invoice, status: 'paid' }, card, options)).toMatchObject({ eligible: false, reason: 'not_payable' })
    expect(evaluateForeignInvoiceForBank({ ...invoice, remaining_amount: 0 }, card, options)).toMatchObject({ eligible: false, reason: 'nothing_remaining' })
    expect(evaluateForeignInvoiceForBank({ ...invoice, payee_hold: 'payee_unconfirmed' }, card, options)).toMatchObject({ eligible: false, reason: 'payee_unconfirmed' })
    expect(evaluateForeignInvoiceForBank(invoice, card, { ...options, attestBlocked: new Set(['inv-1']) })).toMatchObject({ eligible: false, reason: 'attest_required' })
    expect(evaluateForeignInvoiceForBank(invoice, card, { ...options, paymentBooked: new Set(['inv-1']) })).toMatchObject({ eligible: false, reason: 'payment_already_booked' })
    expect(evaluateForeignInvoiceForBank({ ...invoice, approved_at: null }, card, options)).toMatchObject({ eligible: true, warnings: ['unattested'] })
  })

  it('refuses an incomplete card, a missing reference and rate, and a payment above the reporting limit', () => {
    expect(evaluateForeignInvoiceForBank(invoice, { ...card, bic: null }, options)).toMatchObject({ eligible: false, reason: 'payee_abroad_incomplete', missing: ['bic'] })
    expect(evaluateForeignInvoiceForBank({ ...invoice, payment_reference: null, supplier_invoice_number: null }, card, options)).toMatchObject({
      eligible: false,
      reason: 'reference_missing',
    })
    expect(evaluateForeignInvoiceForBank({ ...invoice, exchange_rate: null }, card, options)).toMatchObject({ eligible: false, reason: 'abroad_rate_missing' })
    const justOver = Math.ceil((ABROAD_PAYMENT_SEK_LIMIT + 1) / 11.07)
    expect(evaluateForeignInvoiceForBank({ ...invoice, remaining_amount: justOver }, card, options)).toMatchObject({ eligible: false, reason: 'abroad_over_reporting_limit' })
  })

  it('sends a short invoice number as a message the bank takes, and leaves a payment at home with the bare number', () => {
    const short = { ...invoice, payment_reference: null, supplier_invoice_number: '12345' }
    expect(evaluateForeignInvoiceForBank(short, card, options)).toMatchObject({ eligible: true, message: 'Invoice 12345' })
    const atHome = { bankgiro: '5050-1055', plusgiro: null, bank_account: null, city: 'Solna' }
    expect(evaluateInvoiceForBatch({ ...short, currency: 'SEK' }, atHome, options)).toMatchObject({ eligible: true, reference: { type: 'invoice_number', value: '12345' } })
  })

  it('leaves the payment file as it was: another currency stays foreign_currency there', () => {
    expect(evaluateInvoiceForBatch(invoice, { bankgiro: null, plusgiro: null, bank_account: null }, options)).toEqual({ eligible: false, reason: 'foreign_currency' })
  })
})

describe('crossBorderPaymentsAdmitted', () => {
  it('is off unless the pilot names the company or everyone', () => {
    expect(crossBorderPaymentsAdmitted('c-1', {})).toBe(false)
    expect(crossBorderPaymentsAdmitted('c-1', { OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS: ' ' })).toBe(false)
    expect(crossBorderPaymentsAdmitted('c-1', { OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS: 'c-2, c-1' })).toBe(true)
    expect(crossBorderPaymentsAdmitted('c-3', { OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS: 'c-2,c-1' })).toBe(false)
    expect(crossBorderPaymentsAdmitted('c-3', { OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS: '*' })).toBe(true)
  })
})
