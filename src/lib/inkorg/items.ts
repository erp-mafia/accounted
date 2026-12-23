/**
 * The new Inkorg page's view of the inbox items GET
 * /api/extensions/ext/invoice-inbox/items answers: where each item stands,
 * which views it belongs to, the doors in use and the order a queue runs in.
 *
 * Pure: no client, no I/O, no React. The page reads the extension only over
 * HTTP, so these types describe the wire rows, not the table.
 */
import type { InboxChannelContext, InvoiceExtractionResult } from '@/types'
import { INTAKE_SOURCE_IDS, intakeSourceForInboxItem, type IntakeSourceId } from '@/lib/intake/sources'
import { MAIL_SOURCES, parseMailbox } from '@/lib/intake/arrival-display'
import { isInboxItemUnbooked, itemStage } from '@/lib/documents/inbox-item-state'
import { resolveInboxKind, type InboxDocumentKind } from '@/lib/documents/inbox-kind'
import { linkedBySorter, sortedOutOfInbox, type SortedItemFields } from '@/lib/intake/sorted-place'
import type { BankMatch } from '@/lib/documents/inbox-bank-match'
import { readableName, subjectName } from './names'
import type { InboxPairing } from './pairs'
import type { SameInvoice } from './same-invoice'
import type { SamePurchase } from './same-purchase'
import type { BookedPayment } from './booked-payment'
import type { CardPayment } from './card-payment'

/**
 * Whether the item's own underlag reached the verifikat that books its
 * matched transaction (#1548). The list route derives it; null when there is
 * nothing to derive.
 */
export type UnderlagStatus = 'anchored' | 'unlinked' | 'unlinked_locked' | 'anchored_elsewhere' | 'unknown'

/**
 * Where an empty reading stands when the AI provider could not take the
 * call (its document is stamped failed:provider_unavailable): the inbox sweep
 * reads it again within a quarter of an hour (scheduled) or within two hours
 * (scheduled_later, after one retry), or no automatic reading is coming
 * (exhausted: the attempts are used up, or the item is older than the retry
 * window). The list route derives it; null for any other reading.
 */
export type ReadingRetry = 'scheduled' | 'scheduled_later' | 'exhausted'

/**
 * One row of GET /items, as far as the page reads it. The inflow sorter's
 * decision (SortedItemFields) is on the row only for a company the switch is
 * on for (lib/env/inflow-sorter-switch.ts); without it every reading here
 * answers as before.
 */
export interface InkorgItem extends SortedItemFields {
  id: string
  status: 'received' | 'processing' | 'error'
  source: string
  created_at: string
  channel_context?: InboxChannelContext | null
  document_id: string | null
  extracted_data: InvoiceExtractionResult | null
  kind_hint?: string | null
  routed_to_arkiv_at?: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  matched_transaction_journal_entry_id?: string | null
  underlag_status?: UnderlagStatus | null
  /** The verifikat that holds its document and still books it (withDocumentHold). */
  document_journal_entry_id?: string | null
  email_from: string | null
  email_subject: string | null
  /** When the mail it came in was received: for a mailbox read late, long before the item was filed (created_at). */
  email_received_at?: string | null
  /** The mail it came in, by the door's key: the files of one mail share it. Null for an upload. */
  resend_email_id?: string | null
  /** The text of the mail it came in, when it came by mail: what the mail itself says beside its files. */
  email_body_text?: string | null
  error_message: string | null
  /** The vendor's own icon from our logos bucket (lib/vendor-logos), when one is stored. */
  logo_url?: string | null
  /** The bank row it looks already paid by (match on arrival), checked when the list was read; null for none. */
  bank_match?: BankMatch | null
  /**
   * The invoice or receipt it arrived with as one purchase (./pairs.ts),
   * computed when the list was read; null for none.
   */
  pairing?: InboxPairing | null
  /**
   * The other items read as this same supplier invoice (./same-invoice.ts):
   * its other pages or a copy. Computed when the list was read; null for none.
   */
  same_invoice?: SameInvoice | null
  /**
   * The purchase it is a copy of (./same-purchase.ts): one booked or
   * registered already, or an older one still open. Computed when the list
   * was read; null for none.
   */
  same_purchase?: SamePurchase | null
  /**
   * The booked bank row it looks like the missing underlag of (./booked-payment.ts):
   * paid and booked already, without a document. Computed when the list was read; null for none.
   */
  booked_payment?: BookedPayment | null
  /**
   * Paid with one of the company's own cards (./card-payment.ts): the bank row
   * it proposes, the rows to pick from, or none yet. Computed when the list
   * was read; null for a purchase with no company card, or one something else
   * answers (a bank-match proposal, a booked payment, a copy).
   */
  card_payment?: CardPayment | null
  /** The provider retry of an empty reading, derived when the list was read; null for none. */
  reading_retry?: ReadingRetry | null
  /**
   * Whether the card number read off it (extracted_data.payment.cardLast4) is
   * one of the company's own cards (lib/documents/bank-match/known-cards.ts),
   * derived when the list was read; null when none was read. A reading can
   * misread a digit (crm#1534): only true shows it as the card that paid.
   */
  payment_card_known?: boolean | null
}

