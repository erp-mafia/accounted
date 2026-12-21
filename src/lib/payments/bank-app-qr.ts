/**
 * A bank-app payment code for a payment the company makes itself: a
 * supplier invoice or a payment in to the skattekonto. The person scans it
 * with their own bank app, which fills in the payee's giro, the amount, the
 * reference and the day, and approves the payment there. It is the way to
 * the bank that needs no bank connection: shown in the payment dialogs
 * beside Betala via banken, which signs through the connection.
 *
 * The code is the UsingQR code the customer invoices print
 * (lib/bankgiro/using-qr.ts), so it pays a bankgiro or a plusgiro only: a
 * plain bank account gets no code, as on the invoice PDF.
 *
 * What a code pays is what the app's own payment would pay:
 *   - a supplier invoice: what is left to pay, in kronor, to the giro on the
 *     supplier card, with the reference a payment file sends (the OCR when
 *     it is valid, else the reference as a message, else the supplier's
 *     invoice number, resolvePaymentReference), on the day a payment file pays it
 *     (defaultPaymentDate: the due date, today for an overdue invoice). Only
 *     the card's account, and none while the invoice is held for its bank
 *     details: bank details the invoice states that nobody has confirmed, or
 *     that a person rejected, hold every payment of it
 *     (lib/payments/payee-alerts.ts), and the payment file and Betala via
 *     banken refuse it; once nothing holds it, a bank payment pays the card
 *     where the two differ (lib/payments/orders/payee.ts). None either while
 *     the company's attest policy holds the invoice back from payment
 *     (paymentWaitsForAttest, the payment file's attest_required);
 *   - the skattekonto: Skatteverket's bankgiro 5050-1055 with the company's
 *     OCR number, the amount and the day the dialog shows, except a day the
 *     bank connection can only place late: a bank app still pays in time
 *     then (skattekontoPaymentQrDay).
 *
 * Pure and isomorphic: the dialogs build the code in the browser from what
 * they already show.
 */
import { buildUsingQrPayload, type UsingQrAccount } from '@/lib/bankgiro/using-qr'
import { formatBankgiroNumber, formatPlusgiroNumber } from '@/lib/bankgiro/luhn'
import { roundOre } from '@/lib/money'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { SKATTEKONTO_BANKGIRO, SKATTEVERKET_ORG_NUMBER } from '@/lib/skatteverket/skattekonto-ocr'
import { previousBankDayIso } from './bank-days'
import { defaultPaymentDate, PAYABLE_SUPPLIER_INVOICE_STATUSES } from './batch-eligibility'
import type { PayeeHold } from './payee-change'
import { resolvePaymentReference, resolveSupplierPayee, type SupplierPayeeSource } from './supplier-payee'

/** Why a payment gets no code. The dialogs say the ones a person can fix and hide the rest. */
export const BANK_APP_QR_PROBLEMS = [
  /** Not a payment to make now: a credit note, paid or credited, debited by the supplier, or entered at the bank already. */
  'not_payable',
  /** Nothing is left to pay. */
  'nothing_due',
  /** A code pays kronor only. */
  'not_sek',
  /** The invoice states bank details nobody has confirmed, or a person rejected: no payment until a person decides. */
  'payee_held',
  /** The attest policy holds the invoice back from payment until it is attested (paymentWaitsForAttest). */
  'attest_required',
  /** The books hold a payment verifikat the invoice does not know of: it may be paid already (unlinkedVerifikat). */
  'payment_already_booked',
  /** The supplier card has no bankgiro or plusgiro. */
  'payee_missing',
  /** The card's bankgiro or plusgiro has a wrong check digit. */
  'payee_invalid',
  /** The card has a bank account only: bank apps pay a code to a giro. */
  'payee_bank_account',
  /** The card has no organisation number, which the code must name. */
  'no_org_number',
  /** No payment reference and no invoice number to pay with. */
  'reference_missing',
  /** No OCR number for the skattekonto (the company's organisation number is missing). */
  'ocr_missing',
  /** A mandatory field of the code is missing (a due date). */
  'incomplete',
] as const

export type BankAppQrProblem = (typeof BANK_APP_QR_PROBLEMS)[number]

