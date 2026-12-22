/**
 * A supplier's credit (a supplier invoice below zero, registered on its own
 * with no original invoice) set off against the same supplier's open
 * invoices: which of them it can settle, what is suggested, and whether the
 * amounts a person chose hold.
 *
 * Pure and client-safe: the dialog reads the same rules the booking refuses
 * with (./book.ts).
 *
 * Amounts here are magnitudes: the credit's remaining amount is what the
 * supplier still owes back, above zero, though the row stores it below.
 */
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { isMatchableSupplierInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import { FULLY_PAID_EPSILON } from '@/lib/bookkeeping/supplier-invoice-rest-status'
import { futurePaymentDateRefusal } from '@/lib/invoices/payment-date'
import { roundOre, sumOre } from '@/lib/money'

/** A supplier invoice, the credit or one it may settle, as the set-off reads it. */
export interface CreditSetoffFacts {
  id: string
  supplierId: string
  /** The supplier's printed number, or null. */
  number: string | null
  arrivalNumber: number | null
  status: string
  isCreditNote: boolean
  currency: string | null
  /** As stored: below zero on the credit. */
  total: number
  /** As stored: below zero on the credit. */
  remaining: number
  invoiceDate: string
  /** The first day it can be settled: its own date, or the day after the year-end carry that booked it. */
  settleableFrom: string
  dueDate: string | null
  /** The books carry it as a skuld (or the credit as its opposite) on 244x. */
  booked: boolean
  /** Entered at the bank, in a payment file or in an open payment order. */
  paymentInFlight: boolean
}

export type CreditSetoffReason = 'not_open' | 'currency' | 'not_booked' | 'payment_in_flight'

/** True for a supplier invoice below zero; Kreditera's own credit note settles its one invoice. */
export function isStandaloneSupplierCredit(invoice: { total: number; is_credit_note?: boolean | null }): boolean {
  return isCreditNoteDocument(invoice) && !invoice.is_credit_note
}

/**
 * A standalone credit that under kontantmetoden waits for the supplier's refund
 * (ownCreditRegistration 'waits_for_refund'): registered without a verifikat,
 * still open (a partial refund leaves it partially_paid, still waiting for the
 * rest) and below zero. It is settled by linking the refund, never set off.
 */
export function creditWaitsForRefund(
  invoice: {
    total: number
    is_credit_note?: boolean | null
    registration_journal_entry_id?: string | null
    status: string | null
    remaining_amount?: number | null
  },
  accountingMethod: string | null | undefined,
): boolean {
  return (
    isStandaloneSupplierCredit(invoice) &&
    accountingMethod === 'cash' &&
    !invoice.registration_journal_entry_id &&
    isMatchableSupplierInvoiceStatus(invoice.status) &&
    Number(invoice.remaining_amount ?? 0) < -FULLY_PAID_EPSILON
  )
}

/** Why this credit or invoice cannot take part, or null when it can. */
export function creditSetoffIneligibility(invoice: CreditSetoffFacts): CreditSetoffReason | null {
  const left = isCreditNoteDocument(invoice) ? -invoice.remaining : invoice.remaining
  if (!isMatchableSupplierInvoiceStatus(invoice.status) || left <= FULLY_PAID_EPSILON) return 'not_open'
  if (!isLedgerCurrency(invoice.currency)) return 'currency'
  if (!invoice.booked) return 'not_booked'
  if (invoice.paymentInFlight) return 'payment_in_flight'
  return null
}

/** The invoices in the order the dialog offers them: the one the credit note names first, then as given. */
export function referencedFirst<T extends { id: string }>(invoices: readonly T[], referencedId: string | null): T[] {
  const named = referencedId ? invoices.filter((invoice) => invoice.id === referencedId) : []
  return [...named, ...invoices.filter((invoice) => invoice.id !== referencedId)]
}

export interface CreditSetoffAllocation {
  supplierInvoiceId: string
  /** In SEK, above zero. */
  amount: number
}

/**
 * What the dialog starts from: the credit spread over the invoices in the
 * order given (oldest due first), each up to what it has left.
 */
export function suggestCreditSetoff(
  creditLeft: number,
  invoices: ReadonlyArray<{ id: string; remaining: number }>,
): CreditSetoffAllocation[] {
  const allocations: CreditSetoffAllocation[] = []
  let left = roundOre(creditLeft)
  for (const invoice of invoices) {
    const amount = roundOre(Math.min(left, invoice.remaining))
    if (amount <= 0) continue
    allocations.push({ supplierInvoiceId: invoice.id, amount })
    left = roundOre(left - amount)
  }
  return allocations
}

/**
 * The dialog's opening suggestion: the credit spread over the invoices it can
 * take part in now, the one the credit note names first. None when the named
 * invoice cannot take it now (a payment on its way, not booked): spread over
 * the supplier's other invoices, the credit would be suggested against ones it
 * does not credit. The person can still fill the amounts in.
 */
export function suggestReferencedSetoff(
  creditLeft: number,
  eligible: ReadonlyArray<{ id: string; remaining: number }>,
  referencedId: string | null,
): CreditSetoffAllocation[] {
  if (referencedId && !eligible.some((invoice) => invoice.id === referencedId)) return []
  return suggestCreditSetoff(creditLeft, referencedFirst(eligible, referencedId))
}

export type CreditSetoffRefusalCode =
  | 'SI_SETOFF_NOT_A_CREDIT'
  | 'SI_SETOFF_OTHER_SUPPLIER'
  | 'SI_SETOFF_DUPLICATE_INVOICE'
  | 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND'
  | 'SETOFF_SUPPLIER_INVOICE_NOT_OPEN'
  | 'SETOFF_CURRENCY_UNSUPPORTED'
  | 'SETOFF_INVOICE_NOT_BOOKED'
  | 'SETOFF_PAYMENT_IN_FLIGHT'
  | 'SETOFF_INVALID_AMOUNT'
  | 'SETOFF_AMOUNT_EXCEEDS_REMAINING'
  | 'SETOFF_DATE_INVALID'

const REASON_CODE: Readonly<Record<CreditSetoffReason, CreditSetoffRefusalCode>> = {
  not_open: 'SETOFF_SUPPLIER_INVOICE_NOT_OPEN',
  currency: 'SETOFF_CURRENCY_UNSUPPORTED',
  not_booked: 'SETOFF_INVOICE_NOT_BOOKED',
  payment_in_flight: 'SETOFF_PAYMENT_IN_FLIGHT',
}

export interface CreditSetoffPlan {
  credit: CreditSetoffFacts
  setoffDate: string
  /** What the credit gives in all. */
  total: number
  settled: Array<{ invoice: CreditSetoffFacts; amount: number }>
}

export type CreditSetoffPlanResult =
  | { ok: true; plan: CreditSetoffPlan }
  | { ok: false; code: CreditSetoffRefusalCode; details?: Record<string, unknown> }

export interface PlanCreditSetoffInput {
  credit: CreditSetoffFacts
  /** The company's invoices the allocations name; one it does not have is missing here. */
  invoices: readonly CreditSetoffFacts[]
  allocations: readonly CreditSetoffAllocation[]
  setoffDate: string
  /** Today in Sweden. */
  today: string
}

function refuse(code: CreditSetoffRefusalCode, details?: Record<string, unknown>): CreditSetoffPlanResult {
  return { ok: false, code, ...(details ? { details } : {}) }
}

/**
 * The set-off to book, or why it is refused. The booking's links check the
 * invoices again under their own row locks; this answers first, in words a
 * person can act on, so nothing is posted that then has to be reversed.
 */
export function planCreditSetoff(input: PlanCreditSetoffInput): CreditSetoffPlanResult {
  const { credit, invoices, allocations, setoffDate, today } = input
  if (credit.total >= 0 || credit.isCreditNote) return refuse('SI_SETOFF_NOT_A_CREDIT')
  const creditReason = creditSetoffIneligibility(credit)
  if (creditReason) return refuse(REASON_CODE[creditReason], { supplier_invoice_id: credit.id })

  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]))
  const settled: CreditSetoffPlan['settled'] = []
  const seen = new Set<string>()
  for (const { supplierInvoiceId, amount } of allocations) {
    const details = { supplier_invoice_id: supplierInvoiceId }
    if (seen.has(supplierInvoiceId)) return refuse('SI_SETOFF_DUPLICATE_INVOICE', details)
    seen.add(supplierInvoiceId)
    const invoice = byId.get(supplierInvoiceId)
    if (!invoice) return refuse('SETOFF_SUPPLIER_INVOICE_NOT_FOUND', details)
    if (invoice.supplierId !== credit.supplierId) return refuse('SI_SETOFF_OTHER_SUPPLIER', details)
    // Another credit is no skuld to settle.
    if (invoice.total <= 0 || invoice.isCreditNote) return refuse('SETOFF_SUPPLIER_INVOICE_NOT_OPEN', details)
    const reason = creditSetoffIneligibility(invoice)
    if (reason) return refuse(REASON_CODE[reason], details)
    if (!(amount > 0) || amount !== roundOre(amount)) return refuse('SETOFF_INVALID_AMOUNT', { ...details, amount })
    if (amount > invoice.remaining + FULLY_PAID_EPSILON) {
      return refuse('SETOFF_AMOUNT_EXCEEDS_REMAINING', { ...details, amount, remaining: invoice.remaining })
    }
    settled.push({ invoice, amount: roundOre(amount) })
  }
  if (settled.length === 0) return refuse('SETOFF_INVALID_AMOUNT')

  const total = sumOre(settled.map((s) => s.amount))
  if (total > -credit.remaining + FULLY_PAID_EPSILON) {
    return refuse('SETOFF_AMOUNT_EXCEEDS_REMAINING', {
      supplier_invoice_id: credit.id,
      amount: total,
      remaining: -credit.remaining,
    })
  }

  // The debts must exist before they can be set off, and an affärshändelse
  // is not booked ahead of its day.
  const earliest = [credit, ...settled.map((s) => s.invoice)].reduce(
    (latest, invoice) => (invoice.settleableFrom > latest ? invoice.settleableFrom : latest),
    '',
  )
  if (futurePaymentDateRefusal(setoffDate, today) || setoffDate < earliest) {
    return refuse('SETOFF_DATE_INVALID', { setoff_date: setoffDate, earliest, today })
  }

  return { ok: true, plan: { credit, setoffDate, total, settled } }
}
