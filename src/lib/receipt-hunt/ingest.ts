/**
 * Turning a mailbox hit into an underlag the user can approve.
 *
 * Lives in core rather than in the mail extension because it writes documents
 * and inbox items, and an extension may never import another extension. The
 * mail extension only ever hands over bytes.
 *
 * The hunt does NOT book anything and does not link anything by itself: it
 * stores the receipt, records where it came from, and stages the pairing. The
 * document becomes räkenskapsinformation only when a human approves.
 *
 * The mail door enters the same pipe as the other doors. uploadDocument
 * archives the bytes (deduplicated on content) and announces them, which
 * queues the Arkiv read and classification like any upload; once Arkiv has
 * typed the document, the invoice inbox routes this item exactly like an
 * emailed one (route-from-arkiv.ts), and its sweep catches a deduplicated
 * document Arkiv had typed before. Extraction is left to the default owner,
 * the document-extraction extension, awaited inside uploadDocument: core
 * cannot run the inbox's own extraction ('invoice-inbox' owner), and unlike a
 * Peppol invoice ('none') a mail attachment carries no structured data. The
 * item stays source 'mail_hunt', with the provenance in channel_context. Once
 * filed, the inflow sorter places it as it places what every other door files
 * (sortInboxItem).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { getMailSearchService, type MailCandidate } from '@/lib/mail-search/service'
import { matchSupplierId, supplierIdentityFrom } from '@/lib/suppliers/match-supplier'
import { createLogger } from '@/lib/logger'
import { linkArrivalOutputs, recordArrival } from '@/lib/intake/arrivals'
import { storableText } from '@/lib/invariants/storable-text'
import { sortInboxItem } from '@/lib/operations/inbox-sort'

const log = createLogger('receipt-hunt-ingest')

/**
 * What the bytes actually are, rather than what the mail claims.
 *
 * A mail's declared content type is untrusted metadata. Forwarded receipts
 * routinely arrive as `application/octet-stream` whatever they really are, and
 * uploadDocument validates the content against the type it is given, so
 * trusting the mail means every such receipt is rejected at the door. Measured
 * on a real mailbox: the first live fetch, an Elgiganten PDF, failed exactly
 * this way.
 *
 * Magic bytes first, then the filename, then whatever the mail said.
 */
export function sniffMimeType(bytes: Buffer, declared: string, filename: string): string {
  const head = bytes.subarray(0, 12)
  if (head.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf'
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp'
  }

  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  const byExt: Record<string, string> = {
    pdf: 'application/pdf',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
  }
  if (ext && byExt[ext]) return byExt[ext]

  return declared
}

/** Largest attachment worth pulling. Receipts are small; anything larger is a report. */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

export interface IngestedReceipt {
  documentId: string
  inboxItemId: string
  fileName: string
  mailbox: string
}

/**
 * Provenance written onto the inbox item.
 *
 * Deliberately in `channel_context` and not in `extracted_data`: retrying
 * extraction overwrites extracted_data wholesale, and the record of which
 * mailbox a receipt came from must survive that. Same rule the WhatsApp intake
 * follows.
 */
function buildChannelContext(candidate: MailCandidate, attachmentId: string) {
  return {
    channel: 'mail_hunt',
    mail_message_id: candidate.messageId,
    mail_attachment_id: attachmentId,
    // Message + attachment, because one forward can carry receipts for several
    // different purchases and each must be able to land separately. Taken from
    // the attachment being stored, not from index 0: filing a later attachment
    // under its sibling's key would block the sibling from ever landing.
    mail_file_key: `${candidate.messageId}::${attachmentId}`,
    mail_mailbox: candidate.mailbox,
    mail_provider: candidate.provider,
    mail_subject: candidate.subject,
    mail_from: candidate.from,
    mail_received_at: candidate.receivedAt,
    fetched_at: new Date().toISOString(),
  }
}

/**
 * The arrival of a hunted mail: one per message, each filed attachment
 * linked to it. The hunt reads the body to extract fields and never keeps it
 * (see MailCandidate.bodyText), so the arrival holds the envelope (sender,
 * subject) and no message text or original. Source 'mailbox' names the door,
 * not the vendor: the provider (gmail, microsoft) and the mailbox address go
 * in source_meta. Best effort: never throws.
 */