/** What the person sees beside the code, so they check it against their bank app. */
export interface BankAppQrPayment {
  /** The UsingQR JSON the code encodes. */
  payload: string
  payee: string
  /** The giro, as people read it: "BG 5050-1055", "PG 12345-6". */
  account: string
  reference: string
  amount: number
  /** YYYY-MM-DD. */
  date: string
}

export type BankAppQr = ({ ok: true } & BankAppQrPayment) | { ok: false; reason: BankAppQrProblem }

/** The problems a person can fix (on the supplier card or the invoice): said; the rest hide the code. */
export const BANK_APP_QR_FIXABLE: ReadonlySet<BankAppQrProblem> = new Set([
  'payee_held',
  'attest_required',
  'payment_already_booked',
  'payee_missing',
  'payee_invalid',
  'payee_bank_account',
  'no_org_number',
  'reference_missing',
  'ocr_missing',
  'incomplete',
])

function accountLabel(account: UsingQrAccount): string {
  return `${account.pt} ${account.acc}`
}

function build(
  fields: { payee: string; orgNumber: string | null | undefined; reference: string; date: string | null | undefined; amount: number },
  account: UsingQrAccount,
): BankAppQr {
  const payload = buildUsingQrPayload({
    name: fields.payee,
    orgNumber: fields.orgNumber,
    reference: fields.reference,
    dueDate: fields.date,
    amount: fields.amount,
    account,
  })
  if (!payload || !fields.date) return { ok: false, reason: 'incomplete' }
  return {
    ok: true,
    payload,
    payee: fields.payee,
    account: accountLabel(account),
    reference: fields.reference,
    amount: roundOre(fields.amount),
    date: fields.date.slice(0, 10),
  }
}

/** The supplier invoice columns the code reads. */
export interface BankAppQrSupplierInvoice {
  status: string
  currency: string | null
  remaining_amount: number | string | null
  due_date: string | null
  payment_reference: string | null
  supplier_invoice_number: string | null
  is_credit_note?: boolean | null
  auto_debit?: boolean | null
  bank_entered_at?: string | null
}

/** The supplier card columns the code reads. */
export type BankAppQrSupplier = SupplierPayeeSource & {
  name: string | null
  org_number: string | null
}

/** What the code needs besides the invoice and the card. */
export interface SupplierInvoiceBankAppQrContext {
  /**
   * What holds the invoice's payments for its bank details
   * (InvoicePayeeView.hold, GET /api/supplier-invoices/:id/payee): null once
   * read and nothing holds it. A caller that could not read it offers no code.
   */
  payeeHold: PayeeHold | null
  /**
   * The attest policy holds the invoice back from payment (waits_for_attest
   * on GET /api/supplier-invoices/:id: paymentWaitsForAttest, the payment
   * file's attest_required). A caller that could not read it offers no code.
   */
  waitsForAttest: boolean
  /**
   * The books hold a payment of the invoice that it does not know of
   * (payment_already_booked on GET /api/supplier-invoices/:id). A caller that
   * could not read it offers no code.
   */
  paymentBooked: boolean
  /** YYYY-MM-DD in Stockholm. */
  today: string
}

