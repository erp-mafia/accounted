/**
 * The bank-app payment code for a payment the company makes itself: a
 * supplier invoice, or a payment in to the skattekonto. The same UsingQR
 * payload the customer invoices print (lib/bankgiro/using-qr.ts), paying
 * only the giro on the supplier card, never a second payment.
 */
import { describe, expect, it } from 'vitest'
import {
  BANK_APP_QR_FIXABLE,
  skattekontoBankAppQr,
  skattekontoBankAppQrDay,
  skattekontoPaymentQrDay,
  supplierInvoiceBankAppQr,
  type BankAppQrSupplier,
  type BankAppQrSupplierInvoice,
  type SupplierInvoiceBankAppQrContext,
} from '@/lib/payments/bank-app-qr'

const invoice = (overrides: Partial<BankAppQrSupplierInvoice> = {}): BankAppQrSupplierInvoice => ({
  status: 'registered',
  currency: 'SEK',
  remaining_amount: 6250,
  due_date: '2026-12-30',
  payment_reference: '102343',
  supplier_invoice_number: 'F-55012',
  is_credit_note: false,
  auto_debit: false,
  bank_entered_at: null,
  ...overrides,
})

const supplier = (overrides: Partial<BankAppQrSupplier> = {}): BankAppQrSupplier => ({
  name: 'Leverantören AB',
  org_number: '5566778899',
  bankgiro: '9020-0114',
  plusgiro: null,
  bank_account: null,
  clearing_number: null,
  account_number: null,
  ...overrides,
})

/** Nothing holds the invoice for its bank details or its attest; today is before its due date. */
const CONTEXT: SupplierInvoiceBankAppQrContext = { payeeHold: null, waitsForAttest: false, paymentBooked: false, today: '2026-12-01' }

function code(
  inv: BankAppQrSupplierInvoice,
  sup: BankAppQrSupplier | null,
  context: Partial<SupplierInvoiceBankAppQrContext> = {},
) {
  return supplierInvoiceBankAppQr(inv, sup, { ...CONTEXT, ...context })
}

function payloadOf(result: ReturnType<typeof supplierInvoiceBankAppQr>): Record<string, unknown> {
  expect(result.ok).toBe(true)
  return JSON.parse((result as { payload: string }).payload) as Record<string, unknown>
}

