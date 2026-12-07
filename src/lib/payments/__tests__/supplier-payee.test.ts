import { describe, expect, it } from 'vitest'
import { luhnCheckDigit } from '@/lib/bankgiro/luhn'
import {
  formatPayeeLabel,
  GIRO_MESSAGE_MAX,
  giroMessage,
  resolvePaymentReference,
  resolveSupplierPayee,
} from '@/lib/payments/supplier-payee'

// Luhn-valid fixtures built from the same check-digit routine the validators use.
const VALID_BG = '5050-1055' // Skatteverket's bankgiro; known Luhn-valid
const VALID_PG = `123456${luhnCheckDigit('123456')}`
const VALID_OCR = `1234567${luhnCheckDigit('1234567')}`

const emptySource = {
  bankgiro: null,
  plusgiro: null,
  bank_account: null,
  clearing_number: null,
  account_number: null,
}

describe('resolveSupplierPayee', () => {
  it('resolves a valid bankgiro first', () => {
    const result = resolveSupplierPayee({
      ...emptySource,
      bankgiro: VALID_BG,
      plusgiro: VALID_PG,
      clearing_number: '3300',
      account_number: '1234567',
    })
    expect(result).toEqual({ ok: true, payee: { type: 'bankgiro', bankgiro: '50501055' } })
  })

  it('fails on an invalid bankgiro instead of falling through to plusgiro', () => {
    const result = resolveSupplierPayee({
      ...emptySource,
      bankgiro: '1234-5678',
      plusgiro: VALID_PG,
    })
    expect(result).toEqual({ ok: false, reason: 'payee_invalid' })
  })

  it('resolves plusgiro when no bankgiro is set', () => {
    const result = resolveSupplierPayee({ ...emptySource, plusgiro: VALID_PG })
    expect(result).toEqual({ ok: true, payee: { type: 'plusgiro', plusgiro: VALID_PG } })
  })

  it('resolves structured clearing + account columns', () => {
    const result = resolveSupplierPayee({
      ...emptySource,
      clearing_number: '3300',
      account_number: '000123456',
    })
    expect(result).toEqual({
      ok: true,
      payee: { type: 'bank_account', clearing: '3300', account: '000123456' },
    })
  })

  it('rejects an invalid clearing in the structured columns', () => {
    const result = resolveSupplierPayee({
      ...emptySource,
      clearing_number: '12',
      account_number: '1234567',
    })
    expect(result).toEqual({ ok: false, reason: 'payee_invalid' })
  })

  it('judges the account with its clearing, by the definition the payment file resolves with', () => {
    // Invented numbers. 11 digits are a payee only when they repeat the
    // 4-digit clearing (stripped by the generator); otherwise no file can
    // carry them, so the batch preview must say payee_invalid up front.
    expect(
      resolveSupplierPayee({ ...emptySource, clearing_number: '1708', account_number: '17082042825' }),
    ).toEqual({ ok: true, payee: { type: 'bank_account', clearing: '1708', account: '17082042825' } })
    expect(
      resolveSupplierPayee({ ...emptySource, clearing_number: '5037', account_number: '96123456789' }),
    ).toEqual({ ok: false, reason: 'payee_invalid' })
    expect(resolveSupplierPayee({ ...emptySource, bank_account: '5037-96123456789' })).toEqual({
      ok: false,
      reason: 'payee_invalid',
    })
    // A 5-digit clearing with a 10-digit account is a payee: supplier files
    // are pain.001 only, which has no fixed-width account field.
    expect(
      resolveSupplierPayee({ ...emptySource, clearing_number: '83279', account_number: '9612345678' }),
    ).toEqual({ ok: true, payee: { type: 'bank_account', clearing: '83279', account: '9612345678' } })
  })

  it('parses free-text bank_account with an explicit separator', () => {
    const result = resolveSupplierPayee({ ...emptySource, bank_account: '3300-123 456 789' })
    expect(result).toEqual({
      ok: true,
      payee: { type: 'bank_account', clearing: '3300', account: '123456789' },
    })
  })

  it('accepts a 5-digit Swedbank clearing in free text', () => {
    const result = resolveSupplierPayee({ ...emptySource, bank_account: '83279 123456789' })
    expect(result).toEqual({
      ok: true,
      payee: { type: 'bank_account', clearing: '83279', account: '123456789' },
    })
  })

  it('refuses an ambiguous free-text digit blob', () => {
    const result = resolveSupplierPayee({ ...emptySource, bank_account: '83279123456789' })
    expect(result).toEqual({ ok: false, reason: 'payee_invalid' })
  })

  it('reports payee_missing when nothing is set', () => {
    expect(resolveSupplierPayee(emptySource)).toEqual({ ok: false, reason: 'payee_missing' })
  })

  it('treats whitespace-only fields as missing', () => {
    expect(resolveSupplierPayee({ ...emptySource, bankgiro: '  ' })).toEqual({
      ok: false,
      reason: 'payee_missing',
    })
  })
})

describe('formatPayeeLabel', () => {
  it('formats each payee type', () => {
    expect(formatPayeeLabel({ type: 'bankgiro', bankgiro: '50501055' })).toBe('BG 5050-1055')
    expect(formatPayeeLabel({ type: 'plusgiro', plusgiro: '1234567' })).toBe('PG 123456-7')
    expect(formatPayeeLabel({ type: 'bank_account', clearing: '3300', account: '123456789' })).toBe(
      '3300 123456789',
    )
  })
})

