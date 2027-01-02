/**
 * The inflow sorter: where a thing that came in belongs, whatever door it
 * came through. One vocabulary for every door (the destinations, the reason
 * codes, the envelope's words), in two stages:
 *
 *   sortEnvelope   the mailbox door's choice from what a mail says about
 *                  itself before anyone reads it (sender, subject, the
 *                  attachments' names): open it, or leave it unread. Only a
 *                  mail opened here is ever fetched; nothing is kept of the
 *                  rest (not_business). Cheap on purpose: no reading, no
 *                  lookup. What it opens is said in `expect`, a guess that
 *                  ranks below the reading (person > xml > reading > envelope).
 *   sortReading    the place of a read document: Inkommande, linked to the
 *                  supplier invoice it concerns, a task to handle, the
 *                  underlag of a bank row, or Dokument. The reading, the door
 *                  and the facts the caller looked up go in; a destination,
 *                  a reason code, a confidence and the target come out. It
 *                  decides the place only: nothing here books, links, moves
 *                  or stores anything.
 *
 * The receipt hunt's pre-filter (looksLikeReceipt), the inbox's view of a
 * bill (inboxSawABill) and of a person's own upload (putInUnderlagByAPerson),
 * and the rule Arkiv's routing moves a record to Dokument by
 * (leavesForDokument) live here too, so the envelope's guess, Arkiv's routing
 * and the sorter read one vocabulary.
 *
 * Reason codes are codes from the closed lists below, never sender text.
 * Confidence is in the evidence words a person is shown (exact, strong,
 * likely; lib/suggestion-log/receipt-display.ts).
 *
 * Pure: no client, no I/O. Kernel code (lib/intake): it imports no block at
 * runtime, so every door can call it.
 */
import type { MailEnvelope } from '@accounted/connect-contract'
import { isAddressedToAnotherCompany, isOwnIssuedInvoice, resolveInboxKind, type InboxDocumentKind } from '@/lib/documents/inbox-kind'
import { pairsOnBankRow, type BankMatchEvidenceLevel } from '@/lib/documents/inbox-bank-match'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { equalOre, roundOre } from '@/lib/money'
import { supplierInvoiceDisplayFigures } from '@/lib/bookkeeping/supplier-invoice-display-figures'
import type { IntakeSourceId } from '@/lib/intake/sources'
import type { EvidenceLevel } from '@/lib/suggestion-log/receipt-display'
import type { CreditTargetResolution } from '@/lib/supplier-invoices/credit-target'
import type { RegisteredSupplierInvoice, SupplierInvoiceDuplicateLookup } from '@/lib/supplier-invoices/duplicate-lookup'
import { EXTRACTED_DOCUMENT_ROLES, type ExtractedDocumentRole } from '@/types'
import { nothingToBook } from './nothing-to-book'

// ---------------------------------------------------------------------------
// The vocabulary
// ---------------------------------------------------------------------------

/**
 * Where a read document goes. `not_business` is not among them: it is the
 * envelope's answer for a mail left unread (sortEnvelope), and nothing of
 * such a mail is kept.
 */
export const SORT_DESTINATIONS = ['inkommande', 'link_invoice', 'task', 'bank_pair', 'dokument'] as const
export type SortDestination = (typeof SORT_DESTINATIONS)[number]

/**
 * Why a document went where it went, per destination:
 *
 *   inkommande
 *     person_upload            a person filed it there by hand (putInUnderlagByAPerson)
 *     unread                   no reading yet
 *     own_sale                 the company's own sales invoice (isOwnIssuedInvoice)
 *     reminder_unmatched       a reminder with no exact registered invoice
 *     reminder_with_fee        a reminder of an exact registered invoice that charges for itself: a line
 *                              naming a reminder, a fee or interest, or a total above what is left to pay
 *     reminder_amount_differs  a reminder of an exact registered invoice whose total is not exactly what is
 *                              left on it: no total read, less than is left, or the invoice is paid
 *     copy_unmatched           a copy with no exact registered invoice
 *     credit_unmatched         a credit note whose billing reference names no single invoice of its supplier
 *     confirmation_unpaired    an order or booking confirmation with no bank row
 *     purchase                 a receipt or a supplier invoice
 *     addressed_elsewhere      a receipt or a supplier invoice addressed to another company (isAddressedToAnotherCompany)
 *     bill_seen                an amount on a letter or another document (inboxSawABill)
 *     unknown                  nothing says otherwise
 *     person_returned          a person put it back in Inkommande (Ångra on a link, Lägg i Inkommande on a
 *                              task, from Senast borttagna, or by its type in Dokument): never sorted again
 *   link_invoice
 *     reminder_invoice_number  a reminder, the supplier card's invoice with its number and date
 *     reminder_same_document   a reminder, the supplier card's invoice with its OCR, date and amount
 *     copy_invoice_number      a copy, by number and date
 *     copy_same_document       a copy, by OCR, date and amount
 *     credit_billing_reference a credit note, the invoice its billing reference names
 *   task
 *     authority_letter         a letter from an authority, shown to be one, with nothing on it to book
 *     bank_notice              a notice (a bank's, an insurer's), read as one, with nothing on it to book
 *   bank_pair
 *     order_confirmation       the underlag of the bank row that paid the order
 *     booking_confirmation     the underlag of the bank row that paid the booking
 *   dokument
 *     arkiv_type               Arkiv typed it as a record, not underlag
 *     person_arkiv_type        a person typed it so in Dokument
 */
