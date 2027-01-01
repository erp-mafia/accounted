/**
 * What is left of a part-paid invoice is one amount wherever it is asked for,
 * and the payment of that amount closes the invoice to the öre. An invoice of
 * 999,75 kr asks for 1 000 kr; with 500 kr paid the books have 499,75 open
 * and 500 kr is left to pay. All figures are made up.
 *
 * The öre are on 3740 from one of two verifikat, never both: the invoice's own
 * (1510 then stands at 1 000 and carries 500 of it), or the last payment's.
 */
import { describe, expect, it } from 'vitest'
import { makeCompanySettings, makeInvoice } from '@/tests/helpers'
import type { Invoice } from '@/types'
import { buildInvoicePaymentLines } from '@/lib/bookkeeping/invoice-entries'
import { getAmountToPay, getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { proposePaymentLines } from '@/lib/bookkeeping/propose-payment-lines'
import { collectionClaim } from '@/lib/collections/eligibility'
import { sumOre } from '@/lib/money'
import { invoiceAmountDue, openAmountAsked } from '../amount-due'
import { planInvoicePayment, planInvoicePaymentForLines } from '../apply-invoice-payment'
import { invoiceMailboxPayment } from '../digital-mailbox-send'
import { oreBesideAmount } from '../paid-by-customer'
import { resolveInvoicePaymentQr } from '../payment-qr'
import { resolvePdfPaidState } from '../pdf/payment-area'

const company = makeCompanySettings({
  company_name: 'Testbolaget AB',
  org_number: '5566778899',
  bankgiro: '5050-1055',
  plusgiro: null,
  swish: '1234567890',
  invoice_show_swish: true,
  invoice_qr_mode: 'auto',
  ore_rounding: true,
})

const partPaid = (overrides: Partial<Invoice>): Invoice =>
  makeInvoice({
    status: 'partially_paid',
    invoice_number: '1042',
    invoice_date: '2026-10-01',
    due_date: '2026-10-31',
    currency: 'SEK',
    ore_rounding: null,
    deduction_total: 0,
    journal_entry_id: 'je-sale',
    ...overrides,
  })

/** The bank row, and what 1510 and 3740 get (credit less debit), of a payment's rows. */
function booked(rows: Array<{ account_number: string; debit_amount: number; credit_amount: number }>) {
  const net = (account?: string) =>
    sumOre(rows.filter((row) => account === undefined || row.account_number === account).map((row) => row.credit_amount - row.debit_amount))
  expect(net()).toBe(0)
  return { bank: -net('1930') || 0, receivable: net('1510'), ore: net('3740') || 0 }
}

/** Every place that asks a customer for the rest. */
function asks(invoice: Invoice): Record<string, number | undefined> {
  const toPay = getAmountToPay(invoice, company).toPay
  const qr = (customer_type: 'swedish_business' | 'individual') => {
    const code = resolveInvoicePaymentQr({ invoice, company, customer: { customer_type }, lang: 'sv' })
    return code.kind === null ? undefined : code.amount
  }
  return {
    'payment link, Autogiro': invoiceAmountDue(invoice, company),
    'PDF, Kvar att betala': resolvePdfPaidState(invoice, 'invoice', false, toPay, company)?.remainingAmount,
    'bank app QR': qr('swedish_business'),
    'Swish QR': qr('individual'),
    'digital mailbox': invoiceMailboxPayment(invoice, company, 'sv')?.amount,
    'reminder, debt collection': collectionClaim({ ...invoice, deduction_total: invoice.deduction_total ?? null }, true).remaining,
    'bank matching': openAmountAsked(invoice),
  }
}

/** The rows "Markera som betald" books the rest with when it is given none. */
const markPaidRows = (invoice: Invoice, carried_sek: number | null) =>
  buildInvoicePaymentLines(
    { ...invoice, carried_sek },
    undefined,
    '1930',
    undefined,
    undefined,
    // The payment books the öre when the issue did not (paymentOreRoundingOf).
    carried_sek === null ? { company: { ore_rounding: true } } : undefined,
  ).lines

/** The rows the payment dialog proposes, as it sends them. */
const dialogRows = (invoice: Invoice, carried_sek: number | null) =>
  proposePaymentLines({
    invoice: { ...invoice, carried_sek } as Parameters<typeof proposePaymentLines>[0]['invoice'],
    accountingMethod: 'accrual',
    entityType: 'aktiebolag',
    paymentAccount: '1930',
    companyOreRounding: true,
  }).map((row) => ({
    account_number: row.account_number,
    debit_amount: Number(row.debit_amount) || 0,
    credit_amount: Number(row.credit_amount) || 0,
  }))

const books = (invoice: Invoice, carried_sek: number | null) => ({
  dialog: booked(dialogRows(invoice, carried_sek)),
  markPaid: booked(markPaidRows(invoice, carried_sek)),
})

describe('what is left of a part-paid invoice with öresavrundning', () => {
  it.each([
    { name: 'rounded up', total: 999.75, paid: 500, open: 499.75, left: 500 },
    { name: 'rounded down', total: 1000.4, paid: 500, open: 500.4, left: 500 },
    { name: 'first part paid with öre', total: 999.75, paid: 499.75, open: 500, left: 500.25 },
    { name: 'two thirds paid', total: 999.75, paid: 666.66, open: 333.09, left: 333.34 },
    { name: 'a ROT deduction', total: 1250.49, deduction: 625, paid: 300, open: 325.49, left: 325 },
  ])('$name: $total with $paid paid asks for $left everywhere, and paying it closes 1510', ({ total, deduction = 0, paid, open, left }) => {
    const invoice = partPaid({ total, deduction_total: deduction, paid_amount: paid, remaining_amount: open })

    const asked = asks(invoice)
    expect(asked).toEqual(Object.fromEntries(Object.keys(asked).map((place) => [place, left])))
    // With what was paid it is the amount the invoice asked for.
    expect(sumOre([paid, left])).toBe(getAmountToPay(invoice, company).toPay)

    // The invoice's verifikat left the öre to the payment: 1510 has the open amount.
    const byPayment = { bank: left, receivable: open, ore: sumOre([left, -open]) }
    expect(books(invoice, null)).toEqual({ dialog: byPayment, markPaid: byPayment })
    // The invoice's verifikat booked them: 1510 has what is left to pay, and there is nothing for 3740.
    const byIssue = { bank: left, receivable: left, ore: 0 }
    expect(books(invoice, left)).toEqual({ dialog: byIssue, markPaid: byIssue })

    // Once it is paid, the payment reads as what came in: the invoice says that all it asked for is paid.
    for (const carried of [null, left]) {
      const ore = oreBesideAmount(open, [open], markPaidRows(invoice, carried), getDisplayTotal(invoice, company).roundingDelta)
      expect(sumOre([paid, open, ore])).toBe(getAmountToPay(invoice, company).toPay)
    }

    // The door that the dialog sends its rows to closes the invoice with them.
    for (const carried of [null, left]) {
      expect(planInvoicePaymentForLines(invoice, left, dialogRows(invoice, carried), 'SEK', carried)).toMatchObject({
        ok: true,
        plan: { newRemaining: 0, newStatus: 'paid' },
      })
    }

    // The amount asked for and the exact rest both settle the invoice when they arrive on the bank.
    for (const arrived of [left, open]) {
      expect(planInvoicePayment(invoice, arrived, { absorbOreRounding: true })).toMatchObject({
        ok: true,
        plan: { newRemaining: 0, newStatus: 'paid' },
      })
    }
  })

  it('öre that one of its payments has taken are not asked for again', () => {
    // 500 and 500 paid, and the first of them undone: the other took 499,75 off the invoice and has the 0,25.
    const invoice = { ...partPaid({ total: 999.75, paid_amount: 499.75, remaining_amount: 500 }), payment_ore: 0.25 }

    // A reminder counts a payment by what it took off the invoice, as the debt collector is told of it.
    const { 'reminder, debt collection': _reminder, ...asked } = asks(invoice)
    expect(asked).toEqual(Object.fromEntries(Object.keys(asked).map((place) => [place, 500])))
    // 1510 has 500 of the invoice, whichever verifikat booked the öre.
    const closed = { bank: 500, receivable: 500, ore: 0 }
    for (const carried of [null, 500]) expect(books(invoice, carried)).toEqual({ dialog: closed, markPaid: closed })
  })

  it('an invoice that asks for its exact total has its exact rest left', () => {
    const invoice = partPaid({ total: 999.75, ore_rounding: false, paid_amount: 500, remaining_amount: 499.75 })

    const asked = asks(invoice)
    expect(asked).toEqual(Object.fromEntries(Object.keys(asked).map((place) => [place, 499.75])))
    expect(books(invoice, null).dialog).toEqual({ bank: 499.75, receivable: 499.75, ore: 0 })
  })

  it('credited in part, the rest is asked for and paid to the öre', () => {
    // 999,75 with 299,93 credited and 200 paid. A reminder is not written for it, so its figure is not read.
    const invoice = partPaid({ total: 999.75, paid_amount: 200, remaining_amount: 499.82 })

    const { 'reminder, debt collection': _reminder, ...asked } = asks(invoice)
    expect(asked).toEqual(Object.fromEntries(Object.keys(asked).map((place) => [place, 499.82])))
    expect(books(invoice, null).dialog).toEqual({ bank: 499.82, receivable: 499.82, ore: 0 })
    // The issue verifikat booked the öre: 1510 gives up what it carries, and 3740 gives them back.
    const atIssue = { bank: 499.82, receivable: 500.07, ore: -0.25 }
    expect(books(invoice, 500.07)).toEqual({ dialog: atIssue, markPaid: atIssue })
  })
})
