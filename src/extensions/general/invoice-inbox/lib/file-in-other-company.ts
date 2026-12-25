/**
 * A document from a connected mailbox that belongs to another of the
 * mailbox owner's companies (lib/operations/inbox-whose.ts decides) is filed
 * in that company's Inkorg, through the same door, and taken out of this
 * company's, as the Inkorg's own "Ta bort ur Inkorgen" done by the system:
 * the document stays in this company's archive and the item comes back from
 * Senast borttagna ("hör till ett annat av dina bolag").
 *
 * The other company's item is a new arrival there: its own archived copy of
 * the bytes, read and sorted by that company's pipeline, keyed by the same
 * mail and part, so filing it twice files it once. It carries the mailbox and
 * filed_from_company_id, so it is never moved on again. Filed as the
 * mailbox's owner, who keeps that company's books.
 *
 * Runs where the reading lands (upload-and-extract.ts), before the bank
 * proposal and the sorter, so nothing is proposed in the wrong books. Behind
 * the inflow_sorter switch, like every other automatic move. Best effort:
 * any failure leaves the item where it is, asking as before. Never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { downloadDocumentObject } from '@/lib/core/documents/storage-key'
import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { createLogger, type Logger } from '@/lib/logger'
import { whoseMailboxDocument } from '@/lib/operations/inbox-whose'
import type { InboxChannelContext } from '@/types'
import type { InboxKindHint } from './resend-inbound'
import type { EmailMeta } from './upload-and-extract'

const defaultLog = createLogger('inbox.other-company')

/** Who takes the item out, as Senast borttagna names it. */
export const INBOX_OTHER_COMPANY_ACTOR_LABEL = 'other-company-check'

/** Files one document in a company's Inkorg through the mailbox door (uploadAndExtract, bound by the caller). */
export type FileIntoCompany = (input: {
  companyId: string
  userId: string
  file: { name: string; buffer: ArrayBuffer; type: string }
  emailMeta: EmailMeta
  channelContext: InboxChannelContext
}) => Promise<unknown>

const ITEM_COLUMNS =
  'id, user_id, document_id, channel_context, kind_hint, email_from, email_subject, email_received_at, email_body_text, resend_email_id, resend_attachment_id, raw_email_payload'

interface ItemRow {
  id: string
  user_id: string | null
  document_id: string | null
  channel_context: InboxChannelContext | null
  kind_hint: InboxKindHint | null
  email_from: string | null
  email_subject: string | null
  email_received_at: string | null
  email_body_text: string | null
  resend_email_id: string | null
  resend_attachment_id: string | null
  raw_email_payload: { messageId?: unknown } | null
}

/**
 * File `inboxItemId` in the other company it belongs to and take it out of
 * this one. The other company's id when it moved, null when it stays.
 */
export async function fileInOtherCompany(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  fileInto: FileIntoCompany,
  log: Pick<Logger, 'warn' | 'info'> = defaultLog,
): Promise<string | null> {
  if (!isInflowSorterEnabled(companyId)) return null
  try {
    const target = await whoseMailboxDocument(supabase, companyId, inboxItemId, log)
    if (!target) return null

    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    const item = data as ItemRow | null
    if (!item?.document_id) return null
    const doc = await supabase
      .from('document_attachments')
      .select('storage_path, file_name, mime_type')
      .eq('id', item.document_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (doc.error) throw new Error(doc.error.message)
    const stored = doc.data as { storage_path: string | null; file_name: string | null; mime_type: string | null } | null
    if (!stored?.storage_path) return null
    // Only a key inside the item's company is read (storage-key.ts).
    const { blob, error: downloadError } = await downloadDocumentObject(supabase, stored.storage_path, companyId)
    if (downloadError || !blob) throw new Error(`download failed: ${downloadError?.message ?? 'empty'}`)

    await fileInto({
      companyId: target.companyId,
      userId: target.ownerUserId,
      file: { name: stored.file_name ?? 'dokument.pdf', buffer: await blob.arrayBuffer(), type: stored.mime_type ?? 'application/pdf' },
      emailMeta: {
        from: item.email_from,
        subject: item.email_subject,
        receivedAt: item.email_received_at,
        messageId: typeof item.raw_email_payload?.messageId === 'string' ? item.raw_email_payload.messageId : null,
        bodyText: item.email_body_text,
        resendEmailId: item.resend_email_id,
        resendAttachmentId: item.resend_attachment_id,
        kindHint: item.kind_hint,
      },
      channelContext: { ...(item.channel_context ?? {}), filed_from_company_id: companyId },
    })

    const ctx = { supabase, companyId, userId: item.user_id ?? target.ownerUserId, log: defaultLog }
    const because = { id: 'filed_in_other_company' as const, result: 'pass' as const, detail: target.companyId }
    const outcome = await runWithActor({ type: 'system', label: INBOX_OTHER_COMPANY_ACTOR_LABEL }, () => deleteInboxItem(ctx, inboxItemId, { because }))
    if (!outcome.ok) {
      // Filed there already; a person decided its place here meanwhile, so it stays here too.
      log.warn('other company: filed there, left here', { inboxItemId, code: outcome.code })
      return null
    }
    log.info('other company: filed there', { inboxItemId, basis: target.basis })
    return target.companyId
  } catch (err) {
    log.warn('other company: left here', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}
