import { statedVatFitsRate } from '@/lib/bookkeeping/gross-split'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { isIssuedCreditNote, type CreditNoteAgainstInvoice } from '@/lib/bookkeeping/invoice-open-amount'

export interface VatSplitOnHeaderRow {
  currency?: string | null
  subtotal?: number | string | null
  vat_amount?: number | string | null
  vat_rate?: number | string | null
  /** Read for the rate when vat_rate is null (a migrated row may lack it). */
  vat_treatment?: string | null
  /** The invoice's lines as the caller read them; left out, the row is not judged. */
  items?: readonly unknown[] | null
}

const RATE_BY_TREATMENT: Readonly<Record<string, number>> = { standard_25: 25, reduced_12: 12, reduced_6: 6 }

/**
 * True for an invoice or credit note without lines whose VAT is not one rate
 * of the whole subtotal. A reversing verifikat has only the header to go by
 * (buildCreditNoteLines) and would take the whole subtotal back at that rate,
 * so none may be posted. Says nothing about the invoice's own verifikat: undoing an SIE
 * import clears that link and leaves the header as it was.
 */
export function headerCannotReverseVat(row: VatSplitOnHeaderRow): boolean {
  if (!Array.isArray(row.items) || row.items.length > 0) return false
  if (!isLedgerCurrency(row.currency)) return false
  // A credit note carries the original's amounts below zero.
  const vat = Math.abs(Number(row.vat_amount ?? 0))
  if (!(vat > 0)) return false
  const rate = Number(row.vat_rate ?? RATE_BY_TREATMENT[row.vat_treatment ?? ''] ?? 0)
  return !statedVatFitsRate(vat, Math.abs(Number(row.subtotal ?? 0)), rate / 100)
}

/**
 * True for an invoice a kreditfaktura cannot be started for: the credit would
 * post a verifikat (`journalEntryRequired`, creditNoteNeedsJournalEntry) and
 * the header cannot say what it reverses (register-booked-invoice.ts registers
 * a landlord's momsfri hyra with el at 25 % this way, #5735). An issued credit
 * note on it is one whose issue stopped halfway: that one may be finished, and
 * issueCreditNote still refuses it when it has no verifikat.
 */
export function creditCannotReverseVat(
  original: VatSplitOnHeaderRow & { credit_notes?: readonly CreditNoteAgainstInvoice[] | null },
  options: { journalEntryRequired: boolean },
): boolean {
  if (!options.journalEntryRequired || !headerCannotReverseVat(original)) return false
  return !(original.credit_notes ?? []).some(isIssuedCreditNote)
}