export const SORT_REASONS = {
  inkommande: [
    'person_upload',
    'unread',
    'own_sale',
    'reminder_unmatched',
    'reminder_with_fee',
    'reminder_amount_differs',
    'copy_unmatched',
    'credit_unmatched',
    'confirmation_unpaired',
    'purchase',
    'addressed_elsewhere',
    'bill_seen',
    'unknown',
    'person_returned',
  ],
  link_invoice: [
    'reminder_invoice_number',
    'reminder_same_document',
    'copy_invoice_number',
    'copy_same_document',
    'credit_billing_reference',
  ],
  task: ['authority_letter', 'bank_notice'],
  bank_pair: ['order_confirmation', 'booking_confirmation'],
  dokument: ['arkiv_type', 'person_arkiv_type'],
} as const satisfies Record<SortDestination, readonly string[]>

export type SortReasonOf<D extends SortDestination> = (typeof SORT_REASONS)[D][number]
export type SortReason = SortReasonOf<SortDestination>

/**
 * The rules sortReading decides by, written with every decision (DocumentSorted), raised whenever they change
 * where a document goes:
 *   1  the first rules;
 *   2  a task only on positive evidence and with nothing to book, never by the door; a reminder that asks
 *      for more than is left on its invoice stays in Inkommande;
 *   3  a reminder links by itself only when its total is read and is exactly what is left on its invoice,
 *      and no line names a reminder, a fee or interest;
 *   4  what a door said the document is before it was read (a digital mailbox's own word for a letter)
 *      counts as its role where the reading names none (DoorContext);
 *   5  a purchase addressed to another company (isAddressedToAnotherCompany) is only likely, never strong.
 */
export const SORT_RULES_VERSION = 5

/** How sure the sorter is of the place, in the words a person is shown. A person's own choice is not the sorter's. */
export type SortConfidence = Exclude<EvidenceLevel, 'your_choice'>
export const SORT_CONFIDENCES = ['exact', 'strong', 'likely'] as const satisfies readonly SortConfidence[]

/** What a linked or paired document points at. */
export type SortTarget = { supplierInvoiceId: string } | { transactionId: string }

export interface SortDecision {
  destination: SortDestination
  reason: SortReason
  confidence: SortConfidence
  target?: SortTarget
}

function decide<D extends SortDestination>(
  destination: D,
  reason: SortReasonOf<D>,
  confidence: SortConfidence,
  target?: SortTarget,
): SortDecision {
  return target ? { destination, reason, confidence, target } : { destination, reason, confidence }
}

// ---------------------------------------------------------------------------
// The envelope stage (the mailbox door)
// ---------------------------------------------------------------------------

/**
 * The receipt hunt's pre-filter on a hit before spending a model call on it.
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

/** What the envelope's words say the mail holds: a guess the reading overrules. */
export interface EnvelopeExpectation {
  kind: InboxDocumentKind | null
  role: ExtractedDocumentRole | null
}

/**
 * The words a business document's mail names itself by, Swedish and English,
 * each group with what it suggests the mail holds; the first group that
 * matches, subject before attachment names, is the expectation. Stems where
 * the language bends the word (faktura, fakturan, fakturor, efaktura; kvitto,
 * kvittot, kvitton); `räkning` only as a word of its own, never inside
 * beräkning. Deliberately narrow: a mail that names none of them is not
 * opened, even with a PDF attached, because a connected mailbox is not an
 * intake address and most of what it holds is not underlag.
 */
const ENVELOPE_WORD_GROUPS: ReadonlyArray<{ words: readonly string[]; expect: EnvelopeExpectation }> = [
  { words: ['kreditnota', 'credit note', 'credit memo'], expect: { kind: 'credit_note', role: null } },
  {
    words: [
      'kvitto',
      'betalningsbekräftelse',
      'betalning mottagen',
      'betalning genomförd',
      'receipt',
      'payment confirmation',
      'payment received',
      'payment successful',
    ],
    expect: { kind: 'receipt', role: 'receipt' },
  },
  {
    words: ['orderbekräftelse', 'köpbekräftelse', 'beställningsbekräftelse', 'din beställning', 'ditt köp', 'order confirmation', 'purchase confirmation', 'your order', 'your purchase'],
    expect: { kind: 'receipt', role: 'order_confirmation' },
  },
  { words: ['bokningsbekräftelse', 'booking confirmation'], expect: { kind: 'receipt', role: 'booking_confirmation' } },
  { words: ['faktur', 'hyresavi', '\\bräkning', 'invoice', 'billing statement'], expect: { kind: 'supplier_invoice', role: null } },
  { words: ['underlag', 'verifikat'], expect: { kind: null, role: null } },
]

