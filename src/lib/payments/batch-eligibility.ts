/**
 * Eligibility rules for including a supplier invoice in a payment batch.
 *
 * Single source of truth used by BOTH the preview route and the create route:
 * create re-evaluates every invoice against the same rules, so a row that
 * changed between preview and create (paid meanwhile, due date moved, supplier
 * details edited) is rejected instead of silently paid on stale terms.
 *
 * Warnings never block; exclusions always do. An un-attested invoice is a
 * warning (mark-paid pays registered invoices today), while a missing payee
 * is an exclusion (there is nothing to route the payment to). The warning is
 * only for a company that attests at all: kontantmetoden has no attest step,
 * so there it would sit on every line and mean nothing (crm#1141); the caller
 * reads that through the attest gate (attest-gate.ts). With the company's
 * attest policy on, an invoice the policy requires attest for and has not got
 * it is an exclusion instead (attest_required), read through the same gate.
 */

import { ORE_TOLERANCE, roundOre } from '@/lib/money'
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { bankDayOnOrBeforeIso } from './bank-days'
import type { PayeeHold } from './payee-change'
import {
  foreignPaymentMessage,
  resolveForeignPayee,
  resolvePaymentReference,
  resolveSupplierPayee,
  type ForeignPayee,
  type ForeignPayeeGap,
  type ForeignPayeeSource,
  type PaymentReference,
  type SupplierPayee,
  type SupplierPayeeSource,
} from './supplier-payee'

/**
 * Statuses a payment instruction may be created for: exactly the set the
 * mark-paid route accepts, so the batch can never contain an invoice the
 * settlement path would refuse.
 */
export const PAYABLE_SUPPLIER_INVOICE_STATUSES = [
  'registered',
  'approved',
  'partially_paid',
  'overdue',
] as const


export type BatchExclusionReason =
  | 'not_payable'
  | 'nothing_remaining'
  | 'credit_note'
  | 'foreign_currency'
  | 'payee_missing'
  | 'payee_invalid'
  // No payment reference and no supplier invoice number: the payment would
  // reach the supplier with nothing to match it by (resolvePaymentReference).
  | 'reference_missing'
  // The attest policy requires attest for the invoice and it has not been given.
  | 'attest_required'
  // The books hold a payment verifikat of the invoice that it does not know of
  // (lib/invoices/unlinked-verifikat.ts): the money may have left already, so
  // a person links or reverses that verifikat first.
  | 'payment_already_booked'
  // The supplier debits the invoice itself (autogiro, account debit): paying
  // it as well would pay it twice (crm#1463).
  | 'auto_debit'
  // A payment abroad: the supplier card lacks a foreign IBAN, the BIC, the
  // bank's name or a whole postal address (resolveForeignPayee).
  | 'payee_abroad_incomplete'
  // A payment abroad above ABROAD_PAYMENT_SEK_LIMIT: the bank must report it
  // with a reason, which bank payments do not collect yet.
  | 'abroad_over_reporting_limit'
  // A payment abroad needs the invoice's own exchange rate to know its size in kronor.
  | 'abroad_rate_missing'
  // The invoice states an account the company does not have for the supplier
  // and nobody has confirmed it (lib/payments/payee-alerts.ts), or a person
  // rejected it: no payment until a person decides.
  | PayeeHold

export type BatchItemWarning =
  | 'unattested'
  | 'already_batched'
  | 'ocr_invalid'
  // Swedbank rejects a creditor address without a town (Validex rules
  // 237 + 222), and the address itself is mandatory; warn so the user fills
  // in the supplier's city before the bank bounces the file.
  | 'payee_city_missing'

export interface BatchInvoiceFacts {
  id: string
  status: string
  approved_at: string | null
  due_date: string
  remaining_amount: number
  currency: string
  is_credit_note: boolean
  payment_reference: string | null
  supplier_invoice_number: string | null
  /** Paid by the supplier's own debit (autogiro, account debit); absent reads as false. */
  auto_debit?: boolean
  /**
   * What holds a payment of the invoice back until a person decides on the
   * account it states (loadPayeeHolds); absent or null when nothing does.
   */
  payee_hold?: PayeeHold | null
}

export interface BatchEvaluationOptions {
  /** ISO yyyy-MM-dd. Passed in so preview and create agree within a request. */
  today: string
  /** invoice id -> active (created, not cancelled) batch id it already sits in. */
  activeBatchIdByInvoice?: ReadonlyMap<string, string>
  /** Invoices payment waits with: the attest policy requires attest and it has not been given. */
  attestBlocked?: ReadonlySet<string>
  /** Invoices whose payment the books already hold, unknown to the invoice (unlinkedVerifikat). */
  paymentBooked?: { has(invoiceId: string): boolean }
  /**
   * Whether the company attests supplier invoices at all
   * (PAYMENT_ATTEST_GATE.attestsSupplierInvoices). False (no attest step:
   * kontantmetoden, or no attest policy on): an invoice without approved_at
   * is not 'unattested'. Absent reads as true, as
   * a company without a setting reads as faktureringsmetoden.
   */
  companyAttests?: boolean
}