/** The code for paying a supplier invoice with the bank app, or why there is none. See the module comment. */
export function supplierInvoiceBankAppQr(
  invoice: BankAppQrSupplierInvoice,
  supplier: BankAppQrSupplier | null | undefined,
  { payeeHold, waitsForAttest, paymentBooked, today }: SupplierInvoiceBankAppQrContext,
): BankAppQr {
  // Never a second payment: a credit note, an invoice the supplier debits
  // itself, or one the person already entered at the bank by hand.
  if (
    invoice.is_credit_note ||
    invoice.auto_debit ||
    invoice.bank_entered_at ||
    !(PAYABLE_SUPPLIER_INVOICE_STATUSES as readonly string[]).includes(invoice.status)
  ) {
    return { ok: false, reason: 'not_payable' }
  }
  if (!isLedgerCurrency(invoice.currency)) return { ok: false, reason: 'not_sek' }
  const amount = roundOre(Number(invoice.remaining_amount ?? 0))
  if (!(amount > 0)) return { ok: false, reason: 'nothing_due' }

  // The books may hold the payment already: every door refuses a second one.
  if (paymentBooked) return { ok: false, reason: 'payment_already_booked' }

  // The holds the payment file and Betala via banken refuse on: attest the
  // policy still waits for (attest_required), and bank details nobody has
  // decided on (payee_unconfirmed, payee_rejected). The code waits for the
  // same decisions. Marking the invoice paid by hand is not held.
  if (waitsForAttest) return { ok: false, reason: 'attest_required' }
  if (payeeHold) return { ok: false, reason: 'payee_held' }
  if (!supplier) return { ok: false, reason: 'payee_missing' }
  const card = resolveSupplierPayee(supplier)
  if (!card.ok) return { ok: false, reason: card.reason }
  const payee = card.payee
  if (payee.type === 'bank_account') return { ok: false, reason: 'payee_bank_account' }
  const account: UsingQrAccount =
    payee.type === 'bankgiro'
      ? { pt: 'BG', acc: formatBankgiroNumber(payee.bankgiro) }
      : { pt: 'PG', acc: formatPlusgiroNumber(payee.plusgiro) }

  if (!supplier.org_number?.trim()) return { ok: false, reason: 'no_org_number' }
  const { reference } = resolvePaymentReference(invoice)
  if (!reference) return { ok: false, reason: 'reference_missing' }

  return build(
    {
      payee: supplier.name?.trim() ?? '',
      orgNumber: supplier.org_number,
      reference: reference.value,
      date: invoice.due_date ? defaultPaymentDate(invoice.due_date.slice(0, 10), today) : null,
      amount,
    },
    account,
  )
}

/**
 * The day a code to the skattekonto asks the bank app to pay a charge due on
 * `dueDate`: the banking day before Skatteverket draws, so the money is on
 * the skattekonto by the due date, as for a bank payment
 * (lib/payments/orders/skattekonto-day.ts skattekontoPaymentDayFor), but
 * today at the earliest: a bank app pays the same day, which the provider of
 * bank payments does not take.
 */
export function skattekontoBankAppQrDay(dueDate: string, today: string): string {
  const day = previousBankDayIso(dueDate)
  return day < today ? today : day
}

/**
 * The day the code beside a skattekonto bank payment (Betala via banken)
 * asks the bank app to pay. The bank payment's own day comes from a provider
 * that pays from the next banking day on, so on the last banking day before
 * the due date it is the due date itself, and the preview warns that it is
 * late. A bank app can still pay in time that day: when the person picked no
 * day and the bank payment's day is late (`lateDue`, the due date the
 * preview's late warning names), the code asks for the bank-app day towards
 * that due date (skattekontoBankAppQrDay). Otherwise the bank payment's day.
 */
export function skattekontoPaymentQrDay(input: {
  /** The bank payment's day (the preview's requested_execution_date). */
  paymentDay: string
  /** The due date the preview's late warning names; absent when the day is in time. */
  lateDue: string | null | undefined
  /** The person picked the day themselves: it stands. */
  picked: boolean
  /** YYYY-MM-DD in Stockholm. */
  today: string
}): string {
  if (input.picked || !input.lateDue) return input.paymentDay
  return skattekontoBankAppQrDay(input.lateDue, input.today)
}

/** The name the skattekonto's payee carries (as a skattekonto payment order names it). */
const SKATTEVERKET_NAME = 'Skatteverket'

/**
 * The code for a payment in to the skattekonto: the company's OCR number to
 * Skatteverket's bankgiro, the amount and the day the dialog shows.
 */
export function skattekontoBankAppQr(input: {
  ocr: string | null | undefined
  amount: number | null | undefined
  /** YYYY-MM-DD: the day the payment should leave. */
  date: string | null | undefined
}): BankAppQr {
  const amount = roundOre(Number(input.amount ?? 0))
  if (!(amount > 0)) return { ok: false, reason: 'nothing_due' }
  const ocr = input.ocr?.replace(/\s/g, '')
  if (!ocr) return { ok: false, reason: 'ocr_missing' }
  return build(
    { payee: SKATTEVERKET_NAME, orgNumber: SKATTEVERKET_ORG_NUMBER, reference: ocr, date: input.date, amount },
    { pt: 'BG', acc: SKATTEKONTO_BANKGIRO },
  )
}
