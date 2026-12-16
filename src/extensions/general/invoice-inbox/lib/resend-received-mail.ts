/**
 * The intake address's side of fileReceivedMail: a mail Resend delivered, in
 * the shape every mail door hands the Inkorg (lib/intake/received-mail.ts).
 *
 * The documents are filed under the header fields of the webhook event, as
 * the webhook always filed them; the arrival records the fetched message's
 * own (`record`). Both come from one stored message. Every read is lazy and
 * made once per mail however many companies it reaches: the cid form of the
 * HTML, each part's bytes, the raw .eml.
 */
import type { EmailReceivedEvent } from 'resend'
import type { ArrivalOriginalBytes } from '@/lib/intake/arrivals'
import type { ReceivedMail, ReceivedMailDoor } from '@/lib/intake/received-mail'
import { downloadRawEmail } from './inbound-arrival'
import { fetchInboundAttachment, fetchReceivingEmail, type ResendReceivedEmail } from './resend-inbound'

/** The intake address on the arrival and the mail's history events. */
export const RESEND_INBOUND_DOOR: ReceivedMailDoor = {
  arrivalSource: 'intake_email',
  fetchedBy: { type: 'webhook', label: 'resend-inbound' },
  historyActor: { type: 'system', id: 'resend-inbound' },
}

/** The webhook event's header fields the documents are filed under. */
export type ResendReceivedEvent = Pick<
  EmailReceivedEvent['data'],
  'email_id' | 'from' | 'to' | 'subject' | 'message_id' | 'created_at'
>

export function receivedMailFromResend(event: ResendReceivedEvent, email: ResendReceivedEmail): ReceivedMail {
  let raw: Promise<ArrivalOriginalBytes | null> | undefined
  return {
    provider: 'resend',
    providerRef: event.email_id,
    from: event.from,
    to: event.to,
    subject: event.subject,
    messageId: event.message_id,
    receivedAt: event.created_at,
    cc: email.cc ?? [],
    replyTo: email.reply_to ?? [],
    headers: email.headers,
    text: email.text,
    html: email.html,
    // Resend rewrites the HTML's cid: references to data: URIs unless asked.
    cidHtml: async () => (await fetchReceivingEmail(event.email_id, { htmlFormat: 'cid' })).html,
    attachments: (email.attachments ?? []).map((att) => ({
      id: att.id,
      filename: att.filename,
      contentType: att.content_type,
      contentDisposition: att.content_disposition,
      contentId: att.content_id,
      size: att.size,
      download: () => fetchInboundAttachment(event.email_id, att.id),
    })),
    original: email.raw?.download_url ? () => (raw ??= downloadRawEmail(email)) : null,
    record: {
      from: email.from ?? event.from,
      to: email.to ?? event.to,
      subject: email.subject ?? event.subject,
      messageId: email.message_id ?? event.message_id,
      receivedAt: event.created_at || email.created_at,
    },
  }
}
