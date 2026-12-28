import { getResendClient } from '@/lib/email/resend-client'
import type { EmailReceivedEvent, GetReceivingEmailResponseSuccess, WebhookEventPayload } from 'resend'

export type ResendReceivedEmail = GetReceivingEmailResponseSuccess

export interface ResendAttachmentDownload {
  id: string
  filename: string
  contentType: string
  buffer: ArrayBuffer
}

export class ResendSignatureError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ResendSignatureError'
  }
}

// Verifies the Svix-signed webhook payload using the RESEND_INBOUND_WEBHOOK_SECRET.
// Throws ResendSignatureError on failure, returns the parsed event on success.
export function verifyInboundWebhook(rawBody: string, requestHeaders: Headers): WebhookEventPayload {
  const secret = process.env.RESEND_INBOUND_WEBHOOK_SECRET
  if (!secret) throw new Error('RESEND_INBOUND_WEBHOOK_SECRET is required')

  // Resend's verify() expects Svix headers in a specific shape, not the raw Fetch Headers.
  const svixHeaders = {
    id: requestHeaders.get('svix-id') ?? '',
    timestamp: requestHeaders.get('svix-timestamp') ?? '',
    signature: requestHeaders.get('svix-signature') ?? '',
  }

  const resend = getResendClient()
  try {
    return resend.webhooks.verify({ payload: rawBody, headers: svixHeaders, webhookSecret: secret })
  } catch (err) {
    throw new ResendSignatureError(err instanceof Error ? err.message : 'Invalid signature')
  }
}

// Fetches the full received email (body, headers, attachment metadata) by email_id.
// By default Resend rewrites the HTML's cid: image references to data: URIs;
// htmlFormat 'cid' keeps the references as received.
export async function fetchReceivingEmail(
  emailId: string,
  opts: { htmlFormat?: 'data_uri' | 'cid' } = {}
): Promise<ResendReceivedEmail> {
  const resend = getResendClient()
  const { data, error } = await resend.emails.receiving.get(emailId, { html_format: opts.htmlFormat })
  if (error || !data) {
    throw new Error(`Failed to fetch received email ${emailId}: ${error?.message ?? 'no data'}`)
  }
  return data
}

// A download that stops answering ends here and reads as Resend being away (isOutage), so the mail is delivered again.
const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 60_000

// Fetches a single attachment's bytes via its short-lived download_url.
export async function fetchInboundAttachment(
  emailId: string,
  attachmentId: string
): Promise<ResendAttachmentDownload> {
  const resend = getResendClient()
  const { data, error } = await resend.emails.receiving.attachments.get({ emailId, id: attachmentId })
  if (error || !data) {
    // With Resend's own answer, or the download's status below, so the door can tell Resend being away from a refusal (isOutage).
    throw new Error(`Failed to fetch attachment ${attachmentId}: ${error?.message ?? 'no data'}`, { cause: error })
  }

  const response = await fetch(data.download_url, { signal: AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS) })
  if (!response.ok) {
    throw Object.assign(new Error(`Download URL returned ${response.status} for attachment ${attachmentId}`), { status: response.status })
  }
  const buffer = await response.arrayBuffer()

  return {
    id: data.id,
    filename: data.filename ?? `attachment-${data.id}`,
    contentType: data.content_type,
    buffer,
  }
}

/**
 * Every address the mail names as a recipient, To first. To alone misses the
 * inbox whenever the sender wrote another address there: a mail rule, a group
 * the inbox is a member of and Bcc all keep the original To, and the inbox is
 * named only in `received_for`, the addresses the mail servers on the way
 * delivered to. Those mails were answered 404 and lost without a trace.
 * Every field may be absent: a Bcc mail need not carry a To header at all.
 */
export function inboundRecipients(
  data: Partial<Pick<EmailReceivedEvent['data'], 'to' | 'cc' | 'bcc' | 'received_for'>>,
): string[] {
  return [...(data.to ?? []), ...(data.cc ?? []), ...(data.bcc ?? []), ...(data.received_for ?? [])]
}