const wordsPattern = (words: readonly string[]): RegExp => new RegExp(`(${words.join('|')})`, 'i')

/** Every word of every group: whether the mail names itself as a business document at all. */
const DOCUMENT_WORDS = wordsPattern(ENVELOPE_WORD_GROUPS.flatMap((group) => group.words))
const GROUP_PATTERNS = ENVELOPE_WORD_GROUPS.map((group) => ({ pattern: wordsPattern(group.words), expect: group.expect }))

/** The bare address in a From value (`Exempel AB <faktura@exempel.se>` or `faktura@exempel.se`), lowercased; null when there is none. */
function addressOf(value: string | null): string | null {
  if (!value) return null
  const angled = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value)
  const bare = angled ? angled[1] : value.trim()
  return bare.includes('@') && !/\s/.test(bare) ? bare.toLowerCase() : null
}

type EnvelopeFields = Pick<MailEnvelope, 'from' | 'subject' | 'attachmentNames'>

/**
 * A mail address in a subject is no word of it. A mailbox called invoice@ or
 * faktura@ is named in the subjects of mails about the account itself: a
 * Google security alert ("Säkerhetsvarning för invoice@..."), a hosting
 * provider's notice, a support chat ("Chat from Bolaget (invoice@...)").
 * Each was opened and filed as underlag because the address holds the word.
 */
