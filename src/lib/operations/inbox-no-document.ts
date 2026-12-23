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
 * Taking it out is the Inkorg's own "Ta bort ur Inkorgen" (deleteInboxItem):
 * the document stays in the archive and the item can be put back from
 * Senast borttagna, which says why, recorded as done by the system.
 *
 * Runs where the inflow sorter runs (sortInboxItem, behind the inflow_sorter
 * switch), once the reading has landed. Best effort: a failure is logged and
 * the item stays, asking as before.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { linksToItsDocument, readsAsNoBusinessDocument } from '@/lib/intake/nothing-to-book'
import { intakeSourceForInboxItem } from '@/lib/intake/sources'
import { createLogger, type Logger } from '@/lib/logger'
import { INBOX_COPY_ACTOR_LABEL } from './inbox-copy'

const defaultLog = createLogger('inbox.no-document')

const ITEM_COLUMNS = `id, user_id, status, source, channel_context, kind_hint, extracted_data, email_body_text, routed_to_arkiv_at, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, ${INBOX_ITEM_DOCUMENT_HOLD}`

interface ItemRow {
  id: string
  user_id: string | null
  status: string | null
  source: string | null
  channel_context: Record<string, unknown> | null
  kind_hint: string | null
  extracted_data: Record<string, unknown> | null
  email_body_text: string | null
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
    if (!item.user_id || !item.extracted_data || item.routed_to_arkiv_at || itemStage(item) !== 'needs_action') return false
    const door = intakeSourceForInboxItem({ source: item.source as never, channel_context: item.channel_context, document_upload_source: null, document_file_name: null })
    if (door !== 'mailbox') return false
    // A kind a person or the door set wins over the reading's "other".
    if (item.kind_hint) return false
    if (!readsAsNoBusinessDocument(item.extracted_data)) return false
    // A mail that only links to its receipt is a purchase whose document is behind the link: it stays, and says so.
    if (linksToItsDocument(item.email_body_text)) return false

    const ctx = { supabase, companyId, userId: item.user_id, log: defaultLog }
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