/** Arkiv took it: classified as something not booked from the inbox. It left the queue for its own page. */
function routedAway(item: InkorgItem): boolean {
  return !!item.routed_to_arkiv_at
}

/**
 * The receipt that came with an invoice as one purchase: it rides on the
 * invoice's row as its second document and has no row of its own.
 */
export function isCompanionReceipt(item: Pick<InkorgItem, 'pairing'>): boolean {
  return item.pairing?.role === 'receipt'
}

/**
 * An open half whose other half is booked already (./pairs.ts
 * pairWithBookedHalves): the same purchase, so no decision about paying or
 * booking waits; it only asks to be added to that booking as one more
 * underlag.
 */
export function isBookedCompanion(item: Pick<InkorgItem, 'pairing'>): boolean {
  return item.pairing?.role === 'booked_companion'
}

/** The receipt an invoice's row carries, when the list has it. */
export function companionOf(item: InkorgItem, items: readonly InkorgItem[]): InkorgItem | null {
  if (item.pairing?.role !== 'invoice') return null
  const receiptId = item.pairing.receipt_item_id
  return items.find((other) => other.id === receiptId) ?? null
}

/**
 * Waiting for a person's decision: the Behöver dig view. A reading in flight
 * waits for nobody, and neither does a half of a purchase already booked
 * (it is listed in its door, with the booking it belongs on).
 */
export function needsYou(item: InkorgItem): boolean {
  if (routedAway(item) || isCompanionReceipt(item) || isBookedCompanion(item)) return false
  // A reminder or a copy the sorter linked waits for nobody; a task waits in Att göra's Hantera.
  if (sortedOutOfInbox(item)) return false
  const stage = itemStage(item)
  return stage === 'needs_action' || stage === 'linked' || stage === 'error'
}

/**
 * Still in the inbox: came in and is not handled yet. Booked items live in
 * Dokument and on their verifikat; a companion receipt is in the inbox on
 * its invoice's row. What the inflow sorter took out (a reminder or a copy
 * it linked, a task) is not either.
 */
export function stillInInbox(item: InkorgItem): boolean {
  return isInboxItemUnbooked(item) && !isCompanionReceipt(item) && !sortedOutOfInbox(item)
}

/**
 * A reminder or a copy the sorter linked within the notice window: its door
 * names it, with the link, for as long as Arkiv's moves are named
 * (ROUTED_AWAY_NOTICE_MS), so what came in is seen to have gone somewhere.
 */
export function linkedRecently(item: InkorgItem, now: number = Date.now()): boolean {
  if (!linkedBySorter(item) || !isInboxItemUnbooked(item) || !item.sorted_at) return false
  const at = Date.parse(item.sorted_at)
  return Number.isFinite(at) && now - at <= ROUTED_AWAY_NOTICE_MS
}