const MAIL_ADDRESS = /[^\s<>()[\]"',;]+@[^\s<>()[\]"',;]+/g
const subjectWords = (subject: string | null): string => (subject ?? '').replace(MAIL_ADDRESS, ' ')

/** True when the mail names itself as a business document. */
function namesADocument(envelope: Pick<MailEnvelope, 'subject' | 'attachmentNames'>): boolean {
  if (DOCUMENT_WORDS.test(subjectWords(envelope.subject))) return true
  return envelope.attachmentNames.some((name) => DOCUMENT_WORDS.test(name))
}

function expectationOf(envelope: Pick<MailEnvelope, 'subject' | 'attachmentNames'>): EnvelopeExpectation {
  for (const text of [subjectWords(envelope.subject), ...envelope.attachmentNames]) {
    const group = GROUP_PATTERNS.find((g) => g.pattern.test(text))
    if (group) return { ...group.expect }
  }
  return { kind: null, role: null }
}

/** The door an envelope is sorted for: only a connected mailbox has one (an intake address is written to on purpose). */
export interface EnvelopeDoor {
  id: Extract<IntakeSourceId, 'mailbox'>
  /** The mailbox's own address: what it sent itself is not its underlag. */
  mailboxAddress: string
}

/**
 * Why a mail is left unread:
 *   sent_by_mailbox         the mailbox sent it (the company's own outgoing invoices);
 *   newsletter_or_calendar  a newsletter or a calendar notice (the hunt's pre-filter);
 *   notification            an issue tracker's or a code host's notification (NOTIFICATION_SENDERS);
 *   conversation            a reply with nothing attached: people writing about a document (REPLY_SUBJECT);
 *   names_no_document       neither its subject nor an attachment's name names a business document.
 */
export const ENVELOPE_REASONS = ['sent_by_mailbox', 'newsletter_or_calendar', 'notification', 'conversation', 'names_no_document'] as const
export type EnvelopeReason = (typeof ENVELOPE_REASONS)[number]

export type EnvelopeSort = { open: false; reason: EnvelopeReason } | { open: true; expect: EnvelopeExpectation }

/**
 * Whether the mailbox door opens this mail: it was not sent from the mailbox
 * itself, it is not a newsletter, a calendar notice, a tracker's notification
 * or a reply with nothing attached, and its subject or an attachment's name
 * says it is an invoice, a receipt or a confirmation of a purchase.
 */
export function sortEnvelope(envelope: EnvelopeFields, door: EnvelopeDoor): EnvelopeSort {
  const sender = addressOf(envelope.from)
  if (sender !== null && sender === door.mailboxAddress.trim().toLowerCase()) return { open: false, reason: 'sent_by_mailbox' }
  if (!looksLikeReceipt(envelope.subject, envelope.from)) return { open: false, reason: 'newsletter_or_calendar' }
  if (sender !== null && NOTIFICATION_SENDERS.some((pattern) => pattern.test(sender))) return { open: false, reason: 'notification' }
  if (envelope.attachmentNames.length === 0 && REPLY_SUBJECT.test(envelope.subject ?? '')) return { open: false, reason: 'conversation' }
  if (!namesADocument(envelope)) return { open: false, reason: 'names_no_document' }
  return { open: true, expect: expectationOf(envelope) }
}

/**
 * A reply in a conversation ("Re:", "Sv:", "Svar:", "AW:", "Antw:"): people
 * writing about an invoice or a receipt ("Re: Problem med betalning av
 * fakturan"), not the document. Only without an attachment: a supplier that
 * replies with the invoice attached is opened as before. A forward ("Fwd:",
 * "VB:") is someone sending a document on, and is never one.
 */
const REPLY_SUBJECT = /^\s*(?:re|sv|svar|aw|antw)\s*:/i

/**
 * The addresses an issue tracker or a code host sends its notifications from:
 * a ticket titled "Korttransaktioner med kvitton" is about receipts, never
 * one. Only the notification senders: GitHub's and GitLab's own receipts come
 * from their billing addresses, which are opened as before.
 */
const NOTIFICATION_SENDERS: readonly RegExp[] = [
  /^gitlab@mg\.gitlab\.com$/,
  /^notifications@github\.com$/,
  /^(?:jira|confluence)@[a-z0-9-]+\.atlassian\.net$/,
  /^notifications@linear\.app$/,
  /^notify@mail\.notion\.so$/,
  /^no-reply@asana\.com$/,
]

// ---------------------------------------------------------------------------
// The inbox's view of a bill and of a person's upload (Arkiv's routing reads these too)
// ---------------------------------------------------------------------------

/**
 * A queue item stays in Underlag, whatever Arkiv typed its document, when the inbox reader saw a bill in it:
 * a receipt or supplier invoice, or an amount on a government letter or on a document Arkiv could only call
 * "other". Where the two readers disagree, a person decides, and a person only sees Underlag. Seen 2026-09-25:
 * congestion-tax bills typed as Skatteverket decisions, credit notes typed "other" and supplier invoices typed
 * as customer invoices left the queue for a section their companies could not open. The company's own sales
 * invoice stays too (crm#1830): Underlag is where it is linked to the payment it brought in, or dropped.
 * The amount counts whatever its sign (crm#1887): a bank's advice of money paid out reads as a negative total,
 * and it is as much a verifikat's underlag as a bill is.
 */
export function inboxSawABill(extracted: Record<string, unknown> | null | undefined, arkivType: string): boolean {
  if (!extracted) return false
  if (isOwnIssuedInvoice(extracted)) return true
  const kind = typeof extracted.documentKind === 'string' ? extracted.documentKind : null
  if (kind === 'receipt' || kind === 'supplier_invoice' || kind === 'credit_note') return true
  const totals = extracted.totals as { total?: unknown } | null | undefined
  const total = typeof totals?.total === 'number' ? totals.total : Number(totals?.total ?? 0)
  if (!(Number.isFinite(total) && total !== 0)) return false
  return kind === 'government_letter' || arkivType === 'other'
}

/**
 * A person put it in Underlag by hand (crm#1954): the dashboard's upload door files its item with source 'upload'
 * and no door stamp, which every other door writing source 'upload' sets (Arkiv's queueing, MCP, partner and
 * digital-mailbox deliveries, lib/intake/sources.ts). An 'api' document under such an item is an MCP upload from
 * before the MCP tools stamped theirs. The routing leaves such an item in Underlag whatever the model types it: a
 * person filed it to be handled there, and only their own type in Dokument moves it.
 */
export function putInUnderlagByAPerson(
  item: { source?: string | null; channel_context?: { intake_source?: unknown; channel?: unknown } | null },
  documentUploadSource: string | null | undefined,
): boolean {
  if (item.source !== 'upload' || documentUploadSource === 'api') return false
  return item.channel_context?.intake_source == null && item.channel_context?.channel == null
}

/**
 * The kind the sender or the door declared with an item (a mail to the +lev or +ver address, a partner's or a
 * mailbox's invoice), null when none. kind_hint holds it, but also the type Arkiv itself queued a document as
 * (route-from-arkiv.ts), and that is a model's guess: it never stands against what Arkiv types the document later,
 * so the copy of an invoice the company issued, once queued as a purchase, still leaves. An item Arkiv queued is told
 * by its channel_context, the door's stamp and nothing else: a door that declares a kind writes more there, and the
 * company's inbox address writes nothing. The re-check's own stamp (rechecked_at, recheck-open-mail.ts) lands on
 * items of every door, so it says nothing about the door and is not counted.
 */
export function declaredKindOf(item: {
  kind_hint?: string | null
  channel_context?: { readonly [key: string]: unknown } | null
}): string | null {
  const context = item.channel_context
  const queuedByArkiv = context?.intake_source != null && Object.keys(context).every((key) => key === 'intake_source' || key === 'rechecked_at')
  return queuedByArkiv ? null : (item.kind_hint ?? null)
}

/**
 * Whether a document Arkiv typed as a record (an agreement, a decision, minutes) leaves Inkommande for Dokument,
 * and on whose type: Arkiv's routing (route-from-arkiv.ts) moves an open item by it, and sortReading's rule 6
 * decides by it, so the two never disagree. Only for a company that sees the Dokument section, never when the
 * inbox reader saw a bill in it (inboxSawABill), and only on a person's type for what a person put in Underlag or
 * back there (personUpload) and for what was declared an invoice or a receipt (declaredKind). A model that types such
 * a document as something else disagrees with the one who sent it, and that is a person's to settle: a mail that only
 * links to its invoice was typed "other" and left the Inkorg its sender had addressed it to. Null when it stays.
 * Whether the type is one Underlag books from, and whether the item is still open, are the caller's.
 */
export function leavesForDokument(input: {
  reading: Record<string, unknown> | null | undefined
  docType: string
  decidedBy: 'model' | 'human'
  /** The kind the sender or the door declared (declaredKindOf), null when none. */
  declaredKind: string | null | undefined
  personUpload: boolean
  dokumentSectionOpen: boolean
}): SortReasonOf<'dokument'> | null {
  if (!input.dokumentSectionOpen || inboxSawABill(input.reading, input.docType)) return null
  if (input.decidedBy === 'human') return 'person_arkiv_type'
  return input.personUpload || input.declaredKind ? null : 'arkiv_type'
}

// ---------------------------------------------------------------------------
// The content stage
// ---------------------------------------------------------------------------

/**
 * The reading as the inbox stores it on the item (invoice_inbox_items.extracted_data,
 * InvoiceExtractionResult): only the fields the sorter reads.
 */
export type SortableReading = {
  documentKind?: string | null
  documentRole?: string | null
  sellerIsOwnCompany?: boolean | null
  supplier?: { name?: string | null; bankgiro?: string | null; plusgiro?: string | null; iban?: string | null } | null
  invoice?: {
    invoiceNumber?: string | null
    invoiceDate?: string | null
    dueDate?: string | null
    paymentReference?: string | null
    currency?: string | null
    creditedInvoiceNumber?: string | null
  } | null
  totals?: { subtotal?: unknown; vatAmount?: unknown; total?: unknown } | null
  lineItems?: ReadonlyArray<{ description?: string | null; lineTotal?: unknown; unitPrice?: unknown }> | null
  vatBreakdown?: ReadonlyArray<{ amount?: unknown }> | null
  prominentAmounts?: ReadonlyArray<{ amount?: unknown }> | null
}

/** What the caller looked up for the document. Each is optional: a fact not passed is a fact not known. */
export interface SortFacts {
  /** A person filed it by hand (putInUnderlagByAPerson): it stays in Inkommande. */
  personUpload?: boolean
  /** The kind the sender or the door declared (declaredKindOf): the model's record type never moves it to Dokument. */
  declaredKind?: string | null
  /** The supplier card the document is from (the item's matched supplier). */
  supplierId?: string | null
  /**
   * The supplier card's live invoices under the reading's number and OCR:
   * lookupSupplierInvoiceDuplicates (lib/supplier-invoices/duplicate-lookup.ts)
   * asked with the reading's number, OCR, invoice date and amount.
   */
  registeredInvoice?: Pick<SupplierInvoiceDuplicateLookup, 'number' | 'reference'> | null
  /** The invoice a credit note credits: resolveInboxCreditTarget (lib/supplier-invoices/credit-target.ts). */
  creditTarget?: Pick<CreditTargetResolution, 'status' | 'matched_on' | 'invoice'> | null
  /** The bank row it is paired with ('paired': matched_transaction_id) or proposed for (bank_match_*). */
  bankMatch?: { transactionId: string; level: BankMatchEvidenceLevel | 'paired' } | null
  /**
   * What Arkiv typed the document, when it has. `underlag`: a type Underlag books from (UNDERLAG_DOC_TYPES).
   * Its `decision.skatteverket` (a decision or letter from Skatteverket with nothing to pay) is the evidence an
   * authority's letter is one (sortReading rule 7).
   */
  arkiv?: { docType: string; underlag: boolean; decidedBy: 'model' | 'human' } | null
  /** Whether the company sees the Dokument section (isArkivSectionEnabled): nothing leaves for a page it cannot open. */
  dokumentSectionOpen?: boolean
}

/**
 * What a door said the document is before anyone read it, kept with the item (doorContextOf): a digital
 * mailbox's own word for it (Kivra, Billo). It ranks below the reading (person > xml > reading > door): it gives
 * the document's role only where the reading names none, and only a role that fits the kind read
 * (documentRoleOf). It is what was said about the document, never the door itself: whatever door said the same,
 * the same reading sorts the same.
 */
export interface DoorContext {
  role: ExtractedDocumentRole | null
}

/**
 * The door context an item carries, from its channel_context: a digital mailbox's `letter`
 * (channel_context.mailbox_kind, lib/digital-mailboxes/receive.ts) is a letter's role. Its other kinds say
 * nothing more: an invoice or a receipt is declared as the kind (kind_hint) already, and `other` says nothing.
 */
export function doorContextOf(channelContext: { readonly [key: string]: unknown } | null | undefined): DoorContext | null {
  return channelContext?.mailbox_kind === 'letter' ? { role: 'letter' } : null
}

export interface SortReadingInput {
  /** The door it came through: kept with the decision, never a rule of its own (the same reading sorts the same through every door). */
  door: IntakeSourceId | null
  /** The reading; null while it is not read. */
  reading: SortableReading | null
  /** The kind declared with the item (kind_hint): a door's +lev / +ver, Arkiv's queueing, a person's type. */
  kindHint?: string | null
  /** What the door said the document is before it was read (doorContextOf): below the reading. */
  doorContext?: DoorContext | null
  facts?: SortFacts
}

/**
 * Which of the looked-up facts sortReading's rules read for a reading: the supplier card's registered invoice
 * for a reminder or a copy, the credit target for a credit note with a billing reference. A lookup not asked
 * for is never made: every door, and the backtest, asks these and no others.
 */
export function sortLookups(
  reading: SortableReading | null,
  kindHint?: string | null,
  doorContext?: DoorContext | null,
): { registeredInvoice: boolean; creditTarget: boolean } {
  if (!reading) return { registeredInvoice: false, creditTarget: false }
  const kind = sortableKind(reading, kindHint)
  const role = documentRoleOf(reading, kind, doorContext?.role)
  return {
    registeredInvoice: role === 'reminder' || role === 'copy',
    creditTarget: kind === 'credit_note' && !!reading.invoice?.creditedInvoiceNumber?.trim(),
  }
}

/** The kinds each role refines; a role given against another kind is not trusted. */
const ROLE_KINDS: Readonly<Record<ExtractedDocumentRole, ReadonlyArray<InboxDocumentKind>>> = {
  invoice: ['supplier_invoice'],
  reminder: ['supplier_invoice'],
  copy: ['supplier_invoice'],
  receipt: ['receipt'],
  order_confirmation: ['receipt'],
  booking_confirmation: ['receipt'],
  notice: ['government_letter', 'other'],
  letter: ['government_letter', 'other'],
}

export function isExtractedDocumentRole(value: unknown): value is ExtractedDocumentRole {
  return typeof value === 'string' && (EXTRACTED_DOCUMENT_ROLES as readonly string[]).includes(value)
}

/** "Påminnelse", "Påminnelseavgift", "Betalningspåminnelse", "Reminder fee": a line of the document that is about being reminded. */
const REMINDER_LINE = /påminnelse|reminder/i

/**
 * What the document is within its kind: the reading's documentRole when it
 * fits the kind, else what the reading's own fields show, else what the door
 * said it is (DoorContext) when that fits the kind. Conservative when absent:
 * only a reminder is told from its lines (a line that charges or names the
 * reminder); a copy, a confirmation or a notice needs the role read, and a
 * letter the role read or the door's word for it.
 */
export function documentRoleOf(
  reading: SortableReading,
  kind: InboxDocumentKind | null,
  doorRole: ExtractedDocumentRole | null = null,
): ExtractedDocumentRole | null {
  const given = isExtractedDocumentRole(reading.documentRole) ? reading.documentRole : null
  if (given) return kind && ROLE_KINDS[given].includes(kind) ? given : null
  if (kind === 'supplier_invoice' && (reading.lineItems ?? []).some((line) => REMINDER_LINE.test(line.description ?? ''))) return 'reminder'
  if (doorRole && kind && ROLE_KINDS[doorRole].includes(kind)) return doorRole
  return null
}

/** The kind the sorter reads: the declared hint first, then the reading (resolveInboxKind). */
export function sortableKind(reading: SortableReading | null, kindHint?: string | null): InboxDocumentKind | null {
  return resolveInboxKind({ kind_hint: kindHint ?? null, extracted_data: reading })
}

/** What a reading's figures ask the supplier invoice register (lookupSupplierInvoiceDuplicates). */
export function registerLookupInput(reading: SortableReading) {
  const total = reading.totals?.total
  return {
    number: reading.invoice?.invoiceNumber ?? null,
    reference: reading.invoice?.paymentReference ?? null,
    invoiceDate: reading.invoice?.invoiceDate ?? null,
    total: typeof total === 'number' && Number.isFinite(total) ? total : null,
    currency: reading.invoice?.currency ?? null,
  }
}

/**
 * The supplier invoice a reminder or a copy is of, exactly: on the supplier
 * card, the same document again by OCR, invoice date and amount (the twin of
 * duplicate-lookup.ts), or the invoice with the reading's number and its
 * invoice date. A number alone is no proof: suppliers reuse them.
 */
export function exactInvoice(
  reading: SortableReading,
  lookup: SortFacts['registeredInvoice'],
): { on: 'invoice_number' | 'same_document'; invoice: RegisteredSupplierInvoice } | null {
  if (!lookup) return null
  const twin = lookup.reference?.twin
  if (twin) return { on: 'same_document', invoice: twin }
  const byNumber = lookup.number
  const number = reading.invoice?.invoiceNumber?.trim()
  const date = reading.invoice?.invoiceDate ?? null
  if (!byNumber || !number || byNumber.supplier_invoice_number !== number) return null
  if (!date || !ISO_DATE_RE.test(date) || byNumber.invoice_date !== date) return null
  // Another currency is another document, whatever its number says.
  if (currencyCode(reading.invoice?.currency) !== currencyCode(byNumber.currency)) return null
  return { on: 'invoice_number', invoice: byNumber }
}

/** A currency code as it is compared: no code is SEK, and case does not count. */
const currencyCode = (code: string | null | undefined): string => (code || 'SEK').trim().toUpperCase()

/** A number the reading holds, else null: a number, or a numeric string (an older reading's). */
function amountOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(n) ? n : null
}