export type BatchInvoiceEvaluation =
  | {
      eligible: true
      defaults: { amount: number; payment_date: string }
      payee: SupplierPayee
      reference: PaymentReference
      warnings: BatchItemWarning[]
      activeBatchId: string | null
    }
  | { eligible: false; reason: BatchExclusionReason }

/**
 * The day a supplier invoice is paid unless someone picks another: its due
 * date, or the last banking day before it when it falls on a weekend or
 * holiday. A bank pays a non-banking day on the next banking day, which is
 * after the due date (crm#1595). A due date that has passed, or whose banking
 * day has, pays as soon as the bank can execute: today.
 */
export function defaultPaymentDate(dueDate: string, today: string): string {
  const onOrBefore = bankDayOnOrBeforeIso(dueDate)
  return onOrBefore > today ? onOrBefore : today
}

/** What every channel checks before the currency: an open, payable invoice the supplier does not debit itself. */
function openInvoiceReason(invoice: BatchInvoiceFacts): BatchExclusionReason | null {
  if (invoice.is_credit_note) return 'credit_note'
  if (!(PAYABLE_SUPPLIER_INVOICE_STATUSES as readonly string[]).includes(invoice.status)) return 'not_payable'
  if (invoice.remaining_amount <= ORE_TOLERANCE) return 'nothing_remaining'
  if (invoice.auto_debit) return 'auto_debit'
  return null
}

/**
 * What every channel checks after the currency and before the payee: a payment
 * the books already hold; the account the invoice states, since the card may
 * be the old one or empty and that account is what a person must act on; then
 * the attest policy.
 */
function heldInvoiceReason(invoice: BatchInvoiceFacts, options: BatchEvaluationOptions): BatchExclusionReason | null {
  if (options.paymentBooked?.has(invoice.id)) return 'payment_already_booked'
  if (invoice.payee_hold) return invoice.payee_hold
  if (options.attestBlocked?.has(invoice.id)) return 'attest_required'
  return null
}

export function evaluateInvoiceForBatch(
  invoice: BatchInvoiceFacts,
  supplier: SupplierPayeeSource & { city?: string | null },
  options: BatchEvaluationOptions,
): BatchInvoiceEvaluation {
  const closed = openInvoiceReason(invoice)
  if (closed) return { eligible: false, reason: closed }
  if (invoice.currency !== 'SEK') return { eligible: false, reason: 'foreign_currency' }
  const held = heldInvoiceReason(invoice, options)
  if (held) return { eligible: false, reason: held }

  const resolution = resolveSupplierPayee(supplier)
  if (!resolution.ok) return { eligible: false, reason: resolution.reason }

  const { reference, ocrInvalid } = resolvePaymentReference(invoice)
  if (!reference) return { eligible: false, reason: 'reference_missing' }

  const warnings: BatchItemWarning[] = []
  if (options.companyAttests !== false && !invoice.approved_at) warnings.push('unattested')
  const activeBatchId = options.activeBatchIdByInvoice?.get(invoice.id) ?? null
  if (activeBatchId) warnings.push('already_batched')
  if (ocrInvalid) warnings.push('ocr_invalid')
  if (!supplier.city?.trim()) warnings.push('payee_city_missing')

  return {
    eligible: true,
    defaults: {
      amount: roundOre(invoice.remaining_amount),
      payment_date: defaultPaymentDate(invoice.due_date, options.today),
    },
    payee: resolution.payee,
    reference,
    warnings,
    activeBatchId,
  }
}

/**
 * The largest payment abroad bank payments make, in kronor at the invoice's
 * own rate: above it the bank reports the payment to Skatteverket with a
 * reason code, which bank payments do not collect yet. Such an invoice is
 * paid in the bank's internet bank.
 */
export const ABROAD_PAYMENT_SEK_LIMIT = 150_000

export type ForeignInvoiceEvaluation =
  | {
      eligible: true
      defaults: { amount: number; payment_date: string }
      payee: ForeignPayee
      /** The message the payment carries to the payee (foreignPaymentMessage). */
      message: string
      warnings: Array<Extract<BatchItemWarning, 'unattested'>>
    }
  | { eligible: false; reason: BatchExclusionReason; missing?: ForeignPayeeGap[] }