/** The door the item came through, by the one vocabulary (lib/intake/sources.ts). */
export function doorOf(item: Pick<InkorgItem, 'source' | 'channel_context'>): IntakeSourceId {
  return (
    intakeSourceForInboxItem({
      source: item.source,
      channel_context: (item.channel_context ?? null) as { intake_source?: unknown; channel?: unknown } | null,
    }) ?? 'upload'
  )
}

/**
 * The sender of the mail the item came in, for the opened item's facts line:
 * the address, the sender's name only when the header carried no address.
 * A mail forwarded as an attachment reads as the inbound route files it: by
 * the forwarded mail's own sender, not by who forwarded it (the arrival keeps
 * that). Null for every other door: there email_from holds a supplier's or a
 * partner's name (Peppol, a partner delivery), never a mail sender.
 */
export function mailSenderOf(item: InkorgItem): string | null {
  if (!MAIL_SOURCES.has(doorOf(item))) return null
  const { name, address } = parseMailbox(item.channel_context?.mail_from?.trim() || item.email_from)
  return address ?? name
}

/**
 * The connected mailbox the item came out of, by its address
 * (channel_context.mail_mailbox), for the opened item's facts line; null for
 * every other door and for an item filed before the mailbox was kept.
 */
export function mailboxOf(item: Pick<InkorgItem, 'channel_context'>): string | null {
  const mailbox = (item.channel_context as { mail_mailbox?: unknown } | null | undefined)?.mail_mailbox
  return typeof mailbox === 'string' && mailbox.trim() !== '' ? mailbox.trim() : null
}

/**
 * The way in the source picker lists the item under: its door, or for an
 * item out of a connected mailbox that kept its address, that mailbox
 * ("mailbox:<address>"), so a company with several sees each one.
 */
export function sourceKeyOf(item: InkorgItem): IntakeSourceId | `mailbox:${string}` {
  const door = doorOf(item)
  const mailbox = door === 'mailbox' ? mailboxOf(item) : null
  return mailbox ? `mailbox:${mailbox.toLowerCase()}` : door
}

/**
 * When the document came: the mail's own time for a mail (a connected
 * mailbox read months of mail at once), else when it was filed.
 */
export function arrivedAt(item: Pick<InkorgItem, 'created_at' | 'email_received_at'>): string {
  return item.email_received_at || item.created_at
}

/**
 * A sender's address as the opened item's facts line shows it: without the
 * plus tag a mail system adds per message or per account
 * ("invoice+statements+acct_1Ab…@stripe.com" -> "invoice@stripe.com"), which
 * names the same mailbox and ran over two lines. A name is left as it is.
 */
