/**
 * The archived copy of an invoice the company issued itself: a document an
 * invoice delivery holds (invoice_deliveries.document_attachment_id). That is
 * the PDF a customer was sent, or the previous system's original that a
 * provider migration imported onto the invoice. It is not underlag waiting
 * for a verifikat: the invoice is booked through its own flow, and the copy
 * is already filed on it.
 *
 * Reads invoice_deliveries itself, whose SELECT policy shows a member only
 * the deliveries they sent: call it on the service role, as the Arkiv
 * routing does (invoice-inbox route-from-arkiv.ts). A failed read throws
 * with its SQLSTATE (dbError): an unknown hold never reads as free.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { readInSlices } from '@/lib/supabase/read-in-slices'

export async function isIssuedInvoiceCopy(
  supabase: SupabaseClient,
  companyId: string,
  documentId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('invoice_deliveries')
    .select('id')
    .eq('company_id', companyId)
    .eq('document_attachment_id', documentId)
    .limit(1)
  if (error) throw dbError(error, null)
  return Array.isArray(data) && data.length > 0
}

/**
 * Whether the document is such a copy of an invoice, a credit note included: then its type is the company's own
 * customer invoice. A quote, an order confirmation or a proforma sent to a customer has deliveries too, and is none.
 */
export async function isIssuedCustomerInvoiceCopy(
  serviceRole: SupabaseClient,
  companyId: string,
  documentId: string,
): Promise<boolean> {
  const { data, error } = await serviceRole
    .from('invoice_deliveries')
    .select('id, invoices!inner(document_type)')
    .eq('company_id', companyId)
    .eq('document_attachment_id', documentId)
    .eq('invoices.document_type', 'invoice')
    .limit(1)
  if (error) throw dbError(error, null)
  return Array.isArray(data) && data.length > 0
}

/** Which of the documents are such a copy. On the service role, as above, and a failed read throws. */
export async function issuedInvoiceCopiesAmong(
  serviceRole: SupabaseClient,
  companyId: string,
  documentIds: readonly string[],
): Promise<Set<string>> {
  const { data, error } = await readInSlices<{ document_attachment_id: string }>(documentIds, (ids) =>
    serviceRole
      .from('invoice_deliveries')
      .select('document_attachment_id')
      .eq('company_id', companyId)
      .in('document_attachment_id', ids),
  )
  if (error) throw dbError(error, null)
  return new Set(data.map((delivery) => delivery.document_attachment_id))
}