describe('supplierInvoiceBankAppQr', () => {
  it('writes the UsingQR payment for what is left to pay, to the card bankgiro, with the OCR and the due date', () => {
    const result = code(invoice(), supplier())
    expect(result).toEqual({
      ok: true,
      payload:
        '{"uqr":1,"tp":1,"nme":"Leverant\\u00f6ren AB","cid":"556677-8899","iref":"102343","ddt":"20261230","due":6250,"pt":"BG","acc":"9020-0114"}',
      payee: 'Leverantören AB',
      account: 'BG 9020-0114',
      reference: '102343',
      amount: 6250,
      date: '2026-12-30',
    })
  })

  it('pays the remainder of a partly paid invoice, rounded to the öre', () => {
    const result = code(invoice({ status: 'partially_paid', remaining_amount: '1250.004' }), supplier())
    expect(payloadOf(result).due).toBe(1250)
  })

  it('pays the card plusgiro when the card has no bankgiro', () => {
    const result = code(invoice(), supplier({ bankgiro: null, plusgiro: '123455' }))
    expect(payloadOf(result)).toMatchObject({ pt: 'PG', acc: '12345-5' })
    expect(result).toMatchObject({ account: 'PG 12345-5' })
  })

  it('carries a reference that fails its check digit as written, and the invoice number without one, as a payment file does', () => {
    expect(payloadOf(code(invoice({ payment_reference: '102344' }), supplier())).iref).toBe('102344')
    expect(payloadOf(code(invoice({ payment_reference: null }), supplier())).iref).toBe('F-55012')
  })

  it('gives no code while the invoice is held for bank details nobody confirmed or a person rejected', () => {
    // The card pays BG 9020-0114, the invoice states another bankgiro: the
    // payment file and Betala via banken refuse it, and so does the code.
    for (const payeeHold of ['payee_unconfirmed', 'payee_rejected'] as const) {
      expect(code(invoice(), supplier(), { payeeHold }), payeeHold).toEqual({ ok: false, reason: 'payee_held' })
    }
    expect(BANK_APP_QR_FIXABLE.has('payee_held')).toBe(true)
  })

  it('gives no code while the books hold a payment the invoice does not know of, and says why', () => {
    expect(code(invoice(), supplier(), { paymentBooked: true })).toEqual({ ok: false, reason: 'payment_already_booked' })
    expect(BANK_APP_QR_FIXABLE.has('payment_already_booked')).toBe(true)
  })

  it('gives no code while the attest policy holds the invoice back from payment, and says why', () => {
    // The payment file and Betala via banken leave such an invoice out
    // (attest_required); the code waits for the same attest.
    expect(code(invoice({ status: 'overdue' }), supplier(), { waitsForAttest: true })).toEqual({
      ok: false,
      reason: 'attest_required',
    })
    expect(BANK_APP_QR_FIXABLE.has('attest_required')).toBe(true)
    // Attested, or no attest step: the code as before.
    expect(code(invoice({ status: 'overdue' }), supplier(), { waitsForAttest: false }).ok).toBe(true)
  })

  it('pays the card once nothing holds the invoice, and never an account only the invoice states', () => {
    // Confirmed without moving the card: a bank payment pays the card, as the code does.
    expect(payloadOf(code(invoice(), supplier())).acc).toBe('9020-0114')
    expect(code(invoice(), supplier({ bankgiro: null }))).toEqual({ ok: false, reason: 'payee_missing' })
  })

  it('asks for the day a payment file pays: the due date, or today for an overdue invoice', () => {
    expect(code(invoice({ due_date: '2026-12-30' }), supplier())).toMatchObject({ ok: true, date: '2026-12-30' })
    // Due on Saturday 2026-12-12: the banking day before.
    expect(code(invoice({ due_date: '2026-12-12' }), supplier())).toMatchObject({ ok: true, date: '2026-12-11' })
    const overdue = code(invoice({ status: 'overdue', due_date: '2026-11-15' }), supplier(), { today: '2026-12-01' })
    expect(overdue).toMatchObject({ ok: true, date: '2026-12-01' })
    expect(payloadOf(overdue).ddt).toBe('20261201')
  })

  it('says what the person can fix on the supplier card', () => {
    expect(code(invoice(), supplier({ bankgiro: null }))).toEqual({ ok: false, reason: 'payee_missing' })
    expect(code(invoice(), null)).toEqual({ ok: false, reason: 'payee_missing' })
    expect(code(invoice(), supplier({ bankgiro: '9020-0115' }))).toEqual({ ok: false, reason: 'payee_invalid' })
    expect(code(invoice(), supplier({ org_number: ' ' }))).toEqual({ ok: false, reason: 'no_org_number' })
    expect(
      code(invoice({ payment_reference: null, supplier_invoice_number: null }), supplier()),
    ).toEqual({ ok: false, reason: 'reference_missing' })
    expect(code(invoice({ due_date: null }), supplier())).toEqual({ ok: false, reason: 'incomplete' })
    for (const reason of ['payee_missing', 'payee_invalid', 'payee_bank_account', 'no_org_number', 'reference_missing'] as const) {
      expect(BANK_APP_QR_FIXABLE.has(reason)).toBe(true)
    }
  })

  it('gives a card with a bank account only no code, and says so: bank apps pay a code to a giro', () => {
    const result = code(invoice(), supplier({ bankgiro: null, clearing_number: '3300', account_number: '000123456' }))
    expect(result).toEqual({ ok: false, reason: 'payee_bank_account' })
  })

  it('never invites a second payment, a credit note or another currency, and says nothing about it', () => {
    const cases: Array<[Partial<BankAppQrSupplierInvoice>, string]> = [
      [{ status: 'paid', remaining_amount: 0 }, 'not_payable'],
      [{ status: 'credited' }, 'not_payable'],
      [{ is_credit_note: true }, 'not_payable'],
      [{ auto_debit: true }, 'not_payable'],
      [{ bank_entered_at: '2026-12-01T10:00:00Z' }, 'not_payable'],
      [{ currency: 'EUR' }, 'not_sek'],
      [{ remaining_amount: 0 }, 'nothing_due'],
      [{ remaining_amount: -100 }, 'nothing_due'],
    ]
    for (const [overrides, reason] of cases) {
      const result = code(invoice(overrides), supplier())
      expect(result, reason).toEqual({ ok: false, reason })
      expect(BANK_APP_QR_FIXABLE.has(reason as never), reason).toBe(false)
    }
  })
})