/**
 * A line of a reminder that may charge for itself: one that names a reminder ("Påminnelse",
 * "Påminnelseavgift", "Reminder"), a fee ("Avgift", "Fee") or interest ("Dröjsmålsränta", "Interest"),
 * or collection. Read wide on purpose: an invoice's own fee lines ("Månadsavgift") come back on its
 * reminder too, and such a reminder is left to a person rather than linked by itself.
 */
const FEE_LINE = /påminnelse|avgift|ränta|inkasso|reminder|\bfees?\b|interest|late\s*charge/i

/**
 * What is left to pay on the registered invoice, as its payment stands (registeredInvoicePayment): the
 * amount the invoice list shows for it (öresavrundning applied, supplierInvoiceDisplayFigures), less what
 * is paid. Nothing for a paid invoice.
 */
function leftToPay(invoice: RegisteredSupplierInvoice): number {
  if (invoice.payment.state === 'paid') return 0
  const toPay = Math.abs(
    supplierInvoiceDisplayFigures({ total: Number(invoice.total), currency: invoice.currency, ore_rounding: invoice.ore_rounding }).toPay,
  )
  if (invoice.payment.state === 'partially_paid') return Math.max(0, roundOre(toPay - Math.abs(invoice.payment.paid_amount)))
  return toPay
}