export interface SharedInboxRecipient {
  /** The company_inboxes.local_part candidate, lowercased, without any +tag. */
  localPart: string
  /** Plus-address tag (the part after the first `+`), lowercased; null when absent or empty. */
  tag: string | null
}

// Parses every recipient whose domain matches our configured inbound domain,
// in original order, each split at the first `+` (RFC 5233 sub-addressing):
// `acme-x7f2+lev@inbox` matches the inbox row for `acme-x7f2` and carries
// tag `lev`. Duplicate addresses collapse to one entry. Returns all of them
// because one mail can name the same inbox twice with different tags, or two
// inboxes at once (#2181): reading only the first silently lost the rest.
export function extractSharedRecipientsForDomain(
  recipients: string[],
  domain: string,
): SharedInboxRecipient[] {
  const normalized = domain.toLowerCase()
  const seen = new Set<string>()
  const out: SharedInboxRecipient[] = []
  for (const addr of recipients) {
    // A header or a Received clause may write the address as `Name <a@b>` or `<a@b>`.
    const bare = addr.match(/<([^<>]*)>\s*$/)?.[1] ?? addr
    // The part before the @ may stand in quotes (RFC 5321), and hold a space there.
    const match = bare.match(/^\s*(?:"([^"@]+)"|([^@\s]+))@([^@\s]+?)\s*$/)
    if (!match) continue
    const [, quotedLocal, plainLocal, addrDomain] = match
    if (addrDomain.toLowerCase() !== normalized) continue
    const lower = (quotedLocal ?? plainLocal).toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    const plus = lower.indexOf('+')
    if (plus === -1) {
      out.push({ localPart: lower, tag: null })
      continue
    }
    const tag = lower.slice(plus + 1)
    out.push({ localPart: lower.slice(0, plus), tag: tag.length > 0 ? tag : null })
  }
  return out
}

// The first shared-domain recipient, or null if no recipient is on the
// domain. Kept for callers that only need to know whether the mail is on
// the shared domain at all; the webhook reads every recipient.
export function extractLocalPartForDomain(
  recipients: string[],
  domain: string,
): SharedInboxRecipient | null {
  return extractSharedRecipientsForDomain(recipients, domain)[0] ?? null
}

/** Recipients grouped by inbox local part, tags in first-seen order. */
export interface SharedInboxTarget {
  localPart: string
  tags: string[]
}

export function groupSharedRecipientsByInbox(recipients: SharedInboxRecipient[]): SharedInboxTarget[] {
  const byLocalPart = new Map<string, string[]>()
  for (const r of recipients) {
    const tags = byLocalPart.get(r.localPart) ?? []
    if (r.tag !== null && !tags.includes(r.tag)) tags.push(r.tag)
    byLocalPart.set(r.localPart, tags)
  }
  return Array.from(byLocalPart, ([localPart, tags]) => ({ localPart, tags }))
}

/** Sender-declared document kind, stored on invoice_inbox_items.kind_hint. */
export type InboxKindHint = 'supplier_invoice' | 'receipt'

// Maps the plus-address tag to a kind hint. `+lev` (leverantörsfaktura) and
// `+ver` (verifikation/underlag) are the two documented tags; anything else
// routes to the inbox with no hint, so a typo never loses a document.
export function kindHintFromTag(tag: string | null | undefined): InboxKindHint | null {
  if (tag === 'lev') return 'supplier_invoice'
  if (tag === 'ver') return 'receipt'
  return null
}

/** The documented plus-address tags. Anything else is sender-typed free text. */
export const KNOWN_INBOX_TAGS: readonly string[] = ['lev', 'ver']

/**
 * Splits a mail's tags into the documented ones (safe to store: a closed
 * vocabulary) and a count of the rest. The rest is never stored: the part
 * after `+` is whatever the sender typed, and processing_history is
 * append-only and outside the erasure path (#2181 skeptic finding).
 */
export function splitKnownInboxTags(tags: readonly string[]): { known: string[]; unknownCount: number } {
  const known: string[] = []
  let unknownCount = 0
  for (const tag of tags) {
    if (KNOWN_INBOX_TAGS.includes(tag)) known.push(tag)
    else unknownCount += 1
  }
  return { known, unknownCount }
}

