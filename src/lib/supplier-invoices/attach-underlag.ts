/**
 * The underlag of a registered supplier invoice that has none: the document
 * of an open inbox item (the PDF in the inbox) becomes
 * supplier_invoices.document_id afterwards, for an invoice registered or
 * moved in without its file. Asked by the header change (update-header.ts),
 * so the dashboard, the v1 PATCH and the MCP tool attach it by one rule:
 *
 *   - only while the invoice has no underlag of its own: an attached file is
 *     never replaced (the pages after the first go on the verifikat);
 *   - only the document of an open inbox item, available as the inbox picker
 *     offers it (readAvailableInboxDocs: the current version, on no
 *     verifikat, pinned to no bank row), and no other supplier invoice's
 *     file. A document that serves an utlägg, a customer invoice or a
 *     verifikat is never in the inbox, so it is never taken from there; a
 *     document on a verifikat holds it for good (BFL 7 kap);
 *   - the inbox item is claimed for the invoice before the invoice is
 *     written, with the same guard as every door that takes an item
 *     (whereInboxItemOpen): of two attaches of one document, or an attach
 *     and a registration of its item, one wins and the other is refused. A
 *     write of the invoice that then fails gives the item back;
 *   - the invoice's own anchoring then puts the file on its verifikat: at
 *     once when one is posted in an open period, otherwise when the payment
 *     (kontantmetoden) or the Bokför step posts it
 *     (lib/core/documents/supplier-invoice-underlag.ts). Nothing here writes a
 *     journal entry, and nothing is ever deleted.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationOutcome } from '@/lib/operations/types'
import { anchorSupplierInvoiceDocument } from '@/lib/core/documents/supplier-invoice-underlag'
import { readAvailableInboxDocs } from '@/lib/documents/inbox-available'
import { whereInboxItemOpen } from '@/lib/documents/inbox-item-state'
import { rejectSupersededInboxConversions } from '@/lib/pending-operations/supersede'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** Why a document cannot become the invoice's underlag. */
export type SupplierInvoiceUnderlagRefusal =
  | 'superseded'
  | 'on_verifikat'
  | 'not_in_inbox'
  | 'other_supplier_invoice'
  /** Claimed by another door between the check and the attach. */
  | 'inbox_item_taken'

type Log = { warn: (message: string, context?: Record<string, unknown>) => void }

function refused(documentId: string, reason: SupplierInvoiceUnderlagRefusal, extra: Record<string, unknown> = {}): Failure {
  return { ok: false, code: 'SI_UNDERLAG_NOT_AVAILABLE', details: { document_id: documentId, reason, ...extra } }
}

/**
 * Whether `documentId` may become the underlag of `supplierInvoiceId` (the
 * invoice's own state, no underlag yet, is the caller's to check), and the
 * open inbox item that carries it. Reads only; a failed read is a failure,
 * never taken for "free".
 */
export async function checkSupplierInvoiceUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
  documentId: string,
): Promise<{ ok: true; inboxItemId: string } | Failure> {
  const { data: document, error: documentError } = await supabase
    .from('document_attachments')
    .select('id, journal_entry_id, is_current_version')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (documentError) return { ok: false, code: 'UNKNOWN_ERROR', error: documentError }
  const doc = document as { id: string; journal_entry_id: string | null; is_current_version: boolean | null } | null
  if (!doc) return { ok: false, code: 'SI_UNDERLAG_NOT_FOUND', details: { document_id: documentId } }
  if (doc.is_current_version === false) return refused(documentId, 'superseded')
  if (doc.journal_entry_id) return refused(documentId, 'on_verifikat', { journal_entry_id: doc.journal_entry_id })

  // The open inbox item that carries it; only such a document is taken.
  const { data: item, error: itemError } = await whereInboxItemOpen(
    supabase.from('invoice_inbox_items').select('id').eq('company_id', companyId).eq('document_id', documentId),
  )
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (itemError) return { ok: false, code: 'UNKNOWN_ERROR', error: itemError }
  const inboxItemId = (item as { id: string } | null)?.id
  if (!inboxItemId) return refused(documentId, 'not_in_inbox')

  // Available as the inbox picker offers it (pinned to no bank row among it).
  const available = await readAvailableInboxDocs(supabase, companyId, { inboxItemId })
  if (available.data === null) return { ok: false, code: 'UNKNOWN_ERROR', error: available.error }
  if (!available.data.some((entry) => entry.document_id === documentId)) return refused(documentId, 'not_in_inbox')

  const { data: otherInvoice, error: invoiceError } = await supabase
    .from('supplier_invoices')
    .select('id')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .neq('id', supplierInvoiceId)
    .limit(1)
    .maybeSingle()
  if (invoiceError) return { ok: false, code: 'UNKNOWN_ERROR', error: invoiceError }
  if (otherInvoice) {
    return refused(documentId, 'other_supplier_invoice', { supplier_invoice_id: (otherInvoice as { id: string }).id })
  }

  return { ok: true, inboxItemId }
}

/**
 * Claim the inbox item for the invoice, before the invoice is written: the
 * item names the invoice only while nothing else took it (whereInboxItemOpen).
 * Refused when another door claimed it first.
 */
export async function claimInboxItemForUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
  documentId: string,
  inboxItemId: string,
): Promise<{ ok: true } | Failure> {
  const { data: claimed, error } = await whereInboxItemOpen(
    supabase
      .from('invoice_inbox_items')
      .update({ created_supplier_invoice_id: supplierInvoiceId })
      .eq('id', inboxItemId)
      .eq('company_id', companyId)
      .eq('document_id', documentId),
  ).select('id')
  if (error) return { ok: false, code: 'UNKNOWN_ERROR', error }
  if (!claimed || (claimed as unknown[]).length === 0) {
    return refused(documentId, 'inbox_item_taken', { inbox_item_id: inboxItemId, race: true })
  }
  return { ok: true }
}

/**
 * Give the item back when the invoice write after the claim failed or lost
 * its race: only while it still names this invoice. Never throws; a failure
 * is logged (the item then names an invoice without the file, which a
 * person sees in the inbox's Bokförda list).
 */
export async function releaseInboxItemClaim(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
  inboxItemId: string,
  log: Log,
): Promise<void> {
  try {
    const { error } = await supabase
      .from('invoice_inbox_items')
      .update({ created_supplier_invoice_id: null })
      .eq('id', inboxItemId)
      .eq('company_id', companyId)
      .eq('created_supplier_invoice_id', supplierInvoiceId)
    if (error) log.warn('supplier invoice underlag: inbox item claim not given back', { supplierInvoiceId, inboxItemId, error: error.message })
  } catch (error) {
    log.warn('supplier invoice underlag: inbox item claim release threw', {
      supplierInvoiceId,
      inboxItemId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * After the document became the invoice's underlag: an agent's staged
 * registration of the same item is moot, and the document is anchored to a
 * posted verifikat of the invoice when one can take it. Never throws: the
 * attachment stands, and the nightly sweep anchors what this misses.
 */
export async function afterSupplierInvoiceUnderlagAttached(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
  inboxItemId: string,
): Promise<void> {
  await rejectSupersededInboxConversions(supabase, companyId, inboxItemId, supplierInvoiceId)
  await anchorSupplierInvoiceDocument(supabase, companyId, supplierInvoiceId)
}