async function recordHuntArrival(
  supabase: SupabaseClient,
  companyId: string,
  candidate: MailCandidate,
  outputs: Array<{ position: number; documentId: string | null; inboxItemId: string }>,
  notSaved: readonly NotSavedAttachment[] = [],
): Promise<void> {
  try {
    const recorded = await recordArrival(supabase, {
      companyId,
      source: 'mailbox',
      sourceRef: candidate.messageId,
      receivedAt: candidate.receivedAt ?? new Date(),
      sender: { from: candidate.from },
      subject: candidate.subject,
      fetchedBy: { type: 'system', label: 'receipt-hunt' },
      sourceMeta: {
        provider: candidate.provider,
        mailbox: candidate.mailbox,
        connection_id: candidate.connectionId,
        attachment_ids: candidate.attachmentIds,
        original_missing: 'hunt_keeps_no_mail_body',
        // The files the hunt fetched and did not keep, and why: the mail
        // arrived with them all the same.
        ...(notSaved.length > 0
          ? { not_saved: notSaved.map((file) => ({ attachment_id: file.attachmentId, reason: file.reason, size_bytes: file.sizeBytes })) }
          : {}),
      },
    })
    if (!recorded) return
    await linkArrivalOutputs(
      supabase,
      recorded.arrival,
      outputs.flatMap((output) => [
        ...(output.documentId ? [{ kind: 'document' as const, id: output.documentId, role: 'attachment' as const, position: output.position }] : []),
        { kind: 'inbox_item' as const, id: output.inboxItemId, role: 'attachment' as const, position: output.position },
      ]),
    )
  } catch (error) {
    log.warn('could not record the hunted mail as an arrival', {
      messageId: candidate.messageId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** A file the hunt fetched and could not keep: over the size limit, or bytes no underlag can be. */
interface NotSavedAttachment {
  attachmentId: string
  position: number
  fileName: string
  mimeType: string
  reason: 'too_large' | 'unreadable'
  sizeBytes: number
}

/**
 * What the Inkorg row of a file the hunt did not keep says: the mail doors'
 * own sentence for a file over the limit, and for one whose bytes are no
 * underlag, that it could not be read. Stored on the row and shown as written.
 */
export const HUNT_NOT_SAVED_TEXT: Readonly<Record<NotSavedAttachment['reason'], string>> = {
  too_large: 'Bilagan är för stor',
  unreadable: 'Bilagan kunde inte läsas, så den sparades inte',
}

/**
 * The trace the other mail doors leave for a file they did not keep: an
 * Inkorg row that says so (status 'error', no document), under the file's
 * key, so the hunt does not fetch it again on every run, and the mail's
 * arrival with the files it did not keep. Best effort: a failed write is
 * logged, and the next run tries the file again.
 */
async function leaveNotSavedTrace(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  candidate: MailCandidate,
  notSaved: readonly NotSavedAttachment[],
): Promise<void> {
  const rows: Array<{ position: number; documentId: null; inboxItemId: string }> = []
  for (const file of notSaved) {
    const { data, error } = await supabase
      .from('invoice_inbox_items')
      .insert({
        company_id: companyId,
        user_id: userId,
        source: 'mail_hunt',
        status: 'error',
        email_from: candidate.from,
        email_subject: candidate.subject,
        email_received_at: candidate.receivedAt,
        error_message: HUNT_NOT_SAVED_TEXT[file.reason],
        // Both come from the sender's mail: cut to a plain name and type before they land in jsonb.
        raw_email_payload: {
          attachment_name: file.fileName.replace(/[^\w.-]/g, '_').slice(0, 200) || 'bilaga',
          mime: /^[\w./+-]{1,120}$/.test(file.mimeType) ? file.mimeType : 'application/octet-stream',
        },
        // The file's key, never a receipt identity: the purchase is not held by a file that was not kept.
        channel_context: buildChannelContext(candidate, file.attachmentId),
      })
      .select('id')
      .single()
    if (error) {
      // 23505: another run left the row first.
      if (error.code !== '23505') {
        log.warn('could not leave a row for a hunted file that was not saved', { messageId: candidate.messageId, error: error.message })
      }
      continue
    }
    rows.push({ position: file.position, documentId: null, inboxItemId: (data as { id: string }).id })
  }
  if (rows.length > 0) await recordHuntArrival(supabase, companyId, candidate, rows, notSaved)
}

/**
 * Fetch the first usable attachment on a candidate and file it as an inbox item.
 *
 * Returns null when there is nothing to store (body-only receipt, oversized
 * attachment, or a duplicate we have already ingested). Never throws for one
 * bad message: a single unreadable attachment must not abort a night's hunt.
 * A file it fetched and could not keep (over the size limit, bytes that are
 * no underlag) leaves the trace the mail doors leave, when nothing of the
 * mail landed (leaveNotSavedTrace); a failure on our side leaves nothing, so
 * the next run tries again.
 */
export async function ingestMailCandidate(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  /** A hit as hunt.ts took it in: its words are storable already. */
  candidate: MailCandidate,
  /**
   * What this document is paperwork for, as the reading model saw it.
   *
   * Stored so a later run compares like with like. Deriving it again from the
   * extraction would compare the model's "Norwegian" against the PDF's
   * "Norwegian Air Shuttle AOC AS" and conclude they are two suppliers, which
   * is how an already-held receipt got fetched a second time.
   */
  receiptIdentity?: string,
): Promise<IngestedReceipt | null> {
  if (candidate.attachmentIds.length === 0) return null

  const service = await getMailSearchService()
  const notSaved: NotSavedAttachment[] = []
  // Set when a file of the mail joined the item its earlier copy is on.
  let joined = false

  for (const [index, attachmentId] of candidate.attachmentIds.entries()) {
    // Per attachment, not per message: the check has to name the file it is
    // about, and it sits inside the loop so trying a second attachment is not
    // suppressed by the first one already being filed.
    const fileKey = `${candidate.messageId}::${attachmentId}`
    const { data: existing } = await supabase
      .from('invoice_inbox_items')
      .select('id')
      .eq('company_id', companyId)
      .eq('source', 'mail_hunt')
      .eq('channel_context->>mail_file_key', fileKey)
      .maybeSingle()
    if (existing) continue

    let fetched
    try {
      fetched = await service.fetchAttachment(companyId, candidate.connectionId, candidate.messageId, attachmentId)
    } catch (error) {
      log.warn('could not fetch attachment', {
        messageId: candidate.messageId,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    if (!fetched) continue
    // The name the search already reported beats the one the provider
    // re-derives on fetch: a second lookup can come back empty and fall back
    // to a generic "underlag.pdf", throwing away "2332687551.pdf".
    const knownName = candidate.attachmentNames?.[index]
    const fileName = knownName && knownName.length > 0 ? knownName : storableText(fetched.filename)
    const notSavedFile = (reason: NotSavedAttachment['reason']): NotSavedAttachment => ({
      attachmentId,
      position: index,
      fileName,
      mimeType: fetched.mimeType,
      reason,
      sizeBytes: fetched.bytes.byteLength,
    })
    if (fetched.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      notSaved.push(notSavedFile('too_large'))
      continue
    }

    try {

      const document = await uploadDocument(
        supabase,
        userId,
        companyId,
        {
          name: fileName,
          buffer: fetched.bytes.buffer.slice(
            fetched.bytes.byteOffset,
            fetched.bytes.byteOffset + fetched.bytes.byteLength,
          ) as ArrayBuffer,
          type: sniffMimeType(fetched.bytes, fetched.mimeType, fileName),
        },
        { upload_source: 'mail_hunt', dedupeByContent: true },
      )

      // Content already archived for this company: the provenance key above
      // only catches the SAME message re-hunted, while this catches the same
      // receipt arriving through another inbox or channel (forwards are
      // common). Skip ONLY when an inbox item already carries the document:
      // then the receipt is in the Underlag flow (or handled). When the match
      // is a document that never passed the inbox (a manually attached copy,
      // an archival file), fall through and file an item for the EXISTING
      // document: silently dropping the receipt could leave a real
      // affärshändelse without underlag routing (BFL 5 kap).
      if (document.deduplicated) {
        const { data: dupItem, error: dupErr } = await supabase
          .from('invoice_inbox_items')
          .select('id')
          .eq('company_id', companyId)
          .eq('document_id', document.id)
          .limit(1)
          .maybeSingle()
        // Fail closed: a broken lookup must not file a second item.
        if (dupErr) throw new Error(dupErr.message)
        if (dupItem) {
          // Behandlingshistorik, not just an app log: the dedupe decision is
          // part of the auditable trail (BFNAR 2013:2 p. 9.16).
          try {
            await appendProcessingHistory({
              companyId,
              correlationId: crypto.randomUUID(),
              aggregateType: 'Document',
              aggregateId: document.id,
              eventType: 'DocumentDuplicateSkipped',
              // No mailbox address here: the processing-history payload
              // contract is pseudonymous IDs only (never emails). Which
              // mailbox first delivered the receipt is on the existing
              // item's channel_context.
              payload: {
                channel: 'mail_hunt',
                document_id: document.id,
                inbox_item_id: (dupItem as { id: string }).id,
                mail_message_id: candidate.messageId,
                reason: 'duplicate_content',
              },
              actor: { type: 'system', id: 'receipt-hunt' },
              occurredAt: new Date(),
            })
          } catch (histErr) {
            log.warn('could not append DocumentDuplicateSkipped', {
              error: histErr instanceof Error ? histErr.message : String(histErr),
            })
          }
          log.info('skipped duplicate attachment content', {
            messageId: candidate.messageId,
            documentId: document.id,
          })
          // Not filed twice, but it did arrive again: "Kom även via".
          await recordHuntArrival(
            supabase,
            companyId,
            candidate,
            [{ position: index, documentId: document.id, inboxItemId: (dupItem as { id: string }).id }],
            notSaved,
          )
          joined = true
          continue
        }
      }

      // uploadDocument emits document.uploaded and awaits its handlers, so the
      // extraction extension has already read the amount, date and vendor out
      // of this file by the time we get here. Copying it onto the inbox item is
      // what lets the deterministic matcher pair the receipt on its amount:
      // the pool is read from invoice_inbox_items, and a row with no
      // extracted_data can never match anything.
      const { data: extractedRow } = await supabase
        .from('document_attachments')
        .select('extracted_data')
        .eq('id', document.id)
        .maybeSingle()
      const extracted = (extractedRow as { extracted_data?: Record<string, unknown> | null } | null)
        ?.extracted_data ?? null

      // The supplier match every other door runs (org number, VAT number,
      // then name), so a hunted receipt arrives linked like an uploaded one.
      const matchedSupplierId = extracted
        ? await matchSupplierId(supabase, companyId, supplierIdentityFrom(extracted.supplier))
        : null

      const { data: item, error } = await supabase
        .from('invoice_inbox_items')
        .insert({
          company_id: companyId,
          user_id: userId,
          document_id: document.id,
          source: 'mail_hunt',
          status: 'received',
          email_from: candidate.from,
          email_subject: candidate.subject,
          email_received_at: candidate.receivedAt,
          extracted_data: extracted,
          // As the Arkiv door files it: no reading on the document means none
          // on the item, and the inbox offers the manual path instead.
          extraction_skipped: extracted == null,
          matched_supplier_id: matchedSupplierId,
          channel_context: {
            ...buildChannelContext(candidate, attachmentId),
            ...(receiptIdentity ? { receipt_identity: receiptIdentity } : {}),
          },
        })
        .select('id')
        .single()

      if (error) {
        // 23505 is the partial unique index doing its job: another run got
        // there first, which is a success from the caller's point of view.
        if (error.code === '23505') return null
        throw new Error(error.message)
      }
      const inboxItemId = (item as { id: string }).id

      // Behandlingshistorik, like the other doors: when the underlag arrived
      // and through which channel. Pseudonymous ids only, never the mailbox
      // address (it stays on the item's channel_context). Best effort: a
      // history outage must not undo a receipt already filed.
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: crypto.randomUUID(),
          aggregateType: 'Document',
          aggregateId: document.id,
          eventType: 'DocumentIngested',
          payload: {
            channel: 'mail_hunt',
            document_id: document.id,
            inbox_item_id: inboxItemId,
            mime_type: document.mime_type ?? null,
            size_bytes: fetched.bytes.byteLength,
          },
          actor: { type: 'system', id: 'receipt-hunt' },
          occurredAt: new Date(),
        })
      } catch (histErr) {
        log.warn('could not append DocumentIngested', {
          error: histErr instanceof Error ? histErr.message : String(histErr),
        })
      }

      await recordHuntArrival(supabase, companyId, candidate, [{ position: index, documentId: document.id, inboxItemId }], notSaved)

      // Where it belongs, from the reading the insert carried: the inflow
      // sorter's decision columns only, for a company the switch is on for,
      // as for what every other door files (lib/operations/inbox-sort.ts).
      // The staged match to the hunted bank row is the matcher's, as before.
      // Never throws.
      await sortInboxItem(supabase, companyId, inboxItemId, log)

      return {
        documentId: document.id,
        inboxItemId,
        fileName,
        mailbox: candidate.mailbox,
      }
    } catch (error) {
      log.warn('could not store hunted receipt', {
        messageId: candidate.messageId,
        error: error instanceof Error ? error.message : String(error),
      })
      // Bytes that are not the file they claim to be (the archive's
      // magic-byte check) will not be stored on any run: the file is noted.
      // Anything else failed on our side, and the next run tries again.
      if ((error as { code?: unknown } | null)?.code === 'DOC_UPLOAD_INVALID_CONTENT') notSaved.push(notSavedFile('unreadable'))
      // Try the next attachment rather than failing the whole candidate.
      continue
    }
  }

  // Nothing of the mail landed: the files it did not keep say so where the
  // other doors' do. When a file joined its earlier copy, the receipt is in
  // already, and the arrival carries the note.
  if (notSaved.length > 0 && !joined) await leaveNotSavedTrace(supabase, companyId, userId, candidate, notSaved)
  return null
}
