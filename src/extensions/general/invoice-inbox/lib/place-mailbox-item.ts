/**
 * A purchase from a connected mailbox that is not the receiving company's
 * (lib/operations/inbox-whose.ts decides) leaves its Inkorg, as the Inkorg's
 * own "Ta bort från Inkorgen" done by the system: the document stays in the
 * archive and the item comes back from Senast borttagna, which says why.
 *
 *   - Another of the mailbox owner's companies': first filed in that company's
 *     Inkorg through the same door, as a new arrival there (its own archived
 *     copy of the bytes, read and sorted by that company's pipeline, keyed by
 *     the same mail and part so filing it twice files it once), then taken out
 *     here ("hör till ett annat av dina bolag"). The new item carries the
 *     mailbox and filed_from_company_id, so it is never moved on again, and is
 *     filed as the mailbox's owner, who keeps that company's books.
 *   - Nobody's here (addressed to someone else, or a test, a sample, a
 *     picture): taken out ("inte bolagets").
 *
 * Runs where the reading lands (upload-and-extract.ts), before the bank
 * proposal and the sorter, so nothing is proposed for what is not the
 * company's. Behind the inflow_sorter switch, like every other automatic
 * move. Best effort: any failure leaves the item where it is, asking as
 * before. Never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { downloadDocumentObject } from '@/lib/core/documents/storage-key'
import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { isInboxOneQuestionEnabled } from '@/lib/env/inbox-one-question-switch'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { createLogger, type Logger } from '@/lib/logger'
import { answerInboxDocument } from '@/lib/operations/inbox-question'
import { placeMailboxDocument } from '@/lib/operations/inbox-whose'
import type { DecisionCheck } from '@/lib/suggestion-log/checks'
import type { InboxChannelContext } from '@/types'
import type { InboxKindHint } from './resend-inbound'
import type { EmailMeta } from './upload-and-extract'

const defaultLog = createLogger('inbox.mailbox-place')

/** Who takes the item out, as Senast borttagna names it. */
export const INBOX_MAILBOX_PLACE_ACTOR_LABEL = 'mailbox-place-check'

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

/** What became of the item: where it went. */
export type MailboxItemPlaced = { to: 'other_company'; companyId: string } | { to: 'taken_out'; why: 'someone_else' | 'not_real' }

/** File the item's document in the other company, as the mailbox door would. Throws when it cannot. */
async function fileThere(
  supabase: SupabaseClient,
  companyId: string,
  item: ItemRow & { document_id: string },
  place: { companyId: string; ownerUserId: string },
  fileInto: FileIntoCompany,
): Promise<void> {
  const doc = await supabase
    .from('document_attachments')
    .select('storage_path, file_name, mime_type')
    .eq('id', item.document_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (doc.error) throw new Error(doc.error.message)
  const stored = doc.data as { storage_path: string | null; file_name: string | null; mime_type: string | null } | null
  if (!stored?.storage_path) throw new Error('no stored file')
  // Only a key inside the item's company is read (storage-key.ts).
  const { blob, error: downloadError } = await downloadDocumentObject(supabase, stored.storage_path, companyId)
  if (downloadError || !blob) throw new Error(`download failed: ${downloadError?.message ?? 'empty'}`)

  await fileInto({
    companyId: place.companyId,
    userId: place.ownerUserId,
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
}

/**
 * File `inboxItemId`'s document in another of the mailbox owner's companies,
 * as the mailbox door would: the one question's answer (lib/operations/
 * inbox-question.ts) moving it there. Throws when it cannot; the caller then
 * leaves the item where it is.
 */
export async function fileInOtherCompany(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  target: { companyId: string; ownerUserId: string },
  fileInto: FileIntoCompany,
): Promise<void> {
  const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
  if (error) throw new Error(error.message)
  const item = data as ItemRow | null
  if (!item?.document_id) throw new Error('no document to file')
  await fileThere(supabase, companyId, { ...item, document_id: item.document_id }, target, fileInto)
}

/**
 * Place `inboxItemId` where it belongs when it is not the receiving company's:
 * filed in the other company and taken out here, or taken out. Null when it
 * stays here. `numberOnly` moves it only on the buyer's organisation number,
 * asking no model.
 */
export async function placeMailboxItem(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  fileInto: FileIntoCompany,
  log: Pick<Logger, 'warn' | 'info'> = defaultLog,
  options: { numberOnly?: boolean } = {},
): Promise<MailboxItemPlaced | null> {
  if (!isInflowSorterEnabled(companyId)) return null
  try {
    const place = await placeMailboxDocument(supabase, companyId, inboxItemId, log, options)
    if (!place) return null

    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    const item = data as ItemRow | null
    if (!item?.document_id) return null
    const userId = item.user_id ?? (place.kind === 'other_company' ? place.ownerUserId : null)
    if (!userId) return null

    // Filed there before it leaves here: a failed filing never loses it.
    if (place.kind === 'other_company') await fileThere(supabase, companyId, { ...item, document_id: item.document_id }, place, fileInto)

    const because: DecisionCheck =
      place.kind === 'other_company'
        ? { id: 'filed_in_other_company', result: 'pass', detail: place.companyId }
        : { id: 'not_the_companys', result: 'pass', detail: place.why }
    const ctx = { supabase, companyId, userId, log: defaultLog }
    const outcome = await runWithActor({ type: 'system', label: INBOX_MAILBOX_PLACE_ACTOR_LABEL }, () => deleteInboxItem(ctx, inboxItemId, { because }))
    if (!outcome.ok) {
      // A person decided its place meanwhile: it stays here (and, filed there already, there too).
      log.warn('mailbox place: left here', { inboxItemId, code: outcome.code })
      return null
    }
    log.info('mailbox place: placed', { inboxItemId, kind: place.kind })
    return place.kind === 'other_company' ? { to: 'other_company', companyId: place.companyId } : { to: 'taken_out', why: place.why }
  } catch (err) {
    log.warn('mailbox place: left here', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/**
 * Where an arriving item goes before anything is proposed for it: the one
 * question (lib/operations/inbox-question.ts) where its switch is on, which
 * decides whose it is and whether the company has it already; the whose check
 * (placeMailboxItem above) elsewhere. `asked` tells the sorter the question
 * was asked, so it is not asked twice. Never throws.
 */
export async function placeOnArrival(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  fileInto: FileIntoCompany,
): Promise<{ left: boolean; asked: boolean }> {
  if (isInboxOneQuestionEnabled(companyId)) {
    const outcome = await answerInboxDocument(supabase, companyId, inboxItemId, {
      fileElsewhere: (target) => fileInOtherCompany(supabase, companyId, inboxItemId, target, fileInto),
    })
    return { left: outcome !== null, asked: true }
  }
  return { left: (await placeMailboxItem(supabase, companyId, inboxItemId, fileInto)) !== null, asked: false }
}