/**
 * The one kind hint for a mail that reached the same inbox under several
 * tags. Distinct documented tags contradict each other (+lev and +ver on one
 * mail, #2181): then the sender has said nothing usable, the hint is null so
 * extraction classifies, and `conflict` is recorded on the mail's history
 * event. Unknown tags never count.
 */
export function resolveKindHintForTags(tags: readonly string[]): {
  kindHint: InboxKindHint | null
  conflict: boolean
} {
  const hints = new Set<InboxKindHint>()
  for (const tag of tags) {
    const hint = kindHintFromTag(tag)
    if (hint) hints.add(hint)
  }
  if (hints.size > 1) return { kindHint: null, conflict: true }
  return { kindHint: hints.values().next().value ?? null, conflict: false }
}

export function isEmailReceivedEvent(event: WebhookEventPayload): event is EmailReceivedEvent {
  return event.type === 'email.received'
}

/**
 * How long a mail over the inbox's per-minute cap is handed back to Resend
 * instead of being dropped. Resend retries a failed delivery after 5 seconds,
 * 5 minutes, 30 minutes, 2 hours, 5 hours and 10 hours: inside the first hour
 * the next attempt lands after the minute window has turned, so a burst (an
 * agent forwarding 40 receipts in 20 seconds, crm#1783) comes in a few
 * minutes late instead of not at all. A mail still over the cap after that
 * belongs to a sustained flood: it is dropped and recorded as before, so it
 * ends in a record and the cap keeps bounding what a flood costs.
 *
 * A mail that met an outage while it was filed (isOutage) is handed back for
 * as long: three more tries, and then an error row in the Inkorg.
 */
export const MINUTE_CAP_REDELIVERY_WINDOW_MS = 60 * 60 * 1000

/**
 * Whether a mail Resend received at `receivedAt` may still be handed back for
 * redelivery. An unreadable time counts as too old: the drop is the outcome
 * that always leaves a record.
 */
export function mayRedeliverOverMinuteCap(receivedAt: string | null | undefined, now: number = Date.now()): boolean {
  const received = receivedAt ? Date.parse(receivedAt) : NaN
  if (!Number.isFinite(received)) return false
  return now - received < MINUTE_CAP_REDELIVERY_WINDOW_MS
}

/**
 * A text/plain part of a mail: its plain-text alternative, or a client's
 * ATT00001.txt. Never underlag the inbox takes, and next to any other part of
 * the same mail it says nothing that part does not.
 */
export function isPlainTextPart(contentType: string | null | undefined): boolean {
  return baseContentType(contentType) === 'text/plain'
}

/** A content type without its parameters, lowercased: "Text/Calendar; method=REQUEST" is "text/calendar". */
export function baseContentType(contentType: string | null | undefined): string {
  return String(contentType ?? '').split(';')[0].trim().toLowerCase()
}

/**
 * Parts a mail carries for the mail's own sake: a calendar invite, an S/MIME
 * or PGP signature and its key, a contact card, a delivery report, a reaction.
 * None is a
 * document in any form, so none can be underlag. A closed list on purpose:
 * a type the inbox merely does not take (a TIFF, a ZIP, an XML e-invoice) may
 * be the receipt in a format to send again, and keeps its rejection row.
 */
const MAIL_MACHINERY_TYPES: ReadonlySet<string> = new Set([
  'text/calendar',
  'application/ics',
  'application/pkcs7-signature',
  'application/x-pkcs7-signature',
  'application/pgp-signature',
  'application/pgp-keys',
  'text/vcard',
  'text/x-vcard',
  'message/delivery-status',
  'message/disposition-notification',
  'text/rfc822-headers',
  // A Gmail emoji reaction to a mail, and the AMP rendering of a mail's own body.
  'text/vnd.google.email-reaction+json',
  'text/x-amp-html',
])

export function isMailMachineryPart(contentType: string | null | undefined): boolean {
  return MAIL_MACHINERY_TYPES.has(baseContentType(contentType))
}
