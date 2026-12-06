/**
 * The underlag of a registered supplier invoice that has none: a document
 * (usually the PDF in the inbox) becomes supplier_invoices.document_id
 * afterwards, for an invoice registered or moved in without its file. Asked
 * by the header change (update-header.ts), so the dashboard, the v1 PATCH and
 * the MCP tool attach it by one rule:
 *
 *   - only while the invoice has no underlag of its own: an attached file is
 *     never replaced (the pages after the first go on the verifikat);
 *   - only a document that serves nothing yet: the current version, on no
 *     verifikat, not another supplier invoice's file, pinned to no bank row,
 *     and not held by an inbox item that became something else. A document on
 *     a verifikat holds it for good (BFL 7 kap), so it is never re-pointed;
 *   - an inbox item that carries the document is stamped with the invoice, so
 *     it leaves the inbox as a registered invoice does (inbox-convert);
 *   - the invoice's own anchoring then puts the file on its verifikat: at
 *     once when one is posted in an open period, otherwise when the payment
 *     (kontantmetoden) or the Bokför step posts it
 *     (lib/core/documents/supplier-invoice-underlag.ts). Nothing here writes a
 *     journal entry, and nothing is ever deleted.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationOutcome } from '@/lib/operations/types'
import { anchorSupplierInvoiceDocument } from '@/lib/core/documents/supplier-invoice-underlag'
import { whereInboxItemFree } from '@/lib/documents/inbox-item-state'
import { rejectSupersededInboxConversions } from '@/lib/pending-operations/supersede'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** Why a document cannot become the invoice's underlag. */
export type SupplierInvoiceUnderlagRefusal =
  | 'superseded'
  | 'on_verifikat'
  | 'other_supplier_invoice'
  | 'bank_transaction'
  | 'inbox_item_taken'

/**
 * Whether `documentId` may become the underlag of `supplierInvoiceId` (the
 * invoice's own state, no underlag yet, is the caller's to check). Reads
 * only; a failed read is a failure, never taken for "free".
 */
export async function checkSupplierInvoiceUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
  documentId: string,
): Promise<{ ok: true } | Failure> {
  const refused = (reason: SupplierInvoiceUnderlagRefusal, extra: Record<string, unknown> = {}): Failure => ({
    ok: false,
    code: 'SI_UNDERLAG_NOT_AVAILABLE',
    details: { document_id: documentId, reason, ...extra },
  })

  const { data: document, error: documentError } = await supabase
    .from('document_attachments')
    .select('id, journal_entry_id, is_current_version')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (documentError) return { ok: false, code: 'UNKNOWN_ERROR', error: documentError }
  const doc = document as { id: string; journal_entry_id: string | null; is_current_version: boolean | null } | null
  if (!doc) return { ok: false, code: 'SI_UNDERLAG_NOT_FOUND', details: { document_id: documentId } }
  if (doc.is_current_version === false) return refused('superseded')
  if (doc.journal_entry_id) return refused('on_verifikat', { journal_entry_id: doc.journal_entry_id })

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
    return refused('other_supplier_invoice', { supplier_invoice_id: (otherInvoice as { id: string }).id })
  }

  const { data: pinned, error: pinError } = await supabase
    .from('transactions')
    .select('id')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .limit(1)
    .maybeSingle()
  if (pinError) return { ok: false, code: 'UNKNOWN_ERROR', error: pinError }
  if (pinned) return refused('bank_transaction', { transaction_id: (pinned as { id: string }).id })

  const { data: items, error: itemsError } = await supabase
    .from('invoice_inbox_items')
    .select('id, created_supplier_invoice_id, created_journal_entry_id, matched_transaction_id')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
  if (itemsError) return { ok: false, code: 'UNKNOWN_ERROR', error: itemsError }
  type ItemRow = {
    id: string
    created_supplier_invoice_id: string | null
    created_journal_entry_id: string | null
    matched_transaction_id: string | null
  }
  const taken = ((items ?? []) as ItemRow[]).find(
    (item) =>
      (item.created_supplier_invoice_id && item.created_supplier_invoice_id !== supplierInvoiceId) ||
      item.created_journal_entry_id ||
      item.matched_transaction_id,
  )
  if (taken) return refused('inbox_item_taken', { inbox_item_id: taken.id })

  return { ok: true }
}

/**
 * After the document became the invoice's underlag: the inbox items that
 * carry it name the invoice (they leave the inbox), an agent's staged
 * registration of the same item is moot, and the document is anchored to a
 * posted verifikat of the invoice when one can take it. Never throws: the
 * attachment stands, and the nightly sweep anchors what this misses.
 */
export async function afterSupplierInvoiceUnderlagAttached(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
  documentId: string,
  log: { warn: (message: string, context?: Record<string, unknown>) => void },
): Promise<void> {
  try {
    const { data: stamped, error } = await whereInboxItemFree(
      supabase
        .from('invoice_inbox_items')
        .update({ created_supplier_invoice_id: supplierInvoiceId })
        .eq('company_id', companyId)
        .eq('document_id', documentId),
    ).select('id')
    if (error) {
      log.warn('supplier invoice underlag: inbox item not marked (the underlag stands)', {
        supplierInvoiceId,
        documentId,
        error: error.message,
      })
    }
    for (const item of (stamped ?? []) as { id: string }[]) {
      await rejectSupersededInboxConversions(supabase, companyId, item.id, supplierInvoiceId)
    }
  } catch (error) {
    log.warn('supplier invoice underlag: inbox stamp threw (the underlag stands)', {
      supplierInvoiceId,
      documentId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  await anchorSupplierInvoiceDocument(supabase, companyId, supplierInvoiceId)
}