describe('resolvePaymentReference', () => {
  it('uses a Luhn-valid OCR as a structured reference', () => {
    const { reference, ocrInvalid } = resolvePaymentReference({
      payment_reference: VALID_OCR,
      supplier_invoice_number: 'F-1001',
    })
    expect(reference).toEqual({ type: 'ocr', value: VALID_OCR })
    expect(ocrInvalid).toBe(false)
  })

  it('strips formatting from the OCR before validating', () => {
    const { reference } = resolvePaymentReference({
      payment_reference: ` ${VALID_OCR.slice(0, 4)} ${VALID_OCR.slice(4)} `,
      supplier_invoice_number: 'F-1001',
    })
    expect(reference).toEqual({ type: 'ocr', value: VALID_OCR })
  })

  // A factored invoice asks the payer to quote the factoring company's own
  // reference, which has no OCR check digit: the receiver matches the payment
  // by that text, not by the supplier's invoice number.
  it('sends a reference that fails the OCR check as the message, with a warning', () => {
    const { reference, ocrInvalid } = resolvePaymentReference({
      payment_reference: '1234568',
      supplier_invoice_number: 'F-1001',
    })
    expect(reference).toEqual({ type: 'invoice_number', value: '1234568' })
    expect(ocrInvalid).toBe(true)
  })

  it('sends a reference with letters and spaces as it is written, trimmed', () => {
    const { reference, ocrInvalid } = resolvePaymentReference({
      payment_reference: '  Ref 86-72 077  ',
      supplier_invoice_number: 'F-1001',
    })
    expect(reference).toEqual({ type: 'invoice_number', value: 'Ref 86-72 077' })
    expect(ocrInvalid).toBe(true)
  })

  it('falls back to the invoice number without a warning when no OCR is set', () => {
    const { reference, ocrInvalid } = resolvePaymentReference({
      payment_reference: null,
      supplier_invoice_number: 'F-1001',
    })
    expect(reference).toEqual({ type: 'invoice_number', value: 'F-1001' })
    expect(ocrInvalid).toBe(false)
  })

  // crm#1039: a supplier invoice may lack the supplier's number.
  it('pays a number-less invoice by its valid OCR', () => {
    const { reference, ocrInvalid } = resolvePaymentReference({
      payment_reference: VALID_OCR,
      supplier_invoice_number: null,
    })
    expect(reference).toEqual({ type: 'ocr', value: VALID_OCR })
    expect(ocrInvalid).toBe(false)
  })

  it('has no reference without a payment reference and without a number, never an empty message', () => {
    expect(resolvePaymentReference({ payment_reference: null, supplier_invoice_number: null }))
      .toEqual({ reference: null, ocrInvalid: false })
    expect(resolvePaymentReference({ payment_reference: '   ', supplier_invoice_number: null }))
      .toEqual({ reference: null, ocrInvalid: false })
  })

  it('pays a number-less invoice by a reference that fails the OCR check', () => {
    expect(resolvePaymentReference({ payment_reference: '1234568', supplier_invoice_number: null }))
      .toEqual({ reference: { type: 'invoice_number', value: '1234568' }, ocrInvalid: true })
  })

  // crm#1875: a 27-character invoice number went to the bankgiro as is, and the
  // payment provider refused it every time (a giro message is 1 to 25 characters).
  it('keeps the invoice-number message within the giro message field', () => {
    const { reference } = resolvePaymentReference({
      payment_reference: null,
      supplier_invoice_number: 'ABC/26/123456-7890/1/123456',
    })
    expect(reference).toEqual({ type: 'invoice_number', value: 'ABC/26/123456-7890/1/1234' })
    expect([...reference!.value].length).toBeLessThanOrEqual(GIRO_MESSAGE_MAX)
  })

  it('cuts a reference that fails the OCR check the same way, and never leaves a trailing space', () => {
    const { reference, ocrInvalid } = resolvePaymentReference({
      payment_reference: '  Faktura 2026 nummer 0001 2345  ',
      supplier_invoice_number: 'F-1001',
    })
    expect(reference).toEqual({ type: 'invoice_number', value: 'Faktura 2026 nummer 0001' })
    expect(ocrInvalid).toBe(true)
  })

  it('leaves an invoice number of 25 characters or fewer as it is', () => {
    const number = 'ÅÄÖ-1234567890123456789/X'
    expect([...number].length).toBe(GIRO_MESSAGE_MAX)
    expect(resolvePaymentReference({ payment_reference: null, supplier_invoice_number: number }).reference)
      .toEqual({ type: 'invoice_number', value: number })
  })
})

describe('giroMessage', () => {
  it('counts characters, not UTF-16 units, and trims both ends', () => {
    expect(giroMessage('  F-1001  ')).toBe('F-1001')
    expect(giroMessage('😀'.repeat(30))).toBe('😀'.repeat(GIRO_MESSAGE_MAX))
    expect(giroMessage('   ')).toBe('')
  })

  it('composes decomposed letters first, so they count once and are never split', () => {
    const composed = 'Faktura Göteborg Södra 12'
    expect([...composed].length).toBe(GIRO_MESSAGE_MAX)
    expect(giroMessage(composed.normalize('NFD'))).toBe(composed)
    expect(giroMessage(`${'x'.repeat(24)}Ö1`.normalize('NFD'))).toBe(`${'x'.repeat(24)}Ö`)
  })
})