export function shownMailbox(sender: string): string {
  return sender.replace(/^([^@\s+]+)\+[^@\s]*@/, '$1@')
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/**
 * What the content area shows: Behöver dig (the decisions waiting), Saknar
 * underlag (purchases with no document, from its own endpoint), Saknar
 * underlag for one supplier's portal (a row under Portaler: `portal` is the
 * supplier as the portal directory names it) or one door.
 */
export type InkorgView =
  | { kind: 'need' }
  | { kind: 'missing'; portal?: string }
  | { kind: 'door'; door: IntakeSourceId }

export const DEFAULT_VIEW: InkorgView = { kind: 'need' }

/** The longest supplier name a `?view=portal:` value may carry; the directory's are far shorter. */
const MAX_PORTAL_NAME = 80

/** A stable string for a view: the `?view=` value and a React key. */
export function viewKey(view: InkorgView): string {
  if (view.kind === 'door') return `door:${view.door}`
  if (view.kind === 'missing' && view.portal) return `portal:${view.portal}`
  return view.kind
}

/** The view a `?view=` value names; anything unknown is Behöver dig. */
export function parseViewKey(value: string | null | undefined): InkorgView {
  if (value === 'missing') return { kind: 'missing' }
  if (value?.startsWith('portal:')) {
    const portal = value.slice('portal:'.length).trim()
    if (portal && portal.length <= MAX_PORTAL_NAME) return { kind: 'missing', portal }
  }
  if (value?.startsWith('door:')) {
    const door = value.slice('door:'.length)
    if ((INTAKE_SOURCE_IDS as readonly string[]).includes(door)) return { kind: 'door', door: door as IntakeSourceId }
  }
  return DEFAULT_VIEW
}

/** Newest first, then by id: the order the list route answers in, so a refetch never reshuffles a queue. */
export function orderByArrival<T extends Pick<InkorgItem, 'id' | 'created_at'>>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

/**
 * The items a view lists, in queue order. Saknar underlag lists purchases,
 * not items, so its queue is empty here.
 */
export function queueFor(items: readonly InkorgItem[], view: InkorgView): InkorgItem[] {
  if (view.kind === 'missing') return []
  const inView =
    view.kind === 'need'
      ? items.filter(needsYou)
      : items.filter((item) => (stillInInbox(item) || linkedRecently(item)) && doorOf(item) === view.door)
  return orderByArrival(inView)
}

/** How long an item Arkiv took out of the inbox is still named in the view it left: long enough to notice. */
export const ROUTED_AWAY_NOTICE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Items that came in and then left the inbox for Dokument within the notice
 * window: Arkiv read them as no underlag to book (a bank statement, an
 * agreement). Behöver dig names all of them, a door the ones it received.
 * Without this a mailed batch of statements showed for a minute and was gone
 * with no word on where (PH 225).
 */
export function recentlyRoutedAway(items: readonly InkorgItem[], view: InkorgView, now: number = Date.now()): InkorgItem[] {
  if (view.kind === 'missing') return []
  return items.filter((item) => {
    if (!item.routed_to_arkiv_at) return false
    const left = Date.parse(item.routed_to_arkiv_at)
    if (!Number.isFinite(left) || now - left > ROUTED_AWAY_NOTICE_MS) return false
    return view.kind === 'need' || doorOf(item) === view.door
  })
}

/** One row of the rail's Brevlådor: a door in use, and how many of its items are still in the inbox. */
export interface DoorRow {
  door: IntakeSourceId
  waiting: number
}

/**
 * The doors this company uses: every door any item came through, booked
 * ones included (a door in use stays listed when everything from it is
 * handled), in the vocabulary's order. Items Arkiv took are not the inbox's.
 */
export function doorsInUse(items: readonly InkorgItem[], alsoUsed: readonly IntakeSourceId[] = []): DoorRow[] {
  const waiting = new Map<IntakeSourceId, number>()
  // Doors whose items are all handled, named by the server when the list
  // only carries what is still in the inbox (inboxScope).
  for (const door of alsoUsed) waiting.set(door, 0)
  for (const item of items) {
    if (routedAway(item)) continue
    const door = doorOf(item)
    waiting.set(door, (waiting.get(door) ?? 0) + (stillInInbox(item) ? 1 : 0))
  }
  return INTAKE_SOURCE_IDS.filter((door) => waiting.has(door)).map((door) => ({ door, waiting: waiting.get(door) ?? 0 }))
}

/** A mailbox provider as an item's channel context names it. */
export type InboxMailProvider = NonNullable<InboxChannelContext['mail_provider']>

/** The connected mailbox's provider, read off its newest item that says (Gmail unless one says Microsoft). */
export function mailProviderOf(items: readonly InkorgItem[]): InboxMailProvider | null {
  return items.find((item) => doorOf(item) === 'mailbox' && item.channel_context?.mail_provider)?.channel_context?.mail_provider ?? null
}

/**
 * The part of a company's whole inbox list the Inkorg shows
 * (GET /items?scope=inbox). A company with years of underlag has thousands
 * of booked items, each with its reading, and the page used to receive all
 * of them on every load and every change. What it reads off them:
 *   - the items still in the inbox (the queues and counts), companion
 *     receipts included (they ride on their invoice's row);
 *   - the items Arkiv took within the notice window (recentlyRoutedAway);
 *   - the other half of every pair among those, booked or not (companionOf);
 *   - which doors were ever used (doorsInUse lists a door whose items are all
 *     handled) and the mailbox provider, which the answer carries apart.
 * The pairing and the other readings are worked out on the whole list before
 * this cut, so every kept row reads as it did.
 */
export function inboxScope<T extends InkorgItem>(
  items: readonly T[],
  now: number = Date.now(),
): { items: T[]; doors: IntakeSourceId[]; mailProvider: InboxMailProvider | null } {
  const keep = new Set<string>()
  for (const item of items) {
    const left = item.routed_to_arkiv_at ? Date.parse(item.routed_to_arkiv_at) : NaN
    const routedRecently = Number.isFinite(left) && now - left <= ROUTED_AWAY_NOTICE_MS
    if (isInboxItemUnbooked(item) || routedRecently) keep.add(item.id)
  }
  for (const item of items) {
    if (!keep.has(item.id) || !item.pairing) continue
    const pairing = item.pairing
    const partner =
      pairing.role === 'invoice' ? pairing.receipt_item_id : pairing.role === 'receipt' ? pairing.invoice_item_id : pairing.booked_item_id
    if (partner) keep.add(partner)
  }
  const used = new Set<IntakeSourceId>()
  for (const item of items) if (!routedAway(item)) used.add(doorOf(item))
  return {
    items: items.filter((item) => keep.has(item.id)),
    doors: INTAKE_SOURCE_IDS.filter((door) => used.has(door)),
    mailProvider: mailProviderOf(items),
  }
}

/**
 * The view an item opens in when a link asks for it (`?fokus=`): Behöver dig
 * while it waits for a decision, else the door it came through while it is
 * still in the inbox (a reading in flight, as a fresh upload is); null once it
 * has left the inbox, or for an item the list does not hold.
 */
export function focusViewFor(item: InkorgItem | undefined): InkorgView | null {
  if (!item) return null
  if (needsYou(item)) return DEFAULT_VIEW
  if (stillInInbox(item)) return { kind: 'door', door: doorOf(item) }
  return null
}

/** How many decisions wait: the count beside Behöver dig. */
export function needCount(items: readonly InkorgItem[]): number {
  return items.filter(needsYou).length
}

// ---------------------------------------------------------------------------
// What a row says
// ---------------------------------------------------------------------------

export interface ItemHeadline {
  /** The supplier as read, else the mail subject, else null (the row says "Okänt dokument"). */
  name: string | null
  kind: InboxDocumentKind | null
  amount: number | null
  currency: string
  /** The document's own date (invoice or receipt date), when read. */
  documentDate: string | null
}

/**
 * The amount to show: the read total; for a document without one (a
 * bankintyg, a letter), the one distinct amount read off it, when there is
 * exactly one. Two or more stay ambiguous and show no amount.
 */
function headlineAmount(data: InvoiceExtractionResult | null): number | null {
  const total = data?.totals?.total
  if (total != null && Number.isFinite(total)) return total
  const distinct = [
    ...new Set((data?.prominentAmounts ?? []).map((a) => a.amount).filter((a) => Number.isFinite(a) && a !== 0)),
  ]
  return distinct.length === 1 ? distinct[0] : null
}

export function itemHeadline(item: InkorgItem): ItemHeadline {
  const data = item.extracted_data
  const supplier = data?.supplier?.name?.trim() || null
  const subject = item.email_subject?.trim() || null
  return {
    // A supplier that prints its name in capitals is set as a person reads it (lib/inkorg/names).
    // A subject names the row without the mail's reply and forward markers (Fwd:, VB:).
    name: readableName(supplier ?? subjectName(subject)),
    kind: resolveInboxKind({ kind_hint: item.kind_hint ?? null, extracted_data: data }),
    amount: headlineAmount(data),
    currency: data?.invoice?.currency || 'SEK',
    documentDate: data?.invoice?.invoiceDate ?? null,
  }
}
