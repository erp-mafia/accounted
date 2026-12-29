/**
 * The document a självfaktura is registered from, when the registration names
 * it (document_id on gnubok_create_self_billed_invoice): one approval
 * registers the invoice and gives it its file, where an agent used to stage a
 * link of its own once the verifikat existed.
 *
 * Where it goes is self-billed-document.ts' rule: onto the verifikat the
 * registration posts (BFL 5 kap. 6 §), where the invoice's list reads it.
 * Under kontantmetoden nothing is posted yet, so it is linked to the invoice
 * as its underlag, a reference that leaves the document where it is.
 *
 * Asked twice: at staging, and at the approval before anything is written, so
 * a document another verifikat took in between refuses the registration while
 * nothing of it is in the books.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { linkDocumentToVoucher, readLinkHolder } from '@/lib/documents/link-document'
import type { DocumentLinkHolder } from '@/lib/documents/link-holder'
import { dbError } from '@/lib/errors/db-error'
import { attachInvoiceUnderlag } from '@/lib/invoices/invoice-underlag'
import { SELF_BILLED_DOCUMENT_RULE } from '@/lib/invoices/self-billed-document'
import { linkBasisColumns } from '@/lib/links/stamp'
import { createLogger } from '@/lib/logger'

const log = createLogger('self-billed-document')

export interface SelfBilledDocument {
  id: string
  file_name: string
  mime_type: string | null
}

export type SelfBilledDocumentCheck =
  | { ok: true; document: SelfBilledDocument }
  | { ok: false; code: 'DOC_NOT_FOUND' }
  | { ok: false; code: 'DOC_LINK_ALREADY_LINKED'; holder: DocumentLinkHolder | null; document: SelfBilledDocument }

/**
 * Whether the registration can take the document. A superseded version is
 * history, answered as not found, as attachInvoiceUnderlag answers it. One a
 * verifikat holds stays there for good, so a registration that posts its own
 * is refused; a reference takes it wherever it is. Throws on a failed read.
 */
export async function checkSelfBilledDocument(
  supabase: SupabaseClient,
  companyId: string,
  documentId: string,
  options: { postsVoucher: boolean },
): Promise<SelfBilledDocumentCheck> {
  const { data, error } = await supabase
    .from('document_attachments')
    .select('id, file_name, mime_type, journal_entry_id, is_current_version')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  // An id that is no uuid (22P02) matches no document.
  if (error && error.code !== '22P02') throw dbError(error, 'self-billed document: lookup failed')
  if (error || !data || data.is_current_version === false) return { ok: false, code: 'DOC_NOT_FOUND' }
  const document = { id: data.id, file_name: data.file_name, mime_type: data.mime_type ?? null }
  if (options.postsVoucher && data.journal_entry_id) {
    const holder = await readLinkHolder(supabase, companyId, data.journal_entry_id)
    return { ok: false, code: 'DOC_LINK_ALREADY_LINKED', holder, document }
  }
  return { ok: true, document }
}

/**
 * Give the registered självfaktura its document. False when it could not be
 * done: the invoice, and its verifikat, stand either way, so the caller says
 * what is missing and never that the registration failed.
 */
export async function attachSelfBilledDocument(
  supabase: SupabaseClient,
  companyId: string,
  registered: { documentId: string; invoiceId: string; journalEntryId: string | null },
): Promise<boolean> {
  const { documentId, invoiceId, journalEntryId } = registered
  try {
    const outcome = journalEntryId
      ? await linkDocumentToVoucher(
          supabase,
          companyId,
          { document_id: documentId, journal_entry_id: journalEntryId },
          // The registration was approved with this document; the rule, not
          // the person, named the verifikat it posted.
          { linkBasis: linkBasisColumns('user_created', { rule_id: SELF_BILLED_DOCUMENT_RULE }) },
        )
      : await attachInvoiceUnderlag(
          { supabase, companyId },
          { invoice_id: invoiceId, document_ids: [documentId] },
          { dryRun: false },
        )
    if (outcome.ok) return true
    log.warn('self-billed invoice registered without its document: the link was refused', {
      documentId, invoiceId, journalEntryId, code: outcome.code,
    })
  } catch (err) {
    log.error('self-billed invoice registered without its document: the link failed', err as Error, {
      documentId, invoiceId, journalEntryId,
    })
  }
  return false
}
