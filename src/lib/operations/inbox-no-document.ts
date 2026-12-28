/**
 * A mail the connected mailbox filed that reads as no business document
 * leaves the Inkorg as soon as it is read, instead of asking who paid for it.
 *
 * The mailbox reader opens a mail by its envelope (lib/intake/sorter.ts
 * sortEnvelope): a subject that names an invoice, a receipt or an order is
 * enough. A person's work mailbox is full of mails that do so without being
 * one: a colleague's ticket about a credit invoice, a customer asking why a
 * payment failed, an issue tracker's comment on "Underlagen från Fortnox".
 * The reading then says what the envelope could not: documentKind "other"
 * with no seller named (lib/intake/nothing-to-book.ts
 * readsAsNoBusinessDocument). Only for the mailbox door: what a person
 * uploaded or forwarded to the inbox address on purpose stays, and asks.
 * Never a mail that links to its receipt (linksToItsDocument): its text holds
 * nothing because the document is behind the link, and the Inkorg says so.
 *
 * Where the document is the mail's own text (its body rendering, filed with
 * no attachment id), it is deleted outright (removeDocument, which refuses
 * anything a verifikat, a registered invoice or a bank row holds): a
 * conversation or a notification is no räkenskapsinformation, the mail itself
 * stays in the mailbox, and the arrival keeps its sender and subject. That
 * holds for one Arkiv's routing has moved to Dokument too, but never for one a
 * person has given a type there: deleting it is theirs. A file attached to
 * the mail that reads so (a contract, a report) is taken out the Inkorg's own
 * way, "Ta bort från Inkorgen" (deleteInboxItem): the document stays in the
 * archive and the item can be put back from Senast borttagna, which says why.
 * Either is recorded as done by the system.
 *
 * Runs where the inflow sorter runs (sortInboxItem, behind the inflow_sorter
 * switch), once the reading has landed. Best effort: a failure is logged and
 * the item stays, asking as before.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { removeDocument } from '@/lib/documents/document-actions'
import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { linksToItsDocument, readsAsNoBusinessDocument } from '@/lib/intake/nothing-to-book'
import { intakeSourceForInboxItem } from '@/lib/intake/sources'
import { createLogger, type Logger } from '@/lib/logger'
import { INBOX_COPY_ACTOR_LABEL } from './inbox-copy'

const defaultLog = createLogger('inbox.no-document')

const ITEM_COLUMNS = `id, user_id, status, source, channel_context, kind_hint, extracted_data, email_body_text, document_id, resend_attachment_id, routed_to_arkiv_at, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, ${INBOX_ITEM_DOCUMENT_HOLD}`

interface ItemRow {
  id: string
  user_id: string | null
  status: string | null
  source: string | null
  channel_context: Record<string, unknown> | null
  kind_hint: string | null
  extracted_data: Record<string, unknown> | null
  email_body_text: string | null
  document_id: string | null
  resend_attachment_id: string | null
  routed_to_arkiv_at: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  document_journal_entry_id: string | null
}

/**
 * Take `inboxItemId` out of the Inkorg when the connected mailbox filed it and
 * it reads as no business document. False when it stays: another door, a kind
 * a person or the door set, not open, not readable, or the removal refused.
 * Never throws.
 */
export async function takeOutNoDocument(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  log: Pick<Logger, 'warn'> = defaultLog,
): Promise<boolean> {
  try {
    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return false
    const item = withDocumentHold(data as unknown as ItemRow & DocumentHoldRow) as ItemRow
    if (!item.user_id || !item.extracted_data) return false
    if (item.created_journal_entry_id || item.matched_transaction_id || item.created_supplier_invoice_id) return false
    const door = intakeSourceForInboxItem({ source: item.source as never, channel_context: item.channel_context, document_upload_source: null, document_file_name: null })
    if (door !== 'mailbox') return false
    // A kind a person or the door set wins over the reading's "other".
    if (item.kind_hint) return false
    if (!readsAsNoBusinessDocument(item.extracted_data)) return false
    // A mail that only links to its receipt is a purchase whose document is behind the link: it stays, and says so.
    if (linksToItsDocument(item.email_body_text)) return false

    const ctx = { supabase, companyId, userId: item.user_id, log: defaultLog }
    if (await isMailText(supabase, companyId, item)) {
      if (await typedByAPerson(supabase, companyId, item.document_id as string)) return false
      const removed = await runWithActor({ type: 'system', label: INBOX_COPY_ACTOR_LABEL }, () => removeDocument(ctx, item.document_id as string))
      if (!removed.ok) {
        log.warn('mail text with no document not deleted', { inboxItemId, code: removed.code })
        return false
      }
      defaultLog.info('mail text with no document deleted', { inboxItemId })
      return true
    }
    // A file attached to the mail leaves the Inkorg only while it waits there, and stays in the archive.
    if (item.routed_to_arkiv_at || itemStage(item) !== 'needs_action') return false
    const because = { id: 'not_a_document' as const, result: 'pass' as const, detail: null }
    const outcome = await runWithActor({ type: 'system', label: INBOX_COPY_ACTOR_LABEL }, () => deleteInboxItem(ctx, inboxItemId, { because }))
    if (!outcome.ok) {
      log.warn('mail with no document not taken out', { inboxItemId, code: outcome.code })
      return false
    }
    defaultLog.info('mail with no document taken out', { inboxItemId })
    return true
  } catch (err) {
    log.warn('no-document check failed', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return false
  }
}

/**
 * Whether the item's document is the mail's own text: filed with no
 * attachment id, under the name the body rendering gives it (invoice-inbox
 * email-body-underlag.tsx emailBodyUnderlagFilename, "mail-<subject>.pdf").
 * A fetched invoice is filed with no attachment id too, under its own name.
 */
async function isMailText(supabase: SupabaseClient, companyId: string, item: ItemRow): Promise<boolean> {
  if (!item.document_id || item.resend_attachment_id) return false
  const { data, error } = await supabase.from('document_attachments').select('file_name').eq('id', item.document_id).eq('company_id', companyId).maybeSingle()
  if (error) throw new Error(error.message)
  const name = (data as { file_name?: string | null } | null)?.file_name ?? ''
  return name.startsWith('mail-')
}

/** Whether a person has said in Dokument what the document is (recordHumanClassification). */
async function typedByAPerson(supabase: SupabaseClient, companyId: string, documentId: string): Promise<boolean> {
  const { data, error } = await supabase.from('document_classifications').select('id').eq('document_id', documentId).eq('company_id', companyId).eq('decided_by', 'human').limit(1)
  if (error) throw new Error(error.message)
  return ((data as Array<{ id: string }> | null) ?? []).length > 0
}
