/**
 * One received mail for the companies it reached becomes documents: the
 * Inkorg's rules for a mail, whichever door it came through (the contract,
 * and why it lives here: lib/intake/received-mail.ts). The intake address
 * (the /inbound webhook) calls it with the mail Resend delivered; the
 * extension registers it as its `fileReceivedMail` service for every other
 * mail door.
 *
 * For each company, in order: its inbox quota, then the mail's parts (a
 * forwarded mail's parts too) through the upload pipeline, its body as
 * underlag when the body is the receipt, SIE files as proposals, an error
 * row for each part refused or failed, and one InboundMailReceived history
 * event; then the arrival per company. Idempotent on the door's dedupe key:
 * a redelivery files no part twice and leaves its record.
 *
 * Throws when a company got neither the document nor its error row, after
 * the rest is filed: the door then has the mail delivered again, or tells
 * the person who uploaded it. That company gets no history event and no
 * arrival, so the next delivery is not taken for one already handled; what
 * was filed for it stays, and the next delivery finds it.
 *
 * Every row says which door the mail came through (ReceivedMailDoor), and
 * two doors cannot meet: their keys differ by prefix (receivedMailKey), a
 * key is refused unless the arrival stores it as it is, a part's id cannot
 * pose as a forwarded mail's part, and a company named twice files once.
 */
import {
  messageIdForms,
  receivedMailHistoryId,
  receivedMailKey,
  senderAddressKey,
  receivedMailKeyProblem,
  type FileReceivedMail,
  type FileReceivedMailInput,
  type ReceivedMailAttachment,
  type ReceivedMailDoor,
  type ReceivedMailFiling,
  type ReceivedMailPartOutcome,
  type ReceivedMailPartResult,
  type ReceivedMailRouting,
  type ReceivedMailTarget,
} from '@/lib/intake/received-mail'
import { inboxSourceForIntake } from '@/lib/intake/sources'
import type { InboxChannelContext } from '@/types'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { checkInboxUploadRateLimit, type InboxLimitResult } from '@/lib/rate-limits/inbox'
import { NO_ATTACHMENTS_ERROR, UNREADABLE_FILE_ERROR, rejectedTypeError } from '@/lib/documents/inbox-error-text'
import { dbError } from '@/lib/errors/db-error'
import { isOutage } from '@/lib/errors/outage'
import { hasSIEFileExtension } from '@/lib/import/sie-file-extensions'
import { storableJson, storableText } from '@/lib/invariants/storable-text'
import { receivedFileType } from '@/lib/core/documents/file-type'
import { declaredDocumentType } from '@/lib/documents/upload-types'
import {
  uploadAndExtract,
  sanitiseFilename,
  sanitiseMime,
  MAX_FILE_SIZE,
  EMAIL_ALLOWED_MIME_TYPES,
  ensureHtmlDocument,
  isErrorRowWithoutDocument,
  type ArchivedDocumentProcessingOptions,
  type EmailMeta,
  type InboxPipelineSource,
} from './upload-and-extract'
import {
  contentIdsReferencedByHtml,
  isSignatureImage,
  isSubstantiveMail,
  normaliseContentId,
  renderEmailBodyUnderlag,
  type InboundAttachmentShape,
  type RenderedEmailBodyUnderlag,
} from './email-body-underlag'
import { fetchLinkedDocument, type LinkedDocument } from './fetch-linked-document'
import { isLinkedDocumentsEnabled } from '@/lib/env/linked-documents-switch'
import { baseContentType, isMailMachineryPart, isPlainTextPart } from './resend-inbound'
import { recordReceivedMailArrivals } from './inbound-arrival'

/** Documents downloaded and extracted per mail. */
const MAX_ATTACHMENTS_PER_EMAIL = 20
/**
 * Parts looked at per mail, signature images included. They cost no download,
 * but each leaves an outcome in the mail's history event, so a mail of
 * thousands of tiny images is bounded here.
 */
const MAX_PARTS_PER_EMAIL = 100

/** A part in the shape the signature-image rule reads. */
function partShape(att: ReceivedMailAttachment, embedded?: boolean): InboundAttachmentShape {
  return {
    content_type: att.contentType,
    content_disposition: att.contentDisposition,
    content_id: att.contentId,
    size: att.size,
    embedded,
  }
}

/** Types a sender's mail client gives a file it could not name (an Outlook "Faktura_1.pdf" declared text/plain). */
const UNNAMED_PART_TYPES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/unknown',
  'application/download',
  'application/x-download',
  'application/force-download',
  'text/plain',
])

/** A file name whose extension names a document the inbox takes ("Faktura_1.pdf"). */
function namesDocumentFile(name: string | null | undefined): boolean {
  return EMAIL_ALLOWED_MIME_TYPES.has(declaredDocumentType({ name, type: 'application/octet-stream' }))
}

/** What a part is called: its declared type, or what its file name says when that type names no file. */
function calledType(name: string | null | undefined, declared: string): string {
  return UNNAMED_PART_TYPES.has(baseContentType(declared)) && namesDocumentFile(name)
    ? declaredDocumentType({ name, type: 'application/octet-stream' })
    : declared
}

/**
 * True for a part its mail sends as a PDF. A small inline picture sent as
 * anything else is the sender's decoration, like one sent as a picture (a
 * shop's order mail sends its product pictures as application/octet-stream).
 * One sent as a PDF is never that, whatever its bytes show: a photographed
 * receipt called a PDF is filed.
 */
function sentAsPdf(declared: string): boolean {
  return declared === 'application/pdf' || declared === 'image/pdf'
}

/** What the door writes on the rows it files (lib/intake/sources.ts). */
interface DoorStamp {
  /** invoice_inbox_items.source, and with it the documents' upload_source. */
  source: Extract<InboxPipelineSource, 'email' | 'mail_hunt' | 'upload'>
  /** channel_context on every inbox row; null for the intake address. */
  channelContext: InboxChannelContext | null
  /** The upload pipeline's options; null for the intake address, which passes none. */
  pipeline: ArchivedDocumentProcessingOptions | null
}

/**
 * The intake address writes what it wrote before there were other doors,
 * byte for byte (inbound-mail-characterisation.test.ts): source 'email', no
 * channel_context, and the pipeline's own resend-inbound actor. Another door
 * names itself in channel_context.intake_source, and a door with a system
 * actor names it on each document's DocumentIngested; a person's upload
 * leaves that event to name the person, as every upload does.
 */
function doorStamp(door: ReceivedMailDoor, deferExtraction: boolean): DoorStamp {
  if (door.arrivalSource === 'intake_email') return { source: 'email', channelContext: null, pipeline: null }
  // inboxSourceForIntake maps the two other doors to mail_hunt and upload.
  const source = inboxSourceForIntake(door.arrivalSource) as DoorStamp['source']
  const channelContext: InboxChannelContext = {
    intake_source: door.arrivalSource,
    ...(door.mailbox ? { mail_mailbox: door.mailbox.trim().toLowerCase() } : {}),
  }
  return {
    source,
    channelContext,
    pipeline: {
      channelContext,
      ...(door.historyActor.type === 'system' ? { actorId: door.historyActor.id } : {}),
      ...(deferExtraction ? { deferExtraction: true } : {}),
    },
  }
}

/**
 * A part's key under the mail's: the door's id of the part with '%' and '#'
 * escaped. A forwarded mail's parts are keyed `<part>#<position>`, so no
 * part's own key may hold a '#'. An id with neither character (every Resend
 * id) is its own key.
 */
