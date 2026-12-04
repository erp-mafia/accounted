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
 *                 - the customer's share of each active credit note
 *
 * A credit note counts while it is active: not cancelled and not half
 * created. A partial credit (kreditfaktura of some rows, ML 2023:200
 * 17 kap 22-23 §§) leaves the original in its payment state with a lower
 * open amount; the original is credited in full, and moves to 'credited',
 * only when its active credit notes cover its total.
 *
 * In the ledger's folder because the payment storno (payment-sync.ts) reads
 * it too, and the kernel never imports lib/invoices or lib/transactions.
 */
import { roundOre } from '@/lib/money'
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

/** A credit note that counts: not cancelled and not half-created. */
export function isActiveCreditNote(creditNote: Pick<CreditNoteAgainstInvoice, 'status' | 'creation_complete'>): boolean {
  return creditNote.status !== 'cancelled' && creditNote.creation_complete !== false
}

/** A credit note against the invoice that is not cancelled and not half-created. */
export function hasActiveCreditNote(creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined): boolean {
  return (creditNotes ?? []).some(isActiveCreditNote)
}

const amount = (value: number | string | null | undefined): number => Number(value ?? 0) || 0

/**
 * Whether the active credit notes credit the invoice in full: their totals
 * together reach the invoice's total. A credit note whose total was not read
 * counts as covering the invoice, and so does an invoice whose total was not
 * read: an unknown credit must not open an invoice for payment.
 */
export function creditsCoverInvoice(
  invoice: { total?: number | string | null },
  creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined,
): boolean {
  const active = (creditNotes ?? []).filter(isActiveCreditNote)
  if (active.length === 0) return false
  if (active.some((creditNote) => creditNote.total == null || !Number.isFinite(Number(creditNote.total)))) return true
  if (invoice.total == null || !Number.isFinite(Number(invoice.total))) return true
  const credited = active.reduce((sum, creditNote) => sum - amount(creditNote.total), 0)
  return roundOre(credited - Math.abs(amount(invoice.total))) >= 0
}

/**
 * The customer's share the active credit notes take back, positive: each
 * credit note's total net of its ROT/RUT deduction (invoiceCustomerShare
 * keeps its sign, negative).
 */
export function activeCreditedShare(creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined): number {
  const share = (creditNotes ?? [])
    .filter(isActiveCreditNote)
    .reduce(
      (sum, creditNote) =>
        sum - invoiceCustomerShare({ total: amount(creditNote.total), deduction_total: amount(creditNote.deduction_total) }),
      0,
    )
  return roundOre(share) + 0
}

/**
 * The invoice's open amount after `paid` and its active credit notes, signed
 * and unfloored: positive is still owed by the customer, negative is credit
 * the customer has to come (a credit of an invoice already paid). A writer of
 * remaining_amount floors it at zero, as the column's insert guard does.
 */
export function invoiceOpenAmount(
  invoice: CustomerShareInvoice,
  paid: number,
  creditNotes: readonly CreditNoteAgainstInvoice[] | null | undefined,
): number {
  return roundOre(invoiceCustomerOutstanding(invoice, paid) - activeCreditedShare(creditNotes))
}