/**
 * Why a reminder of an exact registered invoice is not linked by itself, or null when it is: it links only
 * when its total is read and is exactly, to the öre, what is left on the invoice, and no line names a
 * reminder, a fee or interest. A line that charges, or a total above what is left, is a fee
 * (reminder_with_fee); no total, a total below what is left, or an invoice already paid is an amount a
 * person checks (reminder_amount_differs).
 */
function reminderStays(reading: SortableReading, invoice: RegisteredSupplierInvoice): 'reminder_with_fee' | 'reminder_amount_differs' | null {
  if ((reading.lineItems ?? []).some((line) => FEE_LINE.test(line.description ?? ''))) return 'reminder_with_fee'
  const total = amountOf(reading.totals?.total)
  const left = leftToPay(invoice)
  if (total === null || left <= 0) return 'reminder_amount_differs'
  if (equalOre(Math.abs(total), left)) return null
  return Math.abs(total) > left ? 'reminder_with_fee' : 'reminder_amount_differs'
}

/** Nothing on the reading a booking or a payment could use (./nothing-to-book.ts, its own module for the Inkorg's first view). */
export { nothingToBook }

/**
 * Arkiv's types that show a government letter is a letter to handle, not underlag: a decision, a register
 * letter or an extract from Skatteverket with nothing to pay on it (taxonomy.ts). A skattekonto statement
 * (tax_account_statement) is booked from, and is never one.
 */