function partKey(id: string): string {
  return id.replace(/%/g, '%25').replace(/#/g, '%23')
}

/** Each company once, under its first naming, across the targets and then the companies not processed. */
function firstPerCompany(input: FileReceivedMailInput): { targets: ReceivedMailTarget[]; notProcessed: ReceivedMailRouting[] } {
  const seen = new Set<string>()
  const first = <T extends ReceivedMailRouting>(list: readonly T[]): T[] =>
    list.filter((target) => {
      if (seen.has(target.companyId)) return false
      seen.add(target.companyId)
      return true
    })
  const targets = first(input.targets)
  return { targets, notProcessed: first(input.notProcessed ?? []) }
}

export const fileReceivedMail: FileReceivedMail = async (supabase, input) => {
  const { mail, dedupeKey: mailId, door } = input
  // A door that breaks the key rules files nothing: under a key that is not
  // its own, its mails could pass for another door's redeliveries.
  const keyProblem = receivedMailKeyProblem(door.arrivalSource, mailId)
  if (keyProblem) throw new Error(`fileReceivedMail: ${keyProblem}`)
  // Only a person's upload pays its quota before the mail is read.
  if (input.quotaAlreadyCharged && door.arrivalSource !== 'upload') {
    throw new Error('fileReceivedMail: only the upload door may have charged its quota already')
  }
  // The key in the columns doors share (resend_email_id), and the uuid the
  // history's events carry for it; the arrival keeps the door's own id.
  const dedupeKey = receivedMailKey(door.arrivalSource, mailId)
  const historyId = receivedMailHistoryId(dedupeKey)
  // A company named twice would read its first filing as a redelivery and
  // record the mail twice.
  const { targets, notProcessed } = firstPerCompany(input)
  const stamp = doorStamp(door, input.deferExtraction === true)
  // Every door, the intake address too, counts a forwarded mail's parts
  // against the mail's caps: a forward of 500 PDFs is the same flood as a
  // mail of 500 PDFs, whichever door it came through. Only another door is
  // told the count in its answer; the intake address's answer is as it was,
  // and its Inkorg line reads the drop from the history event below.
  const tellsTruncation = door.arrivalSource !== 'intake_email'
  // A person's upload runs as the person, and only the system stages a
  // mailed SIE file's proposal: such a file is read in under Import och
  // flytt instead (sie-mail-proposal.ts, uploadedMailSIERefusal).
  const proposesSIE = door.arrivalSource !== 'upload'
  // A mail read out of a person's own mailbox stays in that mailbox, so it is
  // not lost when the Inkorg keeps nothing of it. There a row saying a part
  // could not be read (a calendar invite, a Gmail reaction) or that the mail
  // had nothing to file is only noise, and the reader leaves none: the mail's
  // history event still says what became of it. What a person forwards or
  // uploads on purpose keeps its row, so that mail never vanishes.
  const fromOwnMailbox = door.arrivalSource === 'mailbox'
  // The mail's fields as the rows hold them and are looked up by. mail.html
  // and mail.text stay as they came: the body document embeds them.
  const { from, to, subject, messageId, receivedAt, bodyText } = storableJson({
    from: mail.from,
    to: mail.to,
    subject: mail.subject,
    messageId: mail.messageId,
    receivedAt: mail.receivedAt,
    bodyText: mail.text ?? null,
  })
  const rawAttachments = mail.attachments.map((att) => ({ ...att, id: partKey(att.id) }))

  // Per-email caps. 20 documents covers any legitimate batched
  // supplier email; an attacker stuffing 500 PDFs into one message
  // gets truncated and a single history event records the drop. The
  // document cap is applied after the signature images below are set
  // aside: they are never downloaded, and counting them let a mail's
  // logos push its last receipts past the cap.
  const totalAttachments = rawAttachments.length
  const attachments = rawAttachments.slice(0, MAX_PARTS_PER_EMAIL)

  // Signature-sized inline images (logos, tracking pixels, mail-client
  // decorations) are never underlag on their own (#2751). Resend lists
  // them as attachments, so a forwarded receipt whose text was the
  // receipt took the attachment path on their account: the logo got
  // filed and extracted, the body was never looked at. They are ignored
  // next to real documents, and the mail is filed by its body when they
  // are all it carries.
  //
  // Inline means the body shows the image, not what its disposition
  // says: Booking.com marks its logos `attachment` and embeds them by
  // content id, which filed each logo and lost the receipt text. The
  // mail's `html` has those references rewritten to data: URIs (the form
  // the body document embeds), so the references are read from the cid
  // form, fetched only when a small image with a content id is not
  // already inline.
  let embeddedIds = new Set<string>()
  if (attachments.some((att) => !!att.contentId && !isSignatureImage(partShape(att)) && isSignatureImage(partShape(att, true)))) {
    try {
      embeddedIds = contentIdsReferencedByHtml(mail.cidHtml ? await mail.cidHtml() : mail.html)
    } catch (err) {
      // The images are then classified by disposition alone: filed as
      // documents the user can discard, never lost.
      console.warn('[invoice-inbox/inbound] cid-form fetch failed:', err)
    }
  }
  const isSignature = (att: ReceivedMailAttachment) =>
    isSignatureImage(partShape(att, embeddedIds.has(normaliseContentId(att.contentId))))
  const signatureImages = attachments.filter(isSignature)
  const documentAttachments = attachments
    .filter((att) => !isSignature(att))
    .slice(0, MAX_ATTACHMENTS_PER_EMAIL)
  const processedCount = signatureImages.length + documentAttachments.length
  const truncatedCount = totalAttachments - processedCount

  // The body rendering does not depend on the receiving inbox: one mail
  // addressed to several inboxes renders once.
  let bodyUnderlag: Promise<RenderedEmailBodyUnderlag | null> | undefined
  const renderBodyUnderlag = () =>
    (bodyUnderlag ??= renderEmailBodyUnderlag(
      {
        from,
        to,
        subject,
        receivedAt,
        messageId,
        html: mail.html,
        text: mail.text,
      },
      // A note next to signature images ("Skickat från min iPhone") is
      // not a receipt; a body with nothing else is archived as before.
      { requireSubstantive: signatureImages.length > 0 },
    ))

  // The invoice a mail with no file links to (fetch-linked-document.ts),
  // fetched once per mail, for the companies switched on.
  let linkedDocument: Promise<LinkedDocument | null> | undefined
  const fetchLinked = () => (linkedDocument ??= fetchLinkedDocument(mail.html, mail.text))

  type TargetOutcome = Omit<ReceivedMailFiling, 'companyId'>

  // Per-company rate limit (30/min, 500/day), every inbox before any is
  // processed. Same Postgres-backed RPC as /upload; a refused call takes
  // its increment back, so a redelivery spends no budget.
  const limits = new Map<string, InboxLimitResult>()
  for (const target of targets) {
    // An upload charged once already, before its file was read.
    if (input.quotaAlreadyCharged) {
      limits.set(target.companyId, { ok: true })
      continue
    }
    limits.set(target.companyId, await checkInboxUploadRateLimit(supabase, target.companyId))
  }
  // Over the minute cap, a mail the door can have delivered again goes
  // back (Resend: a 429, whose next attempt lands after the window has
  // turned). Dropping it lost 12 of 42 receipts an agent forwarded in 20
  // seconds, with nothing in the Inkorg to show for them (crm#1783). The
  // whole mail goes back, for every inbox, so the redelivery files it once
  // each with one record; nothing is recorded for this attempt. When the
  // door cannot (Resend: past its redelivery window), and on the day cap,
  // the mail is dropped and recorded as before.
  const handBack = [...limits.values()].find(
    (limit) => !limit.ok && limit.scope === 'minute' && (input.mayHandBack?.() ?? false),
  )
  if (handBack) return { handedBack: true, retryAfterSec: handBack.retryAfterSec ?? 60 }

  // Storage or the database was away while a part or the body was filed:
  // nothing is wrong with the mail. An error row made the door take it as
  // handled, and the receipt was gone. Without one the mail counts as not
  // stored and is delivered again, for as long as its door can (mayHandBack).
  const triesAgain = (err: unknown): boolean => isOutage(err) && (input.mayHandBack?.() ?? false)

  const processForTarget = async (target: ReceivedMailTarget): Promise<TargetOutcome> => {
    const { companyId, kindHint, userId } = target
    const attachmentOutcomes: ReceivedMailPartOutcome[] = []

    // One file into the upload pipeline, as the door. The intake address's
    // call carries no options argument at all, as it never did.
    const fileDocument = (file: { name: string; buffer: ArrayBuffer; type: string }, meta: EmailMeta) =>
      stamp.pipeline
        ? uploadAndExtract(supabase, userId, companyId, file, stamp.source, meta, null, stamp.pipeline)
        : uploadAndExtract(supabase, userId, companyId, file, stamp.source, meta)
    // A forwarded mail's parts past the mail's caps, counted as the
    // attachment loop below meets them.
    let forwardedTotal = 0
    let forwardedDropped = 0
    // What another door is told about parts the caps left unread: the
    // mail's own and a forwarded mail's. The intake address's answer is as
    // it was.
    const withTruncation = (outcome: TargetOutcome): TargetOutcome => {
      const dropped = truncatedCount + forwardedDropped
      return tellsTruncation && dropped > 0 ? { ...outcome, truncated: dropped } : outcome
    }

    // The door on a row this function inserts itself (an error row). The
    // intake address's is undefined: a key without a value is left out of
    // the insert, so its rows are written as they always were.
    const doorContext = stamp.channelContext ?? undefined

    const limit = limits.get(companyId) ?? { ok: true }
    if (!limit.ok) {
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: historyId,
          aggregateType: 'System',
          aggregateId: historyId,
          eventType: 'RateLimitedDropped',
          // No `from` / `subject`: processing_history is append-only
          // (UPDATE is trigger-blocked) and outside the archive's erasure
          // path, so the sender address and the free-text subject may not
          // land here. correlationId is the mail's (Resend's email_id, or
          // a uuid of another door's key), and its InboundMailReceived
          // event reaches both through invoice_inbox_items.
          payload: {
            scope: limit.scope,
            retry_after_sec: limit.retryAfterSec,
            attachment_count: rawAttachments.length,
          },
          actor: door.historyActor,
          occurredAt: new Date(),
        })
      } catch (err) {
        console.error('[invoice-inbox/inbound] RateLimitedDropped append failed:', err)
      }
      return {
        processed: 0,
        reason: 'rate_limited',
        // Only another door is told when to try again: the intake address's answer is as it was.
        ...(door.arrivalSource !== 'intake_email' && limit.retryAfterSec !== undefined ? { retryAfterSec: limit.retryAfterSec } : {}),
        attachments: [],
      }
    }

    if (truncatedCount > 0) {
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: historyId,
          aggregateType: 'System',
          aggregateId: historyId,
          eventType: 'AttachmentsTruncated',
          // Counts only, for the same reason as RateLimitedDropped above.
          payload: {
            total: totalAttachments,
            processed: processedCount,
            dropped: truncatedCount,
          },
          actor: door.historyActor,
          occurredAt: new Date(),
        })
      } catch (err) {
        console.error('[invoice-inbox/inbound] AttachmentsTruncated append failed:', err)
      }
    }

    const ignoredOutcomes: ReceivedMailPartOutcome[] = signatureImages.map((att) => ({
      id: att.id,
      outcome: 'ignored' as const,
      reason: 'signature_image',
      mime: sanitiseMime(att.contentType),
    }))

    // The mail body as its own underlag: rendered to a PDF with the
    // received parts embedded and run through the normal extract
    // pipeline. Null when there is nothing to file (an empty body, a
    // mail-client note next to signature images, a render or upload
    // failure): the caller decides what stays behind then. A body whose
    // upload failed leaves why in bodyNotFiled: another delivery can file
    // it, which none can do for one that does not render. An outage is
    // thrown instead (triesAgain).
    let bodyNotFiled: unknown
    // The body rendered to nothing to archive: an empty body, or a mail-client
    // note next to signature images. Not set for one that failed to render.
    let bodyHoldsNothing = false
    // The body item another door filed for this mail in this company: one
    // with no attachment id, a document, the mail's Message-ID and the same
    // sender (a Message-ID alone is the sender's word). Null for a mail
    // without either, or when no other door has filed it. Fails closed, as
    // the door's own lookup does.
    const readBodyOfSameMail = async (): Promise<{ id: string; document_id: string } | null> => {
      const forms = messageIdForms(messageId)
      const sender = senderAddressKey(from)
      if (forms.length === 0 || !sender) return null
      const { data, error } = await supabase
        .from('invoice_inbox_items')
        .select('id, document_id, email_from')
        .eq('company_id', companyId)
        .is('resend_attachment_id', null)
        .neq('resend_email_id', dedupeKey)
        .neq('status', 'error')
        .not('document_id', 'is', null)
        .in('raw_email_payload->>messageId', forms)
        .order('created_at', { ascending: true })
        .limit(5)
      if (error) throw dbError(error, 'Body dedupe lookup across doors failed')
      const rows = (data as Array<{ id: string; document_id: string; email_from: string | null }> | null) ?? []
      const same = rows.find((row) => senderAddressKey(row.email_from) === sender)
      return same ? { id: same.id, document_id: same.document_id } : null
    }

    // The mail's body joined the copy another door filed: recorded as every
    // door records a file that came in again (DocumentDuplicateSkipped,
    // which Gjort lists), under this door's name, once per door key: this
    // door delivering the mail again files nothing and is no new repeat.
    const recordBodyRepeat = async (earlier: { id: string; document_id: string }) => {
      const { data: recorded, error: recordedError } = await supabase
        .from('processing_history')
        .select('event_id')
        .eq('company_id', companyId)
        .eq('event_type', 'DocumentDuplicateSkipped')
        .eq('correlation_id', historyId)
        .eq('payload->>inbox_item_id', earlier.id)
        .limit(1)
      // A failed read records it again: a repeat listed twice beats one not recorded.
      if (!recordedError && ((recorded as unknown[] | null) ?? []).length > 0) return
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: historyId,
          aggregateType: 'Document',
          aggregateId: earlier.document_id,
          eventType: 'DocumentDuplicateSkipped',
          payload: {
            channel: stamp.channelContext?.intake_source ?? stamp.source,
            document_id: earlier.document_id,
            inbox_item_id: earlier.id,
            reason: 'duplicate_content',
          },
          actor: door.historyActor,
          occurredAt: new Date(),
        })
      } catch (err) {
        console.error('[invoice-inbox/inbound] DocumentDuplicateSkipped (mail body) append failed:', err)
      }
    }

    // The mail's own document when it carries no file: the invoice it links
    // to when one was fetched (linked), else the rendering of its body. Either
    // is filed under the mail's key with no attachment id, so a redelivery
    // finds it as the body it stands for.
    const fileEmailBody = async (linked: LinkedDocument | null = null): Promise<{ inbox_item_id: string; duplicate: boolean } | null> => {
      let bodyDoc: { name: string; buffer: ArrayBuffer; type: string } | null = linked
      if (!bodyDoc) {
        try {
          bodyDoc = await renderBodyUnderlag()
          if (!bodyDoc) bodyHoldsNothing = true
        } catch (err) {
          console.error('[invoice-inbox/inbound] Email-body rendering failed:', err)
        }
      }
      if (!bodyDoc || bodyDoc.buffer.byteLength > MAX_FILE_SIZE) return null
      // Resend retries the webhook on failure: a retry after success
      // must not duplicate the body document. Body items carry the
      // dedupeKey with a NULL attachment id. Scoped to the company:
      // one mail to two inboxes files once per inbox (#2181).
      // limit(1), not maybeSingle: a NULL attachment id is outside the
      // unique index, so two overlapping deliveries can each file a
      // body, and maybeSingle then errored on every later delivery,
      // read as "none" and filed one more copy each time. A lookup
      // that fails, fails closed: the 500 makes Resend redeliver.
      const { data: existingBodies, error: existingBodyError } = await supabase
        .from('invoice_inbox_items')
        .select('id')
        .eq('company_id', companyId)
        .eq('resend_email_id', dedupeKey)
        .is('resend_attachment_id', null)
        .limit(1)
      if (existingBodyError) throw dbError(existingBodyError, 'Body dedupe lookup failed')
      const existingBody = (existingBodies as Array<{ id: string }> | null)?.[0]
      if (existingBody) return { inbox_item_id: existingBody.id, duplicate: true }
      // The same mail through another door (a Gmail auto-forward to the
      // address and the mailbox reader, a saved mail uploaded and the same
      // mail sent to the address): the rendering stamps each door's receive
      // time, so the content never matches, and the door keys differ. The
      // mail's own Message-ID is the same at every door.
      const sameMail = await readBodyOfSameMail()
      if (sameMail) {
        await recordBodyRepeat(sameMail)
        return { inbox_item_id: sameMail.id, duplicate: true }
      }
      try {
        const result = await fileDocument(bodyDoc, {
          from,
          subject,
          receivedAt,
          messageId,
          bodyText,
          resendEmailId: dedupeKey,
          kindHint,
        })
        return { inbox_item_id: result.inbox_item_id, duplicate: false }
      } catch (err) {
        console.error('[invoice-inbox/inbound] Email-body document failed:', err)
        if (triesAgain(err)) throw err
        bodyNotFiled = err
        return null
      }
    }

    // The mail's own error row, with no attachment id: what the Inkorg keeps
    // of a mail when nothing of it was filed.
    const storeMailErrorRow = async (errorMessage: string) => {
      const { error: rowError } = await supabase.from('invoice_inbox_items').insert({
        company_id: companyId,
        user_id: userId,
        status: 'error',
        source: stamp.source,
        email_from: from,
        email_subject: subject,
        email_received_at: receivedAt,
        email_body_text: bodyText,
        resend_email_id: dedupeKey,
        kind_hint: kindHint,
        error_message: errorMessage,
        raw_email_payload: { messageId },
        channel_context: doorContext,
      })
      // Nothing of the mail is stored: the door is told, not answered.
      if (rowError) throw new Error(`Error row for the mail not stored: ${rowError.message}`)
    }

    if (documentAttachments.length === 0) {
      // Body-only mail: for app-store, SaaS and travel receipts the body
      // IS the receipt, and often the only underlag the user has. Filed
      // instead of dead-ending in an error row. An empty body, or a
      // mail-client note next to signature images, keeps the error row:
      // there is nothing to archive. A mail that links to its invoice
      // (Stripe, Billogram, fakturan.nu) is filed by that invoice where the
      // company is switched on, and by its body when the fetch gives none.
      const linked = isLinkedDocumentsEnabled(companyId) ? await fetchLinked() : null
      const body = (linked ? await fileEmailBody(linked) : null) ?? (await fileEmailBody())
      if (body?.duplicate) {
        return withTruncation({ processed: 0, reason: 'email_body_duplicate', inbox_item_id: body.inbox_item_id, attachments: [] })
      }
      if (body) {
        return withTruncation({ processed: 1, reason: 'email_body', inbox_item_id: body.inbox_item_id, attachments: ignoredOutcomes })
      }
      // Out of the person's own mailbox, a mail with nothing to file leaves
      // nothing behind (fromOwnMailbox). A body that failed to render or to
      // be filed keeps its row there too: it may be the receipt.
      if (!(fromOwnMailbox && bodyHoldsNothing && !bodyNotFiled)) {
        // Fall through to the error row so the mail never vanishes.
        await storeMailErrorRow(
          signatureImages.length > 0 ? 'Mejlet innehöll bara signaturbilder och ingen mejltext att spara som underlag' : NO_ATTACHMENTS_ERROR,
        )
      }
      return withTruncation({ processed: 0, reason: 'no_attachments', attachments: ignoredOutcomes })
    }

    const results: ReceivedMailPartResult[] = []
    attachmentOutcomes.push(...ignoredOutcomes)

    // What one upload became. 'duplicate_delivery' is an overlapping
    // delivery of this mail that filed the attachment first (Resend
    // redelivers while a slow run is still extracting): already
    // received, not a failure, and the rest of the mail goes on.
    // 'duplicate_content' is a file the company already had: it joined
    // that earlier item (often booked long ago) and nothing new was
    // filed, so the mail's history must not say it was (PH 225).
    // 'already_on_verifikat' is a file the company had outside the
    // inbox on a verifikat: an item was filed, booked at birth, and no
    // inbox list shows it, so the reason lets Inkommande name it.
    // The error row a filing replaced is named either way: the one a
    // redelivery took away before it started (the loop below), or the
    // one an overlapping delivery left at the key while this one was
    // reading the file (insertDeliveryItem names it on the result).
    const recordUpload = (
      attachmentId: string,
      result: { inbox_item_id: string; skip_reason?: string | null; replaced_item_id?: string; already_on_verifikat?: boolean },
      replacedItemId: string | undefined = result.replaced_item_id,
    ) => {
      const duplicate = result.skip_reason === 'duplicate_delivery' || result.skip_reason === 'duplicate_content'
      results.push({
        attachment_id: attachmentId,
        inbox_item_id: result.inbox_item_id,
        ...(duplicate ? { duplicate: true } : {}),
      })
      attachmentOutcomes.push({
        id: attachmentId,
        outcome: duplicate ? 'duplicate' : 'filed',
        inbox_item_id: result.inbox_item_id,
        ...(result.skip_reason === 'duplicate_content'
          ? { reason: 'duplicate_content' }
          : !duplicate && result.already_on_verifikat
            ? { reason: 'already_on_verifikat' }
            : {}),
        ...(replacedItemId ? { replaced_item_id: replacedItemId } : {}),
      })
    }

    // The inbox row at a part's key, if there is one.
    const itemOfPart = async (attachmentId: string): Promise<string | undefined> => {
      const { data } = await supabase
        .from('invoice_inbox_items')
        .select('id')
        .eq('company_id', companyId)
        .eq('resend_email_id', dedupeKey)
        .eq('resend_attachment_id', attachmentId)
        .maybeSingle()
      return data?.id ?? undefined
    }

    // Why something of the mail has neither a document nor an error row.
    const notStored: unknown[] = []
    // The parts an earlier delivery of the mail refused.
    const refusedBefore = new Set<string>()

    // Persist a "rejected" inbox row so the user has visibility into the drop.
    // Without this, attachments that fail MIME validation vanish silently,
    // a common Gmail "forward as attachment" foot-gun until we added .eml
    // handling below.
    const logRejection = async (
      attachmentId: string,
      attachmentName: string | null,
      mime: string,
      reason: string,
      // A catch-path row: the attachment itself was fine, our side
      // failed. A Resend retry may replace it (see the loop below).
      transient = false,
    ): Promise<string | undefined> => {
      // attachment_name and mime are attacker-controlled (they come from the
      // forwarded email headers); sanitise before they land in the JSONB
      // raw_email_payload column so they can't surface as injection or
      // oversized values when read back into the UI / audit trails.
      try {
        const { data: row, error } = await supabase
          .from('invoice_inbox_items')
          .insert({
            company_id: companyId,
            user_id: userId,
            status: 'error',
            source: stamp.source,
            email_from: from,
            email_subject: subject,
            email_received_at: receivedAt,
            email_body_text: bodyText,
            resend_email_id: dedupeKey,
            resend_attachment_id: attachmentId,
            kind_hint: kindHint,
            // It can quote the sender's mail: the type a part was declared as.
            error_message: storableText(reason.slice(0, 500)),
            raw_email_payload: {
              messageId,
              attachment_name: sanitiseFilename(attachmentName, 'unknown'),
              mime: sanitiseMime(mime),
              ...(transient ? { transient: true } : {}),
            },
            channel_context: doorContext,
          })
          .select('id')
          .maybeSingle()
        // An overlapping delivery of the mail left its row at the part's key first.
        if (error?.code === '23505') return await itemOfPart(attachmentId)
        if (error) throw new Error(`Error row for a part not stored: ${error.message}`)
        return row?.id ?? undefined
      } catch (insertErr) {
        console.error('[invoice-inbox/inbound] Failed to log rejected attachment:', insertErr)
        notStored.push(insertErr)
        return undefined
      }
    }

    // One part into the upload pipeline. A part whose content the archive
    // refuses is refused here as an unsupported type is: its row says what to
    // do, no redelivery tries the same bytes again, and the mail's other
    // parts are still filed. Any other failure is ours, the caller's to catch.
    const filePart = async (
      attachmentId: string,
      file: { name: string; buffer: ArrayBuffer; type: string },
      meta: EmailMeta,
      replacedItemId?: string,
    ): Promise<void> => {
      let result: Awaited<ReturnType<typeof fileDocument>>
      try {
        result = await fileDocument(file, meta)
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== 'DOC_UPLOAD_INVALID_CONTENT') throw err
        const rejectedId = await logRejection(attachmentId, file.name, file.type, UNREADABLE_FILE_ERROR)
        results.push({ attachment_id: attachmentId, error: 'Unreadable content' })
        attachmentOutcomes.push({ id: attachmentId, outcome: 'rejected', reason: 'unreadable_content', mime: sanitiseMime(file.type), inbox_item_id: rejectedId })
        return
      }
      recordUpload(attachmentId, result, replacedItemId)
    }

    // An SIE file (a cash register's or a card provider's verifikat) is
    // no underlag to read: its verifikat become a proposal in Att
    // godkänna, and it leaves no inbox row. One the import would not
    // take leaves an error row that says why. False when the file is
    // not SIE despite its name: it is then refused like any other.
    // The sender shown is who mailed it here, also for a file inside a
    // forwarded mail: the inner From is only text in an attachment.
    const takeSIEFile = async (
      attachment: { id: string; name: string; mime: string; bytes: ArrayBuffer; replacedItemId?: string },
    ): Promise<boolean> => {
      // Loaded here, on a mail that carries one: the import's modules
      // are no part of the inbox's other routes.
      const sieMail = await import('@/lib/import/sie-mail-proposal')
      if (!proposesSIE) {
        const refusal = sieMail.uploadedMailSIERefusal(attachment.bytes)
        if (refusal === null) return false
        const rejectedId = await logRejection(attachment.id, attachment.name, attachment.mime, refusal)
        results.push({ attachment_id: attachment.id, error: 'SIE file refused' })
        attachmentOutcomes.push({ id: attachment.id, outcome: 'rejected', reason: 'sie_refused', inbox_item_id: rejectedId })
        return true
      }
      const result = await sieMail.proposeMailedSIEFile(supabase, companyId, userId, {
        filename: attachment.name,
        bytes: attachment.bytes,
        emailId: dedupeKey,
        attachmentId: attachment.id,
        from,
        subject,
        // Only another door is named: the intake address's file reads as it always has.
        ...(door.arrivalSource === 'mailbox' ? { door: door.arrivalSource } : {}),
      })
      if (result.outcome === 'not_sie') return false
      if (result.outcome === 'refused') {
        const rejectedId = await logRejection(attachment.id, attachment.name, attachment.mime, `SIE-filen lästes inte in. ${result.message}`)
        results.push({ attachment_id: attachment.id, error: 'SIE file refused' })
        attachmentOutcomes.push({ id: attachment.id, outcome: 'rejected', reason: 'sie_refused', inbox_item_id: rejectedId })
        return true
      }
      const duplicate = result.outcome === 'duplicate'
      results.push({
        attachment_id: attachment.id,
        pending_operation_id: result.operationId,
        ...(duplicate ? { duplicate: true } : {}),
      })
      attachmentOutcomes.push({
        id: attachment.id,
        outcome: duplicate ? 'duplicate' : 'proposed',
        reason: 'sie_file',
        pending_operation_id: result.operationId,
        ...(attachment.replacedItemId ? { replaced_item_id: attachment.replacedItemId } : {}),
      })
      return true
    }

    // A text/plain part next to any other part of the mail is the mail's
    // plain-text alternative (or an ATT00001.txt). The inbox never takes
    // it, and the rejection row it got was one line of noise per
    // forwarded mail (crm#1783). Every other part leaves a row of its
    // own (filed, duplicate, rejected or failed), so the mail stays
    // visible; a text/plain part alone keeps its rejection row. An SIE
    // file is text too, and some systems declare it so: its name tells.
    // So does a PDF or a photo its mail client declared text/plain: it is
    // read, not set aside without a row.
    const isTextAlternative = (type: string | null | undefined, name: string | null | undefined) =>
      isPlainTextPart(type) && !hasSIEFileExtension(name ?? '') && !namesDocumentFile(name)
    const hasNonTextPart = documentAttachments.some((att) => !isTextAlternative(att.contentType, att.filename))
    // The same for the parts a mail carries for its own sake (a calendar
    // invite, an S/MIME signature, a contact card): never a document,
    // and next to a part that can be one, their rejection row was a
    // "could not be read" line beside the invoice that was read
    // (crm#1809). That other part leaves a row whatever becomes of it,
    // so the mail stays visible; alone, they keep their rejection row,
    // except out of the person's own mailbox (fromOwnMailbox).
    const hasDocumentPart = documentAttachments.some(
      (att) => !isTextAlternative(att.contentType, att.filename) && !isMailMachineryPart(att.contentType),
    )
    const setsAsideMachinery = hasDocumentPart || fromOwnMailbox

    // What is left of the mail's caps for a forwarded mail's parts: the
    // documents, and the parts the history names. Only a part that can
    // become a document counts as one: not a forwarded mail's wrapper (its
    // parts are counted as they are met), a text alternative or a part a
    // mail carries for its own sake.
    let forwardedPartsLeft = MAX_PARTS_PER_EMAIL - attachments.length
    let forwardedDocumentsLeft =
      MAX_ATTACHMENTS_PER_EMAIL -
      documentAttachments.filter(
        (att) =>
          declaredDocumentType({ name: att.filename, type: att.contentType }) !== 'message/rfc822' &&
          !(hasNonTextPart && isTextAlternative(att.contentType, att.filename)) &&
          !(setsAsideMachinery && isMailMachineryPart(att.contentType)),
      ).length

    for (const att of documentAttachments) {
      if (hasNonTextPart && isTextAlternative(att.contentType, att.filename)) {
        attachmentOutcomes.push({ id: att.id, outcome: 'ignored', reason: 'text_part', mime: 'text/plain' })
        continue
      }
      if (setsAsideMachinery && isMailMachineryPart(att.contentType)) {
        attachmentOutcomes.push({ id: att.id, outcome: 'ignored', reason: 'mail_part', mime: sanitiseMime(baseContentType(att.contentType)) })
        continue
      }
      let replacedItemId: string | undefined
      try {
        // Scoped to the company so one mail to two inboxes files once
        // per inbox rather than treating the second as a retry (#2181).
        const { data: existing } = await supabase
          .from('invoice_inbox_items')
          .select('id, status, document_id, raw_email_payload')
          .eq('company_id', companyId)
          .eq('resend_email_id', dedupeKey)
          .eq('resend_attachment_id', att.id)
          .maybeSingle()
        if (existing) {
          // A row the catch below wrote for a failure on our side
          // (download, storage) is not a filing: a redelivery gets to
          // try again, as it did before the row existed. The row is
          // replaced so the unique key stays free; if the retry fails
          // too, the catch writes a fresh one. Rejections (bad type,
          // too large) and filed rows stay duplicates.
          const transient =
            existing.status === 'error' &&
            (existing.raw_email_payload as { transient?: unknown } | null)?.transient === true
          if (!transient) {
            if (isErrorRowWithoutDocument(existing)) refusedBefore.add(att.id)
            results.push({ attachment_id: att.id, inbox_item_id: existing.id, duplicate: true })
            attachmentOutcomes.push({ id: att.id, outcome: 'duplicate', inbox_item_id: existing.id })
            continue
          }
          await supabase.from('invoice_inbox_items').delete().eq('id', existing.id)
          replacedItemId = existing.id
        }

        const fetched = await att.download()
        const filename = storableText(fetched.filename)
        const declared = declaredDocumentType({ name: filename, type: fetched.contentType })
        // What the file is, not what its mail calls it: a photo sent as
        // application/pdf, a PDF sent as image/pdf (receivedFileType). The
        // upload holds the content against it.
        const download = {
          ...fetched,
          filename,
          contentType: receivedFileType(fetched.buffer, calledType(filename, declared)),
        }
        // A part not sent as a PDF whose bytes show an image is classified as
        // a declared image is: a small inline one is the sender's decoration,
        // and with nothing else filed the body is (onlyRefused below).
        if (
          !sentAsPdf(declared) &&
          isSignatureImage({ ...partShape(att, embeddedIds.has(normaliseContentId(att.contentId))), content_type: download.contentType })
        ) {
          attachmentOutcomes.push({ id: att.id, outcome: 'ignored', reason: 'signature_image', mime: download.contentType })
          continue
        }

        // Gmail "Forward as attachment" wraps the original email as message/rfc822.
        // Unwrap it and process the inner attachments as if they had arrived
        // directly, carrying the inner email's subject/from into our metadata.
        if (download.contentType === 'message/rfc822') {
          // mailparser loads here, on a forwarded mail, not with every
          // route that loads the extension registry.
          const { simpleParser } = await import('mailparser')
          const parsed = await simpleParser(Buffer.from(download.buffer))
          const innerAttachments = parsed.attachments || []
          const innerFrom = storableText(parsed.from?.text ?? '') || from
          const innerSubject = storableText(parsed.subject ?? '') || subject
          // Same signature-image rule as the outer mail: mailparser
          // lists the forwarded mail's inline logos as attachments too.
          // `related` is mailparser's "embedded in the body" (a part
          // with a content id inside multipart/related), the signal
          // the outer mail reads from the cid references.
          // Ids keep their position in the full list so a redelivery
          // dedupes against the same keys.
          const innerIsSignature = innerAttachments.map((inner) =>
            isSignatureImage({
              content_type: inner.contentType,
              content_disposition: inner.contentDisposition,
              content_id: inner.contentId,
              size: inner.size,
              embedded: inner.related,
            }),
          )
          const innerSignatureCount = innerIsSignature.filter(Boolean).length
          // Same text/plain rule as the outer mail, among the forwarded
          // mail's own parts.
          const innerHasNonTextPart = innerAttachments.some(
            (inner, i) => !innerIsSignature[i] && !isTextAlternative(inner.contentType, inner.filename),
          )
          const innerHasDocumentPart = innerAttachments.some(
            (inner, i) =>
              !innerIsSignature[i] &&
              !isTextAlternative(inner.contentType, inner.filename) &&
              !isMailMachineryPart(inner.contentType),
          )
          // The forwarded mail is classified whole first (body-only or
          // not, which parts can become documents). Only a part that can
          // become a document takes from the mail's documents: one past
          // them is left unread and counted. A part that is no document
          // (an inline logo, a text alternative) is never a file and never
          // costs one: it takes from the parts the mail's history names
          // while any are left, and past them is left out uncounted. A
          // batch of forwarded receipts, each with its logos, files every
          // receipt. Every part keeps its position, and so its key.
          const innerDropped = innerAttachments.map(() => false)
          const bodyOnly = innerSignatureCount === innerAttachments.length
          for (let i = 0; i < innerAttachments.length; i++) {
            const inner = innerAttachments[i]
            const document =
              !bodyOnly &&
              !innerIsSignature[i] &&
              !(innerHasNonTextPart && isTextAlternative(inner.contentType, inner.filename)) &&
              !((innerHasDocumentPart || fromOwnMailbox) && isMailMachineryPart(inner.contentType))
            if (document) {
              if (forwardedDocumentsLeft <= 0) {
                innerDropped[i] = true
                forwardedDropped += 1
                continue
              }
              forwardedDocumentsLeft -= 1
            } else if (forwardedPartsLeft <= 0) {
              innerDropped[i] = true
            } else {
              forwardedPartsLeft -= 1
            }
          }
          forwardedTotal += innerAttachments.length
          // A body-only forward becomes one document: its body.
          if (bodyOnly) {
            if (forwardedDocumentsLeft <= 0) {
              forwardedTotal += 1
              forwardedDropped += 1
              continue
            }
            forwardedDocumentsLeft -= 1
          }
          if (innerSignatureCount === innerAttachments.length) {
            // Gmail "Forward as attachment" of a body-only receipt: the
            // forwarded mail's body is the underlag. Same treatment as a
            // direct body-only mail; empty bodies keep the rejection.
            for (let i = 0; i < innerAttachments.length; i++) {
              if (innerDropped[i]) continue
              attachmentOutcomes.push({
                id: `${att.id}#${i}`,
                outcome: 'ignored',
                reason: 'signature_image',
                mime: sanitiseMime(innerAttachments[i].contentType),
              })
            }
            const innerTo = Array.isArray(parsed.to)
              ? parsed.to.map((a) => a.text).join(', ')
              : (parsed.to?.text ?? null)
            const innerBodyDoc = await renderEmailBodyUnderlag(
              {
                from: innerFrom,
                to: innerTo,
                subject: innerSubject,
                receivedAt: parsed.date?.toISOString() ?? receivedAt,
                messageId: parsed.messageId ?? messageId,
                html: typeof parsed.html === 'string' ? parsed.html : null,
                text: parsed.text ?? null,
              },
              { requireSubstantive: innerSignatureCount > 0 },
            )
            if (innerBodyDoc && innerBodyDoc.buffer.byteLength <= MAX_FILE_SIZE) {
              const innerBodyResult = await fileDocument(innerBodyDoc, {
                from: innerFrom,
                subject: innerSubject,
                receivedAt,
                messageId,
                bodyText,
                resendEmailId: dedupeKey,
                resendAttachmentId: att.id,
                kindHint,
              })
              recordUpload(att.id, innerBodyResult)
              continue
            }
            const rejectedId = await logRejection(att.id, download.filename, download.contentType, 'Det vidarebefordrade meddelandet innehöll inga bilagor')
            results.push({ attachment_id: att.id, error: 'eml_no_inner_attachments' })
            attachmentOutcomes.push({ id: att.id, outcome: 'rejected', reason: 'eml_no_inner_attachments', inbox_item_id: rejectedId })
            continue
          }
          // The parts are filed under their own ids (att#i), never under
          // the .eml's, so the redelivery check above cannot see them.
          // Without this a redelivery extracted every part again, the
          // first one already filed hit the unique index, and the rest
          // of the .eml was skipped behind a false error row. A failed
          // lookup only costs that check: the index still holds.
          const innerPartIds = innerAttachments.flatMap((_, i) => (innerIsSignature[i] || innerDropped[i] ? [] : [`${att.id}#${i}`]))
          const filedParts = new Map<string, string>()
          if (innerPartIds.length > 0) {
            const { data: partRows } = await supabase
              .from('invoice_inbox_items')
              .select('id, status, document_id, resend_attachment_id')
              .eq('company_id', companyId)
              .eq('resend_email_id', dedupeKey)
              .in('resend_attachment_id', innerPartIds)
            for (const row of (partRows as Array<{ id: string; status: string; document_id: string | null; resend_attachment_id: string }> | null) ?? []) {
              filedParts.set(row.resend_attachment_id, row.id)
              if (isErrorRowWithoutDocument(row)) refusedBefore.add(row.resend_attachment_id)
            }
          }
          for (let i = 0; i < innerAttachments.length; i++) {
            if (innerDropped[i]) continue
            const inner = innerAttachments[i]
            const innerDeclared = declaredDocumentType({ name: inner.filename, type: sanitiseMime(inner.contentType) })
            const innerName = sanitiseFilename(inner.filename, `attachment-${i}`)
            const innerBuffer = inner.content
            if (!innerBuffer) continue
            // Read as the outer mail's parts are, the decorations too.
            const innerType = receivedFileType(innerBuffer, calledType(inner.filename, innerDeclared))
            const innerId = `${att.id}#${i}`
            const innerShownSignature =
              !sentAsPdf(innerDeclared) &&
              isSignatureImage({
                content_type: innerType,
                content_disposition: inner.contentDisposition,
                content_id: inner.contentId,
                size: inner.size,
                embedded: inner.related,
              })
            if (innerIsSignature[i] || innerShownSignature) {
              attachmentOutcomes.push({ id: innerId, outcome: 'ignored', reason: 'signature_image', mime: innerType })
              continue
            }
            if (innerHasNonTextPart && isTextAlternative(inner.contentType, inner.filename)) {
              attachmentOutcomes.push({ id: innerId, outcome: 'ignored', reason: 'text_part', mime: 'text/plain' })
              continue
            }
            if ((innerHasDocumentPart || fromOwnMailbox) && isMailMachineryPart(inner.contentType)) {
              attachmentOutcomes.push({ id: innerId, outcome: 'ignored', reason: 'mail_part', mime: sanitiseMime(baseContentType(inner.contentType)) })
              continue
            }
            const filedPartId = filedParts.get(innerId)
            if (filedPartId) {
              results.push({ attachment_id: innerId, inbox_item_id: filedPartId, duplicate: true })
              attachmentOutcomes.push({ id: innerId, outcome: 'duplicate', inbox_item_id: filedPartId })
              continue
            }
            if (!EMAIL_ALLOWED_MIME_TYPES.has(innerType)) {
              if (
                hasSIEFileExtension(innerName) &&
                (await takeSIEFile({ id: innerId, name: innerName, mime: innerType, bytes: new Uint8Array(innerBuffer).buffer }))
              ) {
                continue
              }
              const rejectedId = await logRejection(innerId, innerName, innerType, rejectedTypeError(innerType, { forwarded: true }))
              results.push({ attachment_id: innerId, error: `Unsupported type ${innerType}` })
              attachmentOutcomes.push({ id: innerId, outcome: 'rejected', reason: 'unsupported_type', mime: innerType, inbox_item_id: rejectedId })
              continue
            }
            if (innerBuffer.byteLength > MAX_FILE_SIZE) {
              const rejectedId = await logRejection(innerId, innerName, innerType, 'Bilagan i det vidarebefordrade mejlet är för stor')
              results.push({ attachment_id: innerId, error: 'Inner attachment too large' })
              attachmentOutcomes.push({ id: innerId, outcome: 'rejected', reason: 'too_large', inbox_item_id: rejectedId })
              continue
            }
            const innerArrayBuffer =
              innerType === 'text/html'
                ? ensureHtmlDocument(innerBuffer.toString('utf8'))
                : new Uint8Array(innerBuffer).buffer
            await filePart(
              innerId,
              { name: innerName, buffer: innerArrayBuffer, type: innerType },
              {
                from: innerFrom,
                subject: innerSubject,
                receivedAt,
                messageId,
                bodyText,
                resendEmailId: dedupeKey,
                resendAttachmentId: innerId,
                kindHint,
              },
            )
          }
          continue
        }

        if (!EMAIL_ALLOWED_MIME_TYPES.has(download.contentType)) {
          // Only a file the inbox takes as nothing else: "faktura-bolaget.se"
          // declared as a PDF is a PDF.
          if (
            hasSIEFileExtension(download.filename) &&
            (await takeSIEFile({
              id: att.id,
              name: sanitiseFilename(download.filename, 'sie-fil.se'),
              mime: download.contentType,
              bytes: download.buffer,
              replacedItemId,
            }))
          ) {
            continue
          }
          const rejectedId = await logRejection(att.id, download.filename, download.contentType, rejectedTypeError(download.contentType, { forwarded: false }))
          results.push({ attachment_id: att.id, error: `Unsupported type ${download.contentType}` })
          attachmentOutcomes.push({ id: att.id, outcome: 'rejected', reason: 'unsupported_type', mime: sanitiseMime(download.contentType), inbox_item_id: rejectedId })
          continue
        }
        if (download.buffer.byteLength > MAX_FILE_SIZE) {
          const rejectedId = await logRejection(att.id, download.filename, download.contentType, 'Bilagan är för stor')
          results.push({ attachment_id: att.id, error: 'Attachment too large' })
          attachmentOutcomes.push({ id: att.id, outcome: 'rejected', reason: 'too_large', inbox_item_id: rejectedId })
          continue
        }

        // Attached .html invoices are often fragments; wrap them into a
        // self-contained document so the archive holds a renderable file.
        const attachmentBuffer =
          download.contentType === 'text/html'
            ? ensureHtmlDocument(Buffer.from(download.buffer).toString('utf8'))
            : download.buffer

        await filePart(
          att.id,
          { name: download.filename, buffer: attachmentBuffer, type: download.contentType },
          {
            from,
            subject,
            receivedAt,
            messageId,
            bodyText,
            resendEmailId: dedupeKey,
            resendAttachmentId: att.id,
            kindHint,
          },
          replacedItemId,
        )
      } catch (err) {
        console.error('[invoice-inbox/inbound] Attachment processing failed:', err)
        const message = err instanceof Error ? err.message : 'Unknown error'
        results.push({ attachment_id: att.id, error: message })
        // The failure used to leave nothing behind: the webhook answered
        // 200, Resend never retried, and the attachment was gone (#2181,
        // the reporter's second PDF). An error row keeps it in the inbox
        // where the user can see it and send it again. Skipped when the
        // upload got as far as its own row before throwing. A delivery
        // that has the file takes the row's place: a redelivery above,
        // an overlapping one when it files its item (insertDeliveryItem).
        // None after an outage that the mail can come again after.
        let failedItemId: string | undefined
        try {
          failedItemId = await itemOfPart(att.id)
        } catch {
          failedItemId = undefined
        }
        if (!failedItemId && triesAgain(err)) {
          notStored.push(err)
        } else if (!failedItemId) {
          failedItemId = await logRejection(
            att.id,
            att.filename ?? null,
            att.contentType ?? 'application/octet-stream',
            `Bilagan kunde inte tas emot: ${message.slice(0, 200)}. Skicka den igen.`,
            true,
          )
        }
        attachmentOutcomes.push({
          id: att.id,
          outcome: 'failed',
          inbox_item_id: failedItemId,
          ...(replacedItemId ? { replaced_item_id: replacedItemId } : {}),
        })
      }
    }

    // A forwarded mail's parts past the mail's caps: one record of the
    // counts, as for the mail's own parts.
    if (forwardedDropped > 0) {
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: historyId,
          aggregateType: 'System',
          aggregateId: historyId,
          eventType: 'AttachmentsTruncated',
          payload: {
            total: forwardedTotal,
            processed: forwardedTotal - forwardedDropped,
            dropped: forwardedDropped,
            forwarded: true,
          },
          actor: door.historyActor,
          occurredAt: new Date(),
        })
      } catch (err) {
        console.error('[invoice-inbox/inbound] AttachmentsTruncated (forwarded) append failed:', err)
      }
    }

    // Every attachment was refused (a calendar invite, a type outside
    // the allowlist, too large) and none was filed: the body is then
    // filed the way a body-only mail is. A booking confirmation whose
    // only attachment was an .ics left an error row and no document
    // at all, though its body was the receipt (agent feedback seq
    // 957595). Only for a substantive body, so a "see attached" note
    // next to a refused file does not become a document, and not when
    // an attachment failed on our side: that one is the likelier
    // receipt and its error row asks for it again. Filing the body next
    // to attachments that WERE filed is a separate design call. A part an
    // earlier delivery refused counts as refused: that delivery may have
    // stopped before it had the body.
    const onlyRefused = attachmentOutcomes.every((o) => o.outcome === 'rejected' || o.outcome === 'ignored' || refusedBefore.has(o.id))
    const substantive = onlyRefused && isSubstantiveMail(mail.html, mail.text)
    if (substantive) {
      const body = await fileEmailBody()
      // The refused parts' rows do not say that the body, the receipt here, is missing.
      if (!body && bodyNotFiled) notStored.push(bodyNotFiled)
      if (body && notStored.length === 0) {
        return withTruncation({
          processed: results.length + (body.duplicate ? 0 : 1),
          reason: body.duplicate ? 'email_body_duplicate' : 'email_body',
          inbox_item_id: body.inbox_item_id,
          results,
          attachments: attachmentOutcomes,
        })
      }
    }

    // Something of the mail left no trace at all. What the mail did become is
    // filed by now: the next delivery skips it and takes up the rest.
    if (notStored.length > 0) throw notStored[0]
    // Out of the person's own mailbox every part was set aside and no body
    // filed: the mail had nothing to file and leaves no row, unless its body
    // is the receipt and failed to render, which keeps the mail's own row.
    if (fromOwnMailbox && results.length === 0 && attachmentOutcomes.every((o) => o.outcome === 'ignored')) {
      if (substantive) await storeMailErrorRow(NO_ATTACHMENTS_ERROR)
      return withTruncation({ processed: 0, reason: 'no_attachments', results, attachments: attachmentOutcomes })
    }
    return withTruncation({ processed: results.length, results, attachments: attachmentOutcomes })
  }

  // The door on the mail's history event, so Inkomna mejl can say how a
  // mail with no inbox address came in, and the mail's key, which the
  // event's uuid cannot be read back to. The intake address's event is as
  // it was: a row without a door is the intake address's, and its key is
  // the correlation id.
  const doorNamed = door.arrivalSource === 'intake_email' ? {} : { door: door.arrivalSource, mail_key: dedupeKey }

  const outcomes: Array<{ target: ReceivedMailTarget; outcome: TargetOutcome }> = []
  const notFiled: unknown[] = []
  for (const target of targets) {
    let outcome: TargetOutcome
    try {
      outcome = await processForTarget(target)
    } catch (err) {
      // The other companies' copies are filed and recorded first; then the door is told.
      console.error('[invoice-inbox/inbound] Mail not filed for a company:', err)
      notFiled.push(err)
      continue
    }
    outcomes.push({ target, outcome })
    // One durable record per mail and inbox, whatever became of it
    // (#2181): the inbox list only shows rows that were filed, so a
    // mail whose every attachment failed had no trace a user could
    // find. Ids and a closed vocabulary only: no sender, no subject,
    // no address (the local part of an enskild firma's inbox is the
    // owner's name) and no sender-typed tag. processing_history is
    // append-only and outside the erasure path, and the PII validator
    // in appendProcessingHistory would refuse a numeric tag outright,
    // losing the one record this exists to keep. The panel derives
    // the address from inbox_id at read time.
    try {
      await appendProcessingHistory({
        companyId: target.companyId,
        correlationId: historyId,
        aggregateType: 'System',
        aggregateId: historyId,
        eventType: 'InboundMailReceived',
        payload: {
          inbox_id: target.inboxId,
          tags: target.tags,
          unknown_tag_count: target.unknownTagCount,
          kind_hint: target.kindHint,
          tag_conflict: target.tagConflict,
          outcome: outcome.reason ?? 'attachments',
          attachment_count: totalAttachments,
          inbox_item_id: outcome.inbox_item_id ?? null,
          attachments: outcome.attachments,
          ...doorNamed,
        },
        actor: door.historyActor,
        occurredAt: new Date(),
      })
    } catch (err) {
      console.error('[invoice-inbox/inbound] InboundMailReceived append failed:', err)
    }
  }

  for (const target of notProcessed) {
    try {
      await appendProcessingHistory({
        companyId: target.companyId,
        correlationId: historyId,
        aggregateType: 'System',
        aggregateId: historyId,
        eventType: 'InboundMailReceived',
        payload: {
          inbox_id: target.inboxId,
          tags: target.tags,
          unknown_tag_count: target.unknownTagCount,
          kind_hint: target.kindHint,
          tag_conflict: target.tagConflict,
          outcome: 'fan_out_capped',
          attachment_count: totalAttachments,
          inbox_item_id: null,
          attachments: [],
          ...doorNamed,
        },
        actor: door.historyActor,
        occurredAt: new Date(),
      })
    } catch (err) {
      console.error('[invoice-inbox/inbound] InboundMailReceived (capped) append failed:', err)
    }
  }

  // The mail itself, per company that took it in: sender, text,
  // headers and the whole .eml. After the filing so what it produced is
  // known; best effort, it never changes what the door is told.
  await recordReceivedMailArrivals(supabase, {
    mail,
    dedupeKey: mailId,
    door,
    targets: outcomes.map(({ target, outcome }) => ({
      companyId: target.companyId,
      inboxId: target.inboxId,
      tags: target.tags,
      reason: outcome.reason,
      inbox_item_id: outcome.inbox_item_id,
      attachments: outcome.attachments,
    })),
  })

  if (notFiled.length > 0) throw notFiled[0]
  return {
    handedBack: false,
    filings: outcomes.map(({ target, outcome }) => ({ companyId: target.companyId, ...outcome })),
  }
}
