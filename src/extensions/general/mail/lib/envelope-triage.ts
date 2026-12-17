/**
 * Which mail is worth opening, decided from what a mail says about itself
 * before anyone reads it: sender, subject and the attachments' names. One
 * place for both readers of a connected mailbox.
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

/**
 * Cheap pre-filter on a hit before spending a model call on it.
 *
 * Gmail's OR query is broad by design, so most hits are not receipts. Anything
 * that looks like a newsletter or a calendar notice is dropped here rather than
 * being read.
 */
const OBVIOUS_NON_RECEIPT = /\b(nyhetsbrev|newsletter|unsubscribe|prenumerera|kalender|calendar invite|inbjudan)\b/i

export function looksLikeReceipt(subject: string | null, from: string | null): boolean {
  const haystack = `${subject ?? ''} ${from ?? ''}`
  if (OBVIOUS_NON_RECEIPT.test(haystack)) return false
  return true
}

/**
 * The words a business document's mail names itself by, Swedish and English.
 * Stems where the language bends the word (faktura, fakturan, fakturor,
 * efaktura; kvitto, kvittot, kvitton); `räkning` only as a word of its own,
 * never inside beräkning. Deliberately narrow: a mail that names none of them
 * is not opened, even with a PDF attached, because a connected mailbox is
 * not an intake address and most of what it holds is not underlag.
 */
const DOCUMENT_WORDS =
  /(faktur|kvitto|kreditnota|orderbekräftelse|bokningsbekräftelse|betalningsbekräftelse|köpbekräftelse|beställningsbekräftelse|din beställning|ditt köp|betalning mottagen|hyresavi|\bräkning|underlag|verifikat|invoice|receipt|credit note|credit memo|order confirmation|booking confirmation|payment confirmation|purchase confirmation|your order|your purchase|payment received|billing statement)/i

/** The bare address in a From value (`Exempel AB <faktura@exempel.se>` or `faktura@exempel.se`), lowercased; null when there is none. */
function addressOf(value: string | null): string | null {
  if (!value) return null
  const angled = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value)
  const bare = angled ? angled[1] : value.trim()
  return bare.includes('@') && !/\s/.test(bare) ? bare.toLowerCase() : null
}

/** True when the mail names itself as a business document. */
function namesADocument(envelope: Pick<MailEnvelope, 'subject' | 'attachmentNames'>): boolean {
  if (envelope.subject && DOCUMENT_WORDS.test(envelope.subject)) return true
  return envelope.attachmentNames.some((name) => DOCUMENT_WORDS.test(name))
}

/**
 * Whether the mail reader opens this mail: it was not sent from the mailbox
 * itself (the company's own outgoing invoices are not its underlag), it is
 * not a newsletter or a calendar notice (the hunt's pre-filter), and its
 * subject or an attachment's name says it is an invoice, a receipt or a
 * confirmation of a purchase.
 */
export function isBusinessDocumentMail(
  envelope: Pick<MailEnvelope, 'from' | 'subject' | 'attachmentNames'>,
  mailboxAddress: string,
): boolean {
  const sender = addressOf(envelope.from)
  if (sender !== null && sender === mailboxAddress.trim().toLowerCase()) return false
  if (!looksLikeReceipt(envelope.subject, envelope.from)) return false
  return namesADocument(envelope)
}