const AUTHORITY_LETTER_TYPES: ReadonlySet<string> = new Set(['decision.skatteverket'])

/**
 * The invoice a credit note's billing reference names, on the supplier card
 * it is from: exact when the credit is for the invoice's whole amount, strong
 * when for part of it. Anything else (no reference, another supplier's
 * invoice, several fits, an amount that differs, credited already) is left to
 * a person.
 */
function creditLink(reading: SortableReading, facts: SortFacts): SortDecision | null {
  const reference = reading.invoice?.creditedInvoiceNumber?.trim()
  const target = facts.creditTarget
  if (!reference || !target?.invoice || !facts.supplierId) return null
  if (target.matched_on !== 'invoice_number' || target.invoice.supplier_id !== facts.supplierId) return null
  const supplierInvoiceId = target.invoice.supplier_invoice_id
  if (target.status === 'matched') return decide('link_invoice', 'credit_billing_reference', 'exact', { supplierInvoiceId })
  if (target.status === 'partial') return decide('link_invoice', 'credit_billing_reference', 'strong', { supplierInvoiceId })
  return null
}

/** The reason codes of a reminder and a copy: linked by number or as the same document, or left unmatched. */
const LINK_REASONS = {
  reminder: { invoice_number: 'reminder_invoice_number', same_document: 'reminder_same_document', unmatched: 'reminder_unmatched' },
  copy: { invoice_number: 'copy_invoice_number', same_document: 'copy_same_document', unmatched: 'copy_unmatched' },
} as const

/** A bank row's level as the sorter's confidence: only a level shown on the bank row itself pairs (pairsOnBankRow). */
function pairingConfidence(level: BankMatchEvidenceLevel | 'paired'): SortConfidence | null {
  if (level === 'paired') return 'exact'
  if (!pairsOnBankRow(level)) return null
  return level === 'exakt' ? 'exact' : level === 'stark' ? 'strong' : 'likely'
}

