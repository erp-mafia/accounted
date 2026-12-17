/**
 * Which mail is worth opening, decided from what a mail says about itself
 * before anyone reads it: sender, subject and the attachments' names. The rule
 * and its words are the inflow sorter's envelope stage (lib/intake/sorter.ts,
 * sortEnvelope); both readers of a connected mailbox ask it through here.
 *
 *   looksLikeReceipt          the receipt hunt's pre-filter: a hit of its
 *                             per-purchase Gmail search that is a newsletter
 *                             or a calendar notice is dropped unread
 *                             (search-service.ts). The hunt's search query
 *                             already says what the purchase is, so this is
 *                             all it asks of an envelope.
 *   isBusinessDocumentMail    the mail reader's choice (mail-reader.ts): no
 *                             purchase to search for, so besides the hunt's
 *                             pre-filter the mail has to name itself as a
 *                             business document (an invoice, a receipt, a
 *                             confirmation of an order, a booking or a
 *                             payment) in its subject or in an attachment's
 *                             name, and must not be one the mailbox sent.
 *
 * Only a mail chosen here is ever fetched and downloaded (Connect reads and
 * copies its body for no other); every other mail of the mailbox stays
 * unread, which is what the read-only grant promises.
 */
import type { MailEnvelope } from '@accounted/connect-contract'
import { sortEnvelope } from '@/lib/intake/sorter'

export { looksLikeReceipt } from '@/lib/intake/sorter'

/** Whether the mail reader opens this mail: the sorter's envelope stage for the mailbox door. */
export function isBusinessDocumentMail(
  envelope: Pick<MailEnvelope, 'from' | 'subject' | 'attachmentNames'>,
  mailboxAddress: string,
): boolean {
  return sortEnvelope(envelope, { id: 'mailbox', mailboxAddress }).open
}