describe('skattekontoBankAppQr', () => {
  it("pays Skatteverket's bankgiro with the company's OCR, naming Skatteverket by its organisation number", () => {
    const result = skattekontoBankAppQr({ ocr: '1655446688087', amount: 12345.5, date: '2026-12-11' })
    expect(result).toEqual({
      ok: true,
      payload:
        '{"uqr":1,"tp":1,"nme":"Skatteverket","cid":"202100-5448","iref":"1655446688087","ddt":"20261211","due":12345.5,"pt":"BG","acc":"5050-1055"}',
      payee: 'Skatteverket',
      account: 'BG 5050-1055',
      reference: '1655446688087',
      amount: 12345.5,
      date: '2026-12-11',
    })
  })

  it('gives no code without an amount, and says when the OCR is missing', () => {
    expect(skattekontoBankAppQr({ ocr: '1655446688087', amount: 0, date: '2026-12-11' })).toEqual({ ok: false, reason: 'nothing_due' })
    expect(skattekontoBankAppQr({ ocr: '1655446688087', amount: null, date: '2026-12-11' })).toEqual({ ok: false, reason: 'nothing_due' })
    expect(skattekontoBankAppQr({ ocr: '', amount: 100, date: '2026-12-11' })).toEqual({ ok: false, reason: 'ocr_missing' })
    expect(skattekontoBankAppQr({ ocr: '1655446688087', amount: 100, date: null })).toEqual({ ok: false, reason: 'incomplete' })
  })
})

describe('skattekontoBankAppQrDay', () => {
  it('asks for the banking day before Skatteverket draws', () => {
    // Saturday 12 December 2026 draws: Friday the 11th pays.
    expect(skattekontoBankAppQrDay('2026-12-14', '2026-12-01')).toBe('2026-12-11')
    expect(skattekontoBankAppQrDay('2026-12-12', '2026-12-01')).toBe('2026-12-11')
  })

  it('never asks for a day before today: a bank app pays the same day', () => {
    expect(skattekontoBankAppQrDay('2026-12-14', '2026-12-14')).toBe('2026-12-14')
  })
})

describe('skattekontoPaymentQrDay', () => {
  it("asks for the bank payment's day while that day is in time", () => {
    expect(
      skattekontoPaymentQrDay({ paymentDay: '2026-12-11', lateDue: undefined, picked: false, today: '2026-12-01' }),
    ).toBe('2026-12-11')
  })

  it('asks for today on the last banking day before the due date, where the bank payment can only pay on it', () => {
    // Friday 11 December, due Monday the 14th: the bank payment's earliest day
    // is the due date itself (late), a bank app still pays on Friday.
    expect(
      skattekontoPaymentQrDay({ paymentDay: '2026-12-14', lateDue: '2026-12-14', picked: false, today: '2026-12-11' }),
    ).toBe('2026-12-11')
    // Past the due date: today, not the bank payment's next banking day.
    expect(
      skattekontoPaymentQrDay({ paymentDay: '2026-12-16', lateDue: '2026-12-14', picked: false, today: '2026-12-15' }),
    ).toBe('2026-12-15')
  })

  it('keeps a day the person picked, late or not', () => {
    expect(
      skattekontoPaymentQrDay({ paymentDay: '2026-12-14', lateDue: '2026-12-14', picked: true, today: '2026-12-11' }),
    ).toBe('2026-12-14')
  })
})
