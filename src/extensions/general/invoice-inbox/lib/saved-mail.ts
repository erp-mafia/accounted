/**
 * A saved mail a person uploads (.eml, message/rfc822) through the Inkorg's
 * Ladda upp: the file fallback of the mail doors. The file is read the way a
 * forwarded mail inside a received one is read (mailparser) and filed through
 * fileReceivedMail as the `upload` door, as the person: its attachments and,
 * when the body is the receipt, its body become documents exactly as if the
 * mail had come to the intake address, under the same limits. The whole
 * message is kept on the arrival, as the intake address keeps Resend's copy.
 *
 * Nothing reads a mailbox here: the person chose the file.
 */
import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import type { ExtensionContext } from '@/lib/extensions/types'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { readPendingDocumentUpload, removePendingDocumentUpload } from '@/lib/core/documents/document-service'
import { SAVED_MAIL_TYPE } from '@/lib/documents/upload-types'
import type { ReceivedMail, ReceivedMailDoor, ReceivedMailFiling } from '@/lib/intake/received-mail'
import { fileReceivedMail } from './file-received-mail'
import { MAX_RAW_EMAIL_BYTES } from './inbound-arrival'
import { sanitiseFilename } from './upload-and-extract'
import { uploadRateLimitedResponse } from './upload-rate-limited'

type Address = { address?: string; group?: Address[] }
type AddressField = { value: Address[] }

/** Every address a header names, groups opened, in order. */
function addressesOf(field: AddressField | AddressField[] | undefined): string[] {
  const objects: AddressField[] = Array.isArray(field) ? field : field ? [field] : []
  const entries: Address[] = objects.flatMap((object) => object.value)
  const opened: Address[] = entries.flatMap((entry): Address[] => entry.group ?? [entry])
  return opened.map((entry) => entry.address ?? '').filter((address) => address.length > 0)
}

/** A copy of the bytes in an ArrayBuffer of their own. */
function ownBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(out).set(bytes)
  return out
}

/**
 * The saved mail as a mail door hands it on, under its id: the file's
 * SHA-256, so the same file uploaded again files nothing twice
 * (fileReceivedMail keys the inbox rows `upload:<sha256>`). A part's id is
 * its position among the mail's parts.
 */
export async function receivedMailFromEml(
  bytes: ArrayBuffer,
  fileName: string,
  now: Date = new Date(),
): Promise<{ mail: ReceivedMail; dedupeKey: string }> {
  // mailparser loads here, on a saved mail, not with every route that loads
  // the extension registry.
  const { simpleParser } = await import('mailparser')
  const raw = Buffer.from(bytes)
  const parsed = await simpleParser(raw)
  const sha256 = createHash('sha256').update(raw).digest('hex')
  const headers: Record<string, string> = {}
  for (const { key, line } of parsed.headerLines ?? []) {
    if (!(key in headers)) headers[key] = line.slice(line.indexOf(':') + 1).trim()
  }
  const mail: ReceivedMail = {
    provider: 'eml',
    providerRef: sha256,
    from: parsed.from?.text ?? '',
    to: addressesOf(parsed.to),
    subject: parsed.subject ?? null,
    messageId: parsed.messageId ?? null,
    // When the mail says it was sent; a file without the header, when it came in.
    receivedAt: (parsed.date && !Number.isNaN(parsed.date.getTime()) ? parsed.date : now).toISOString(),
    cc: addressesOf(parsed.cc),
    replyTo: addressesOf(parsed.replyTo),
    headers,
    text: parsed.text ?? null,
    // mailparser puts the inline images into the HTML as data: URIs, the
    // form the body underlag embeds; the cid form is read only when needed.
    html: typeof parsed.html === 'string' ? parsed.html : null,
    cidHtml: async () => {
      const cid = await simpleParser(raw, { keepCidLinks: true })
      return typeof cid.html === 'string' ? cid.html : null
    },
    attachments: (parsed.attachments ?? []).map((part, position) => ({
      id: String(position),
      filename: part.filename ?? null,
      contentType: part.contentType ?? null,
      contentDisposition: part.contentDisposition ?? null,
      contentId: part.contentId ?? null,
      size: typeof part.size === 'number' ? part.size : null,
      download: async () => ({
        filename: part.filename || `bilaga-${position + 1}`,
        contentType: part.contentType || 'application/octet-stream',
        buffer: ownBuffer(part.content as Uint8Array),
      }),
    })),
    original: async () => ({
      bytes,
      filename: sanitiseFilename(fileName, `${sha256}.eml`),
      mime: SAVED_MAIL_TYPE,
    }),
  }
  return { mail, dedupeKey: sha256 }
}

/** The person's own upload, on the arrival, the rows and the history events. */
export function savedMailDoor(userId: string): ReceivedMailDoor {
  return {
    arrivalSource: 'upload',
    fetchedBy: { type: 'user', user_id: userId },
    historyActor: { type: 'user', id: userId },
  }
}

/**
 * What the saved mail became: its inbox items (new, or already there) and
 * proposals. `already_had`: everything it held was in the company already
 * (the same mail uploaded again, or its files sent before), so the answer
 * says so instead of "uploaded".
 */
