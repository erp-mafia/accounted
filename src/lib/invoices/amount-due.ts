/**
 * What an invoice still asks the customer to pay: ONE definition for the PDF
 * payment box and every payment QR (Swish, payment link, bank app).
 *
 * Each QR builder used to decide on its own. The bank-app QR skipped paid,
 * cancelled and credited invoices and encoded the remainder of a partly paid
 * one; the Swish and payment-link QRs had no status gate and Swish encoded
 * the full "Att betala". So the betalningsbekräftelse (the paid re-render)
 * carried a pay-again Swish QR locked at the full amount. All three now ask
 * this module, so they cannot disagree again.
 *
 * Pure and isomorphic (no fs, no crypto): the invoice editor can import it.
 */
import { equalOre, roundOre } from '@/lib/money'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { partlyCredited, remainderToPay } from '@/lib/bookkeeping/invoice-open-amount'
import { getAmountToPay, getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { oreSettlementResidual } from '@/lib/bookkeeping/ore-rounding'
import type { CompanySettings, Invoice } from '@/types'

/** The invoice header fields that decide whether it is a payment request. */
export interface PayableInvoiceShape {
  status?: string | null
  document_type?: string | null
  credited_invoice_id?: string | null
  total?: number | string | null
}

/** Statuses whose document must never ask for a payment. */
const NON_PAYABLE_STATUSES: ReadonlySet<string> = new Set(['paid', 'cancelled', 'credited'])

/**
 * Whether the invoice still asks for a payment: a real faktura (not a credit
 * note, proforma, quote or delivery note) that is not paid, cancelled or
 * credited. Drafts and previews count as payable (they show what the sent
 * invoice will ask for); a partly paid invoice is payable for its remainder.
 */
export function isInvoicePayableStatus(invoice: PayableInvoiceShape): boolean {
  if ((invoice.document_type || 'invoice') !== 'invoice') return false
  if (isCreditNoteDocument(invoice)) return false
  return !(invoice.status && NON_PAYABLE_STATUSES.has(invoice.status))
}

/** The fields invoiceAmountDue reads. */
export type AmountDueInvoice = PayableInvoiceShape &
  Pick<Invoice, 'total' | 'currency'> & {
    ore_rounding?: boolean | null
    deduction_total?: number | null
    deduction_reclaimed_total?: number | null
    paid_amount?: number | null
    remaining_amount?: number | null
    /** The öre its payments hold, where the caller read them (withPaymentOre). */
    payment_ore?: number | null
  }

/**
 * The amount the invoice asks for right now, the figure every payment QR must
 * encode:
 *   - 0 when the document is not a payment request (isInvoicePayableStatus):
 *     paid, cancelled, credited, a credit note, proforma, quote, delivery note;
 *   - what is left to pay when it is partly paid or partly credited
 *     (remainderToPay);
 *   - otherwise "Att betala" (öresavrundning, then the ROT/RUT deduction),
 *     the same figure the PDF totals block and the invoice email print.
 * Never negative; callers treat 0 as "nothing to pay, no QR".
 */
export function invoiceAmountDue(
  invoice: AmountDueInvoice,
  company: Pick<CompanySettings, 'ore_rounding'> | null | undefined,
): number {
  if (!isInvoicePayableStatus(invoice)) return 0
  if (invoice.status === 'partially_paid' || partlyCredited(invoice)) return remainderToPay(invoice, company)
  return Math.max(0, roundOre(getAmountToPay(invoice, company).toPay))
}

/**
 * What an issued invoice asks to be paid of its open amount: invoiceAmountDue
 * when only öresavrundning separates the two (1 481 of 1 480,72, and 981 of
 * the 980,72 left when 500 is paid), else the open amount. A payment of either
 * figure settles the invoice in full (oreSettlementResidual), which is what
 * makes them two readings of one debt.
 * No company setting is read: an issued invoice carries its own choice.
 */
export function openAmountAsked(invoice: AmountDueInvoice): number {
  const open = roundOre(Number(invoice.remaining_amount ?? invoice.total ?? 0))
  const asked = invoiceAmountDue(invoice, null)
  return oreSettlementResidual(open, asked) !== 0 ? asked : open
}

/**
 * What is left of an invoice by the papers its customer holds: the "Att
 * betala" it was sent with, less what is paid and credited. That is what the
 * invoice asks for (openAmountAsked) until some of its rows are credited.
 * After that it asks for the open amount to the öre, and the customer may as
 * well take the kreditfaktura off the whole kronor: 2 005,51 kr sent as
 * 2 006 kr, with 373,13 kr credited, asks for 1 632,38 and is paid with
 * 1 632,87. Only for reading a payment that has come in, never for asking for
 * one. A payment of either amount settles the invoice in full.
 */
export function openAmountOnPaper(invoice: AmountDueInvoice): number {
  const asked = openAmountAsked(invoice)
  if (!partlyCredited(invoice)) return asked
  const left = roundOre(asked + getDisplayTotal(invoice, null).roundingDelta - (invoice.payment_ore ?? 0))
  return left > 0 ? left : asked
}

/**
 * The amount an incoming bank amount is held against when it may pay this
 * invoice: what the invoice asks for when the bank amount is exactly that,
 * else its open amount to the öre. The invoice matchers ask here, so a
 * customer who pays "Att betala" is an exact hit and not a near one.
 */
export function amountHeldAgainst(invoice: AmountDueInvoice, bankAmount: number): number {
  const asked = openAmountAsked(invoice)
  return equalOre(asked, Math.abs(bankAmount)) ? asked : roundOre(Number(invoice.remaining_amount ?? invoice.total ?? 0))
}
