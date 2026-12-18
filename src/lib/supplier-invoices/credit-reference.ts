/**
 * Which of a supplier's open invoices a credit note registered on its own
 * says it credits, for Kvitta mot fakturor to offer first.
 *
 * A document that changes an invoice refers specifically and unambiguously to
 * it (ML 2023:200 17 kap. 22 §). The inbox reads that number off the credit
 * note (creditedInvoiceNumber, ./credit-target.ts) and keeps it on the inbox
 * item the credit was registered from. Matched by the same normalisation as
 * Kreditera's own matching; exactly one invoice or none.
 *
 * Read by the set-off route, beside lib/invoices/supplier-credit-setoff:
 * the set-off rules know nothing of the inbox reading.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { creditNoteFromReading, normalizeInvoiceNumber } from './credit-target'

/**
 * The invoice among those offered whose number the credit note refers to.
 * Null when it names none, or when not exactly one invoice carries that
 * number: the person picks.
 */
export function referencedInvoiceId(
  referencedNumber: string | null | undefined,
  invoices: ReadonlyArray<{ id: string; number: string | null }>,
): string | null {
  const reference = normalizeInvoiceNumber(referencedNumber)
  if (!reference) return null
  const hits = invoices.filter((invoice) => normalizeInvoiceNumber(invoice.number) === reference)
  return hits.length === 1 ? hits[0].id : null
}

/**
 * The invoice number the credit note refers to, as the inbox read it (or a
 * person corrected it) when the credit was registered from there. Null for a
 * credit registered by hand. An item with no reading of its own reads its
 * document's, as the inbox shows it (getInboxItem). Throws when a read fails.
 */
export async function readCreditReferencedNumber(
  supabase: SupabaseClient,
  companyId: string,
  creditId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('extracted_data, document_id')
    .eq('company_id', companyId)
    .eq('created_supplier_invoice_id', creditId)
    .limit(1)
    .maybeSingle()
  if (error) throw error
  const item = data as { extracted_data?: Record<string, unknown> | null; document_id?: string | null } | null
  let reading = item?.extracted_data ?? null
  if (reading == null && item?.document_id) {
    const { data: doc, error: docError } = await supabase
      .from('document_attachments')
      .select('extracted_data')
      .eq('id', item.document_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (docError) throw docError
    reading = (doc as { extracted_data?: Record<string, unknown> | null } | null)?.extracted_data ?? null
  }
  return creditNoteFromReading(reading).referencedNumber
}
