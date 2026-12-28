/**
 * Which bank row is the refund of a kontantmetod supplier credit note that
 * waits for one. Pure, for the row's suggestion in Bankrader.
 *
 * Suggested only when one waiting credit note fits: the row is money in of
 * exactly what is left of the credit, and its text names the credit note's
 * number or OCR, or the supplier. An amount alone suggests nothing.
 */
import { roundOre } from '@/lib/money'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import type { SupplierInvoice } from '@/types'

export interface RefundRow {
  id: string
  amount: number
  currency: string | null
  journal_entry_id: string | null
  invoice_id: string | null
  supplier_invoice_id: string | null
  description: string | null
  original_description: string | null
  merchant_name: string | null
  reference: string | null
  is_ignored: boolean
  is_business?: boolean | null
  /** A posted verifikat the row is already suggested for. */
  potential_journal_entry_id?: string | null
}

/** Letters and digits only, lower case: a bank writes references with and without spaces. */
const squash = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** A shorter number would be found in any bank text. */
const MIN_REFERENCE_LENGTH = 5
const MIN_NAME_LENGTH = 4

function names(row: RefundRow, credit: SupplierInvoice): boolean {
  // Each field by itself: two adjacent ones must not spell a reference together.
  const texts = [row.description, row.original_description, row.merchant_name, row.reference].map((t) => squash(t ?? ''))
  const says = (needle: string) => texts.some((text) => text.includes(needle))
  const numbers = [credit.supplier_invoice_number, credit.payment_reference]
    .map((n) => squash(n ?? ''))
    .filter((n) => n.length >= MIN_REFERENCE_LENGTH)
  if (numbers.some(says)) return true
  // The supplier's first word: "Telia Sverige AB" refunds as "Telia återb.".
  const word = squash((credit.supplier?.name ?? '').trim().split(/\s+/)[0] ?? '')
  return word.length >= MIN_NAME_LENGTH && says(word)
}

export function suggestSupplierCreditRefunds(
  rows: RefundRow[],
  credits: SupplierInvoice[],
): Map<string, SupplierInvoice> {
  const suggestions = new Map<string, SupplierInvoice>()
  for (const row of rows) {
    if (!(row.amount > 0) || row.journal_entry_id || row.invoice_id || row.supplier_invoice_id || row.is_ignored) continue
    // A private row is not the company's; a row with a matching verifikat is linked to it, not booked again.
    if (row.is_business === false || row.potential_journal_entry_id) continue
    const fitting = credits.filter(
      (credit) =>
        isLedgerCurrency(row.currency) &&
        isLedgerCurrency(credit.currency) &&
        roundOre(Number(credit.remaining_amount)) === roundOre(-row.amount) &&
        // One step books a whole credit note; a part refunded one is booked by hand.
        Number(credit.paid_amount ?? 0) === 0 &&
        names(row, credit),
    )
    if (fitting.length === 1) suggestions.set(row.id, fitting[0])
  }
  // Two deposits cannot both refund one credit note: suggest neither.
  const offered = [...suggestions.values()].map((credit) => credit.id)
  for (const [rowId, credit] of suggestions) {
    if (offered.indexOf(credit.id) !== offered.lastIndexOf(credit.id)) suggestions.delete(rowId)
  }
  return suggestions
}