/**
 * A supplier invoice in another currency paid through the bank under the
 * provider's currency exchange quote (a payment abroad). The same open,
 * payable, held and attest rules as every channel; then the payee abroad
 * from the supplier card, the message, and the size limit in kronor. The
 * payment file never takes these (evaluateInvoiceForBatch: foreign_currency).
 */
export function evaluateForeignInvoiceForBank(
  invoice: BatchInvoiceFacts & { exchange_rate?: number | string | null },
  supplier: ForeignPayeeSource,
  options: BatchEvaluationOptions,
): ForeignInvoiceEvaluation {
  const closed = openInvoiceReason(invoice)
  if (closed) return { eligible: false, reason: closed }
  const held = heldInvoiceReason(invoice, options)
  if (held) return { eligible: false, reason: held }

  const resolution = resolveForeignPayee(supplier)
  if (!resolution.ok) return { eligible: false, reason: resolution.reason, missing: resolution.missing }
  const message = foreignPaymentMessage(invoice)
  if (!message) return { eligible: false, reason: 'reference_missing' }

  const amount = roundOre(invoice.remaining_amount)
  const rate = Number(invoice.exchange_rate ?? 0)
  if (!(rate > 0)) return { eligible: false, reason: 'abroad_rate_missing' }
  if (sekOfForeign(amount, rate) > ABROAD_PAYMENT_SEK_LIMIT) return { eligible: false, reason: 'abroad_over_reporting_limit' }

  return {
    eligible: true,
    defaults: { amount, payment_date: defaultPaymentDate(invoice.due_date, options.today) },
    payee: resolution.payee,
    message,
    warnings: options.companyAttests !== false && !invoice.approved_at ? ['unattested'] : [],
  }
}

export type ProviderInvoiceEvaluation =
  | {
      eligible: true
      amount: number
      payee: SupplierPayee | { type: 'iban'; iban: string; bic: string }
      reference: { type: 'ocr' | 'message'; value: string }
      warnings: Array<Extract<BatchItemWarning, 'unattested' | 'ocr_invalid'>>
    }
  | { eligible: false; reason: BatchExclusionReason | 'bank_entered'; missing?: ForeignPayeeGap[] }

/**
 * A supplier invoice handed over to a payment provider, to be paid there
 * (lib/webshop-orders/payment-feeds/handoffs.ts). The same open, payable, held
 * and attest rules as every channel. In kronor the payee and the reference
 * are the payment file's; in another currency the payee abroad is the bank
 * payment's, whole or not at all. No size limit: the provider reports its own
 * payments abroad.
 */
export function evaluateInvoiceForProvider(
  invoice: BatchInvoiceFacts & { bank_entered_at?: string | null },
  supplier: SupplierPayeeSource & ForeignPayeeSource,
  options: Pick<BatchEvaluationOptions, 'attestBlocked' | 'paymentBooked' | 'companyAttests'>,
): ProviderInvoiceEvaluation {
  const closed = openInvoiceReason(invoice)
  if (closed) return { eligible: false, reason: closed }
  const held = heldInvoiceReason(invoice, { today: '', attestBlocked: options.attestBlocked, paymentBooked: options.paymentBooked })
  if (held) return { eligible: false, reason: held }
  // "Inlagd i banken": a person said it is already typed into the bank. Unticked first, it can go.
  if (invoice.bank_entered_at) return { eligible: false, reason: 'bank_entered' }
  const unattested = options.companyAttests !== false && !invoice.approved_at ? (['unattested'] as const) : []
  const amount = roundOre(invoice.remaining_amount)

  if (!isKronorCurrency(invoice.currency)) {
    const resolution = resolveForeignPayee(supplier)
    if (!resolution.ok) return { eligible: false, reason: resolution.reason, missing: resolution.missing }
    const message = foreignPaymentMessage(invoice)
    if (!message) return { eligible: false, reason: 'reference_missing' }
    const { iban, bic } = resolution.payee
    return { eligible: true, amount, payee: { type: 'iban', iban, bic }, reference: { type: 'message', value: message }, warnings: [...unattested] }
  }

  const resolution = resolveSupplierPayee(supplier)
  if (!resolution.ok) return { eligible: false, reason: resolution.reason }
  const { reference, ocrInvalid } = resolvePaymentReference(invoice)
  if (!reference) return { eligible: false, reason: 'reference_missing' }
  return {
    eligible: true,
    amount,
    payee: resolution.payee,
    reference: { type: reference.type === 'ocr' ? 'ocr' : 'message', value: reference.value },
    warnings: [...unattested, ...(ocrInvalid ? (['ocr_invalid'] as const) : [])],
  }
}