export function savedMailAnswer(filing: ReceivedMailFiling) {
  const items: string[] = []
  // The items the mail filed anew; an item it only found again is not one.
  let fresh = 0
  if (filing.inbox_item_id && (filing.reason === 'email_body' || filing.reason === 'email_body_duplicate')) {
    items.push(filing.inbox_item_id)
    if (filing.reason === 'email_body') fresh += 1
  }
  const proposals: string[] = []
  for (const result of filing.results ?? []) {
    if (result.error) continue
    if (result.inbox_item_id && !items.includes(result.inbox_item_id)) {
      items.push(result.inbox_item_id)
      if (!result.duplicate) fresh += 1
    }
    if (result.pending_operation_id) proposals.push(result.pending_operation_id)
  }
  return {
    inbox_item_id: items[0] ?? null,
    inbox_item_ids: items,
    pending_operation_ids: proposals,
    // Nothing in the mail the inbox takes: the Inkorg says so the way it
    // does for a mailed one, with the same words.
    nothing_to_file: items.length === 0 && proposals.length === 0,
    already_had: items.length > 0 && fresh === 0 && proposals.length === 0,
    // Parts the mail's caps left unread (too many in one mail).
    truncated: filing.truncated ?? 0,
  }
}

/** A saved mail over the intake address's limit for a whole mail, refused with the limit named. */
export function savedMailTooLargeResponse(ctx: Pick<ExtensionContext, 'log' | 'requestId'>): NextResponse {
  const megabytes = MAX_RAW_EMAIL_BYTES / 1024 / 1024
  return errorResponseFromCode('INBOX_UPLOAD_TOO_LARGE', ctx.log, {
    requestId: ctx.requestId,
    messageSv: `Mejlet är för stort. Maxstorlek är ${megabytes} MB.`,
    messageEn: `The email exceeds the ${megabytes} MB size limit.`,
  })
}

/**
 * POST /upload with a saved mail. The size limit is the intake address's for
 * a whole mail; each part then meets the inbox's own (fileReceivedMail). The
 * route charged the quota before reading the file, once for the request.
 */
export async function answerSavedMailUpload(ctx: ExtensionContext, file: File): Promise<NextResponse> {
  if (file.size > MAX_RAW_EMAIL_BYTES) return savedMailTooLargeResponse(ctx)
  return answerSavedMail(ctx, await file.arrayBuffer(), file.name)
}

/**
 * POST /upload/complete with a saved mail the browser put in Storage through
 * a signed URL: one over the platform's limit on a request body, which a
 * multipart POST cannot carry. The bytes are read back here, filed exactly as
 * the multipart route files them, and the pending object is removed once the
 * mail is filed. /upload/create charged the quota, once for the upload.
 */
export async function answerSavedMailFromStorage(ctx: ExtensionContext, uploadId: string, fileName: string): Promise<NextResponse> {
  const bytes = await readPendingDocumentUpload(ctx.companyId, ctx.userId, uploadId, fileName)
  try {
    // The browser's size was its own report: the stored object is measured again.
    if (bytes.byteLength > MAX_RAW_EMAIL_BYTES) return savedMailTooLargeResponse(ctx)
    return await answerSavedMail(ctx, bytes, fileName)
  } finally {
    // Whatever the answer, a throw included, the object goes: sending again
    // (after a minute's wait, or a failure) puts the file up anew, and the
    // same mail sent again files nothing twice (its key is its content).
    try {
      await removePendingDocumentUpload(ctx.companyId, ctx.userId, uploadId, fileName)
    } catch (error) {
      ctx.log.warn('[invoice-inbox/upload/complete] Pending saved mail not removed', { reason: error instanceof Error ? error.message : String(error) })
    }
  }
}

/** A saved mail's bytes filed through fileReceivedMail as the person's upload, with the answer for the browser. */
async function answerSavedMail(ctx: ExtensionContext, bytes: ArrayBuffer, fileName: string): Promise<NextResponse> {
  let received: Awaited<ReturnType<typeof receivedMailFromEml>>
  try {
    received = await receivedMailFromEml(bytes, fileName)
  } catch (error) {
    return errorResponseFromCode('DOC_UPLOAD_INVALID_CONTENT', ctx.log, {
      requestId: ctx.requestId,
      reason: error instanceof Error ? error.message : String(error),
      messageSv: 'Filen kunde inte läsas som ett mejl. Kontrollera att den är ett sparat mejl (.eml).',
      messageEn: 'The file could not be read as an email. Check that it is a saved email (.eml).',
    })
  }

  try {
    const filed = await fileReceivedMail(ctx.supabase, {
      mail: received.mail,
      dedupeKey: received.dedupeKey,
      door: savedMailDoor(ctx.userId),
      targets: [
        { companyId: ctx.companyId, userId: ctx.userId, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false },
      ],
      // POST /upload charged this request before reading the file.
      quotaAlreadyCharged: true,
      // The person's browser sends it again after a minute quota's wait.
      mayHandBack: () => true,
      // As the dashboard's own upload: the answer does not wait for every
      // document's reading.
      deferExtraction: true,
    })
    if (filed.handedBack) {
      return uploadRateLimitedResponse({ ok: false, scope: 'minute', retryAfterSec: filed.retryAfterSec })
    }
    const [filing] = filed.filings
    // Only the day quota drops a mail that may be handed back.
    if (filing.reason === 'rate_limited') {
      return uploadRateLimitedResponse({ ok: false, scope: 'day', retryAfterSec: filing.retryAfterSec })
    }
    return NextResponse.json({ data: savedMailAnswer(filing) })
  } catch (error) {
    ctx.log.error('[invoice-inbox/upload] Saved mail failed', error)
    return errorResponseFromCode('INBOX_UPLOAD_FAILED', ctx.log, {
      requestId: ctx.requestId,
      reason: error instanceof Error ? error.message : String(error),
    })
  }
}
