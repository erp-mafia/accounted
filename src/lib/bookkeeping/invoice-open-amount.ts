/**
 * What a customer invoice still has open once its credit notes are counted:
 * ONE definition, for the credit that writes remaining_amount, the payment
 * storno that recomputes it, and the payment doors that ask whether a credit
 * takes the invoice out of payment.
 *
 * paid_amount is money only: what the customer paid. A credit note is not a
 * payment, so it never moves paid_amount; it lowers what is open instead.
 *
 *   open amount = the customer's share (customer-share.ts) - paid
 *                 - the customer's share of each issued credit note
 *
 * Two readings of "a credit note against the invoice":
 *   - active (not cancelled, not half created): a draft counts. The payment
 *     doors refuse an invoice its active credit notes cover, because a full
 *     credit draft is on its way to cancelling it.
 *   - issued (active and open: sent, overdue or partially paid, the statuses
 *     the kundreskontra reads as an open credit note): only these lower what
 *     is open and move the original to 'credited'. A draft has booked
 *     nothing, and one imported at rest in 'credited' was netted into the
 *     original by the system it came from.
 *
 * A partial credit (kreditfaktura of some rows, ML 2023:200 17 kap 22-23 §§)
 * leaves the original in its payment state with a lower open amount; it is
 * credited in full, and moves to 'credited', only when its issued credit
 * notes cover its total.
 *
 * In the ledger's folder because the payment storno (payment-sync.ts) reads
 * it too, and the kernel never imports lib/invoices or lib/transactions.
 * Pure: the invoice page imports it.
 */
import { equalOre, roundOre } from '@/lib/money'
import { OWED_INVOICE_STATUSES } from './matchable-statuses'
import { invoiceCustomerOutstanding, invoiceCustomerShare, type CustomerShareInvoice } from './customer-share'

/** A credit note row against an invoice, as an embed or a read of credited_invoice_id gives it. */
export interface CreditNoteAgainstInvoice {
  status: string
  creation_complete?: boolean | null
  /**
   * The credit note's total, negative. A read without it cannot say how much
   * is credited: creditsCoverInvoice then answers that it covers the invoice.
   */
  total?: number | string | null
  /** Its ROT/RUT deduction, a positive magnitude like the original's. */
  deduction_total?: number | string | null
}

/** A credit note that counts for the payment doors: not cancelled and not half-created. */
export function isActiveCreditNote(creditNote: Pick<CreditNoteAgainstInvoice, 'status' | 'creation_complete'>): boolean {
  return creditNote.status !== 'cancelled' && creditNote.creation_complete !== false
}

/** A credit note that is issued and open: it lowers what is open on its original. */
export function isIssuedCreditNote(creditNote: Pick<CreditNoteAgainstInvoice, 'status' | 'creation_complete'>): boolean {
  return creditNote.creation_complete !== false && (OWED_INVOICE_STATUSES as readonly string[]).includes(creditNote.status)
}

/** A credit note against the invoice that is not cancelled and not half-created. */
export function hasActiveCreditNote(creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined): boolean {
  return (creditNotes ?? []).some(isActiveCreditNote)
}

const amount = (value: number | string | null | undefined): number => Number(value ?? 0) || 0

function cover(
  invoice: { total?: number | string | null },
  creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined,
  counts: (creditNote: CreditNoteAgainstInvoice) => boolean,
): boolean {
  const counted = (creditNotes ?? []).filter(counts)
  if (counted.length === 0) return false
  if (counted.some((creditNote) => creditNote.total == null || !Number.isFinite(Number(creditNote.total)))) return true
  if (invoice.total == null || !Number.isFinite(Number(invoice.total))) return true
  const credited = counted.reduce((sum, creditNote) => sum - amount(creditNote.total), 0)
  return roundOre(credited - Math.abs(amount(invoice.total))) >= 0
}

/**
 * Whether the active credit notes, a draft among them, reach the invoice's
 * total: the payment doors' question. A credit note whose total was not read
 * counts as covering the invoice, and so does an invoice whose total was not
 * read: an unknown credit must not open an invoice for payment.
 */
export function creditsCoverInvoice(
  invoice: { total?: number | string | null },
  creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined,
): boolean {
  return cover(invoice, creditNotes, isActiveCreditNote)
}

/** Whether the issued credit notes reach the invoice's total: it is credited in full. */
export function issuedCreditsCoverInvoice(
  invoice: { total?: number | string | null },
  creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined,
): boolean {
  return cover(invoice, creditNotes, isIssuedCreditNote)
}

/**
 * The customer's share the issued credit notes take back, positive: each
 * credit note's total net of its ROT/RUT deduction (invoiceCustomerShare
 * keeps its sign, negative).
 */
export function issuedCreditedShare(creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined): number {
  const share = (creditNotes ?? [])
    .filter(isIssuedCreditNote)
    .reduce(
      (sum, creditNote) =>
        sum - invoiceCustomerShare({ total: amount(creditNote.total), deduction_total: amount(creditNote.deduction_total) }),
      0,
    )
  return roundOre(share) + 0
}

/**
 * The invoice's open amount after `paid` and its issued credit notes, signed
 * and unfloored: positive is still owed by the customer, negative is credit
 * the customer has to come (a credit of an invoice already paid). A writer of
 * remaining_amount floors it at zero, as the column's insert guard does.
 */
export function invoiceOpenAmount(
  invoice: CustomerShareInvoice,
  paid: number,
  creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined,
): number {
  return roundOre(invoiceCustomerOutstanding(invoice, paid) - issuedCreditedShare(creditNotes))
}

/** The original as settledByCredits reads it, with its credit notes embedded. */
export interface OriginalAfterCredits extends CustomerShareInvoice {
  status: string
  paid_amount?: number | null
  remaining_amount?: number | null
  credit_notes?: CreditNoteAgainstInvoice[] | null
}

/**
 * Whether the original shows what its issued credit notes did: 'credited'
 * once they cover it, otherwise its open amount (floored at zero) in
 * remaining_amount. False when the credit's last step did not run (the
 * flip, or the open amount after a partial credit), and when the credit
 * notes were not read: issuing the credit note again finishes it.
 */
export function settledByCredits(original: OriginalAfterCredits): boolean {
  if (original.status === 'credited') return true
  const creditNotes = original.credit_notes
  if (creditNotes == null) return false
  if (issuedCreditsCoverInvoice(original, creditNotes)) return false
  if (original.remaining_amount == null) return false
  const open = Math.max(0, invoiceOpenAmount(original, Number(original.paid_amount ?? 0), creditNotes))
  return equalOre(Number(original.remaining_amount), open)
}