/**
 * Where a read document goes, in order:
 *   1. a person's own upload stays in Inkommande; only their own type in
 *      Dokument moves it, as Arkiv's routing does;
 *   2. unread, or the company's own sale: Inkommande;
 *   3. a reminder or a copy is linked to its supplier invoice only when it is
 *      exactly that invoice (exactInvoice), else Inkommande; a reminder only
 *      when its total is exactly what is left on the invoice and no line
 *      names a reminder, a fee or interest (reminderStays);
 *   4. a credit note is linked to the invoice its billing reference names
 *      (creditLink), else Inkommande;
 *   5. an order or booking confirmation is the underlag of the bank row that
 *      paid it, else Inkommande;
 *   6. a record Arkiv typed goes to Dokument by the rule Arkiv's routing
 *      moves it by (leavesForDokument: the section open, no bill seen, no
 *      invoice or receipt declared);
 *   7. a task only on positive evidence that the document is a letter to
 *      handle and carries nothing to book (nothingToBook: no amount, due
 *      date, OCR or giro anywhere on it): a government letter read as a
 *      letter or a notice, or typed by Arkiv as a decision from Skatteverket
 *      (AUTHORITY_LETTER_TYPES), and another document read as a notice.
 *      Never a skattekonto statement, never what Arkiv reads as underlag, and
 *      never by the door alone: a Kivra or Billo delivery is sorted as any
 *      other document, its mailbox's word that it is a letter counting as a
 *      role the reading did not name (DoorContext);
 *   8. everything else: Inkommande, a purchase addressed to another company
 *      (isAddressedToAnotherCompany) as only likely. When in doubt, Inkommande.
 */
export function sortReading(input: SortReadingInput): SortDecision {
  const { reading } = input
  const facts = input.facts ?? {}
  const arkiv = facts.arkiv ?? null
  const extracted = reading as Record<string, unknown> | null
  const dokument =
    arkiv && !arkiv.underlag
      ? leavesForDokument({
          reading: extracted,
          docType: arkiv.docType,
          decidedBy: arkiv.decidedBy,
          declaredKind: facts.declaredKind,
          personUpload: facts.personUpload === true,
          dokumentSectionOpen: facts.dokumentSectionOpen === true,
        })
      : null

  if (facts.personUpload) {
    if (dokument === 'person_arkiv_type') return decide('dokument', 'person_arkiv_type', 'exact')
    return decide('inkommande', 'person_upload', 'exact')
  }
  if (!reading) return decide('inkommande', 'unread', 'likely')
  if (isOwnIssuedInvoice(reading)) return decide('inkommande', 'own_sale', 'strong')

  const kind = sortableKind(reading, input.kindHint)
  const role = documentRoleOf(reading, kind, input.doorContext?.role)

  if (role === 'reminder' || role === 'copy') {
    const exact = exactInvoice(reading, facts.registeredInvoice)
    if (!exact) return decide('inkommande', LINK_REASONS[role].unmatched, 'likely')
    const stays = role === 'reminder' ? reminderStays(reading, exact.invoice) : null
    if (stays) return decide('inkommande', stays, 'strong')
    return decide('link_invoice', LINK_REASONS[role][exact.on], 'exact', { supplierInvoiceId: exact.invoice.id })
  }

  if (kind === 'credit_note') return creditLink(reading, facts) ?? decide('inkommande', 'credit_unmatched', 'likely')

  if (role === 'order_confirmation' || role === 'booking_confirmation') {
    const confidence = facts.bankMatch ? pairingConfidence(facts.bankMatch.level) : null
    if (!facts.bankMatch || !confidence) return decide('inkommande', 'confirmation_unpaired', 'likely')
    return decide('bank_pair', role, confidence, { transactionId: facts.bankMatch.transactionId })
  }

  if (dokument === 'person_arkiv_type') return decide('dokument', 'person_arkiv_type', 'exact')
  if (dokument === 'arkiv_type') return decide('dokument', 'arkiv_type', 'likely')

  const sawABill = inboxSawABill(extracted, 'other')
  const arkivAllowsATask = !arkiv || (!arkiv.underlag && arkiv.docType !== 'tax_account_statement')
  if (!sawABill && arkivAllowsATask && nothingToBook(reading)) {
    const readAsLetter = role === 'letter' || role === 'notice'
    const arkivReadsALetter = !!arkiv && AUTHORITY_LETTER_TYPES.has(arkiv.docType)
    if (kind === 'government_letter' && (readAsLetter || arkivReadsALetter)) return decide('task', 'authority_letter', 'likely')
    if (kind === 'other' && role === 'notice') return decide('task', 'bank_notice', 'likely')
  }

  if (kind === 'receipt' || kind === 'supplier_invoice') {
    if (isAddressedToAnotherCompany(extracted)) return decide('inkommande', 'addressed_elsewhere', 'likely')
    return decide('inkommande', 'purchase', 'strong')
  }
  if (sawABill) return decide('inkommande', 'bill_seen', 'strong')
  return decide('inkommande', 'unknown', 'likely')
}
