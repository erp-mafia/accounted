import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { duplicateItemState, SPENT_ENTRY_STATUSES, type DuplicateItemState } from '@/lib/documents/inbox-item-state'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { MAILBOX_READER_ACTOR, receivedMailHistoryId, receivedMailKeyParts } from '@/lib/intake/received-mail'
import { INBOUND_MAIL_HISTORY_DEFAULT_DAYS, readInboundMailHistory, type InboundMailHistoryRow } from './inbound-mail-history'

/**
 * What the company's inbox address received and did not keep, for the line
 * at the top of Inkommande: a file the company already had (it joined the
 * earlier copy and nothing new was filed, or a verifikat held it outside the
 * inbox and the item filed for it was booked at birth), the files past a
 * mail's attachment cap, and the mails refused whole (the inbox's upload
 * limit, or a mail sent to too many inboxes at once). Every other outcome
 * leaves a row a person sees: a filed item, or an error row for a rejected or
 * failed attachment and for an empty mail. Beside them, the mails of a
 * connected mailbox the scheduled reader gave up on (it could not fetch them
 * after its tries, or they can never be filed): it records each once as an
 * arrival with source_meta.not_filed and the attachments' names
 * (extensions/general/mail/lib/mail-reader.ts), and the mail itself stays in
 * the mailbox.
 *
 * Read from the received-mail history (./inbound-mail-history.ts) and the
 * AttachmentsTruncated events the inbound webhook appends. Both carry ids and
 * codes only (processing_history is append-only and outside the erasure
 * path), so a file is named from the mail's arrival record (the arrivals
 * table keeps the mail itself and is erased with it), else from the earlier
 * copy's document. Where the earlier copy stands is the upload door's reading
 * (lib/documents/inbox-item-state.ts duplicateItemState).
 *
 * A redelivery is no news: only the first history event of a mail counts, and
 * a copy that joined an item of the same mail (a resend, or one file attached
 * twice) is left out. The mail text filed as underlag is rendered with the
 * mail's own sender, time and message id, so its copy can only be the same
 * mail again: a duplicate body is left out too.
 *
 * Read only. Every query filters by company_id beside RLS. Throws on a failed
 * read.
 */

/** How far back the line looks: the received-mail panel's window. */
export const UNSAVED_ARRIVALS_DAYS = INBOUND_MAIL_HISTORY_DEFAULT_DAYS

export type UnsavedArrivalReason =
  /** The company already had the file: it joined the earlier copy. */
  | 'already_had'
  /** More attachments than one mail may carry: the rest were not read. */
  | 'over_cap'
  /** The inbox's upload limit refused the whole mail. */
  | 'rate_limited'
  /** The mail went to more inboxes at once than are read: this one was not. */
  | 'fan_out_capped'
  /** A connected mailbox's mail the scheduled reader could not fetch or file. */
  | 'not_filed'

/** Where the earlier copy of a file is. */
export interface EarlierCopy {
  inbox_item_id: string
  state: DuplicateItemState
  document_id: string | null
  /** The posted verifikat that holds it, when one does. */
  journal_entry_id: string | null
  /** As the verifikat list shows it ("A158"). */
  voucher: string | null
  /** The supplier invoice it became. */
  supplier_invoice_id: string | null
}

export interface UnsavedArrival {
  /** Unique in the list: the mail's history event and the line's place in it. */
  key: string
  email_id: string
  /** When the mail arrived. */
  occurred_at: string
  reason: UnsavedArrivalReason
  /** How many files the line stands for: 1 for a file the company had. */
  count: number
  /** The files' names as the mail carried them; empty when nothing names them. */
  file_names: string[]
  /** Only for already_had; null when the earlier item is gone. */
  earlier: EarlierCopy | null
}

export interface UnsavedArrivals {
  days: number
  /** Newest first. */
  arrivals: UnsavedArrival[]
  /** How many files the lines stand for together. */
  count: number
  /** The newest line's arrival: what a person who has seen the list stores. */
  newest_at: string | null
}

/** What GET /api/inkorg/unsaved-arrivals answers: the lines, and the company the person's seen mark is kept under. */
export type UnsavedArrivalsResponse = UnsavedArrivals & { company_id: string }

interface AttachmentOutcome {
  id: string
  outcome: string
  inbox_item_id?: string
  reason?: string
}

/** An earlier item as its place is read (readEarlierItems, readPlaces). */
export interface ItemRow {
  id: string
  document_id: string | null
  resend_email_id: string | null
  status: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  routed_to_arkiv_at: string | null
}

interface DocumentRow {
  id: string
  file_name: string | null
  journal_entry_id: string | null
}

function fail(what: string, error: { message: string }): never {
  throw new Error(`unsaved arrivals read: ${what} failed: ${error.message}`)
}

const attachmentsOf = (mail: InboundMailHistoryRow): AttachmentOutcome[] =>
  Array.isArray(mail.attachments) ? (mail.attachments as AttachmentOutcome[]) : []

/**
 * How a mailed file turns out to be one the company already had, or null: it
 * joined the earlier copy's item ('joined'), or a verifikat held the document
 * outside the inbox and the item filed for it was booked at birth
 * ('on_verifikat'). Either way the outcome names the item to read.
 */
const alreadyHad = (a: AttachmentOutcome): 'joined' | 'on_verifikat' | null => {
  if (!a.inbox_item_id) return null
  if (a.outcome === 'duplicate' && a.reason === 'duplicate_content') return 'joined'
  if (a.outcome === 'filed' && a.reason === 'already_on_verifikat') return 'on_verifikat'
  return null
}

/** A part read out of a forwarded .eml is `<attachment id>#<n>`: the attachment the mail carried. */
const topLevelId = (id: string): string => id.split('#')[0]

const isLater = (occurredAt: string, seenUntil: string | null): boolean => {
  if (!seenUntil) return true
  const seen = Date.parse(seenUntil)
  // An unreadable mark hides nothing: over-showing beats a silent drop.
  return Number.isNaN(seen) || Date.parse(occurredAt) > seen
}

/**
 * The company's mailed files that were not kept, newest first, from the last
 * `days` days and after `seenUntil` (the time of the newest line a person has
 * already seen, null for none).
 */
export async function readUnsavedArrivals(
  supabase: SupabaseClient,
  companyId: string,
  { seenUntil = null, days = UNSAVED_ARRIVALS_DAYS }: { seenUntil?: string | null; days?: number } = {},
): Promise<UnsavedArrivals> {
  const [mailed, givenUp] = await Promise.all([
    readMailedLines(supabase, companyId, days, seenUntil),
    readGivenUpMail(supabase, companyId, days, seenUntil),
  ])
  const arrivals = [...mailed, ...givenUp].sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at))
  return {
    days,
    arrivals,
    count: arrivals.reduce((sum, line) => sum + line.count, 0),
    newest_at: arrivals[0]?.occurred_at ?? null,
  }
}

/**
 * The mails of a connected mailbox the scheduled reader gave up on, from the
 * last `days` days and after `seenUntil`: one line each, counting and naming
 * its attachments (one when it names none). Only the reader's own records:
 * the receipt hunt's arrivals in the same mailbox say nothing of the kind.
 */
async function readGivenUpMail(
  supabase: SupabaseClient,
  companyId: string,
  days: number,
  seenUntil: string | null,
): Promise<UnsavedArrival[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const { data, error } = await supabase
    .from('arrivals')
    .select('id, source_ref, created_at, fetched_by, source_meta')
    .eq('company_id', companyId)
    .eq('source', 'mailbox')
    .eq('fetched_by->>label', MAILBOX_READER_ACTOR.label)
    .not('source_meta->>not_filed', 'is', null)
    .gte('created_at', since)
  if (error) fail('given-up mail read', error)
  const lines: UnsavedArrival[] = []
  for (const row of (data ?? []) as Array<{
    id: string
    source_ref: string
    created_at: string
    fetched_by: { label?: unknown } | null
    source_meta: { not_filed?: unknown; attachment_names?: unknown } | null
  }>) {
    if (row.fetched_by?.label !== MAILBOX_READER_ACTOR.label || typeof row.source_meta?.not_filed !== 'string') continue
    if (!isLater(row.created_at, seenUntil)) continue
    const listed = row.source_meta.attachment_names
    const names = Array.isArray(listed) ? listed.filter((n): n is string => typeof n === 'string' && n.trim() !== '') : []
    lines.push({
      key: `arrival:${row.id}`,
      email_id: row.source_ref,
      occurred_at: row.created_at,
      reason: 'not_filed',
      count: Math.max(1, names.length),
      file_names: names,
      earlier: null,
    })
  }
  return lines
}

/** The lines the intake address's history gives: newest first. */
async function readMailedLines(
  supabase: SupabaseClient,
  companyId: string,
  days: number,
  seenUntil: string | null,
): Promise<UnsavedArrival[]> {
  const history = await readInboundMailHistory(supabase, companyId, days)

  // A mail's first history event is its delivery; a later one with the same
  // id is Resend delivering it again, whose copies are its own first filing.
  const firstOf = new Map<string, InboundMailHistoryRow>()
  for (const mail of [...history.mails].reverse()) {
    if (!firstOf.has(mail.email_id)) firstOf.set(mail.email_id, mail)
  }
  const mails = [...firstOf.values()]
    .filter((mail) => isLater(mail.occurred_at, seenUntil))
    .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at))
  if (mails.length === 0) return []

  const emailIds = mails.map((mail) => mail.email_id)

  // Two independent reads: the cap's drops per mail, and the earlier items.
  const duplicateItemIds = [
    ...new Set(
      mails.flatMap((mail) =>
        attachmentsOf(mail)
          .filter((a) => alreadyHad(a) !== null)
          .map((a) => a.inbox_item_id as string),
      ),
    ),
  ]
  const [truncated, items] = await Promise.all([
    readDroppedPerMail(supabase, companyId, days, emailIds),
    readEarlierItems(supabase, companyId, duplicateItemIds),
  ])

  type Pending = Omit<UnsavedArrival, 'file_names' | 'earlier'> & {
    attachmentId: string | null
    earlierItem: ItemRow | null
    /** The attachments the mail's outcomes name, for an over_cap line: the others were never read. */
    readIds?: Set<string>
  }
  const pending: Pending[] = []
  for (const mail of mails) {
    const base = { email_id: mail.email_id, occurred_at: mail.occurred_at }
    const attachmentCount = typeof mail.attachment_count === 'number' ? mail.attachment_count : 0
    if (mail.outcome === 'rate_limited' || mail.outcome === 'fan_out_capped') {
      pending.push({
        ...base,
        key: `${mail.event_id}:mail`,
        reason: mail.outcome as 'rate_limited' | 'fan_out_capped',
        // A mail with no attachment was refused all the same: its text is the one underlag.
        count: Math.max(1, attachmentCount),
        attachmentId: null,
        earlierItem: null,
      })
      continue
    }
    attachmentsOf(mail).forEach((attachment, index) => {
      const had = alreadyHad(attachment)
      if (had === null) return
      const earlierItem = items.get(attachment.inbox_item_id as string) ?? null
      // Joined an item of this very mail: sent twice in one mail, or delivered
      // again. An item filed onto a verifikat's document is this mail's own.
      if (had === 'joined' && earlierItem?.resend_email_id === mail.email_id) return
      pending.push({
        ...base,
        key: `${mail.event_id}:${index}`,
        reason: 'already_had',
        count: 1,
        attachmentId: attachment.id,
        earlierItem,
      })
    })
    const dropped = truncated.get(mail.email_id) ?? 0
    if (dropped > 0) {
      pending.push({
        ...base,
        key: `${mail.event_id}:over_cap`,
        reason: 'over_cap',
        count: dropped,
        attachmentId: null,
        earlierItem: null,
        readIds: new Set(attachmentsOf(mail).map((a) => topLevelId(a.id))),
      })
    }
  }
  if (pending.length === 0) return []

  // Names and places, read only for the lines that need them.
  const namedMails = [...new Set(pending.filter((p) => p.reason === 'already_had' || p.reason === 'over_cap').map((p) => p.email_id))]
  const earlierItems = pending.map((p) => p.earlierItem).filter((item): item is ItemRow => item !== null)
  const [attachmentNames, places] = await Promise.all([
    readAttachmentNames(supabase, companyId, namedMails),
    readPlaces(supabase, companyId, earlierItems),
  ])

  return pending.map(({ attachmentId, earlierItem, readIds, ...line }): UnsavedArrival => {
    const mailNames = attachmentNames.get(line.email_id) ?? []
    if (line.reason === 'over_cap') {
      // The arrival lists every attachment the mail carried; the ones no outcome names were never read.
      const names = readIds ? mailNames.filter((a) => !readIds.has(a.id)).map((a) => a.name) : []
      return { ...line, file_names: names.slice(0, line.count), earlier: null }
    }
    if (line.reason !== 'already_had') return { ...line, file_names: [], earlier: null }
    const place = earlierItem ? (places.get(earlierItem.id) ?? null) : null
    const asMailed = attachmentId ? mailNames.find((a) => a.id === attachmentId)?.name : undefined
    const name = asMailed ?? place?.file_name ?? null
    return { ...line, file_names: name ? [name] : [], earlier: place?.earlier ?? null }
  })
}

/**
 * Files past the attachment cap per mail (AttachmentsTruncated), for the mails
 * in `emailIds`, by the mails' history ids in slices: a window read would stop
 * at PostgREST's 1000 rows. The window still bounds it, and starts with the history's own: the
 * webhook appends the event while it files the mail, before the mail's own
 * history event.
 */
async function readDroppedPerMail(
  supabase: SupabaseClient,
  companyId: string,
  days: number,
  emailIds: string[],
): Promise<Map<string, number>> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const mailOf = new Map(emailIds.map((key) => [receivedMailHistoryId(key), key]))
  const { data, error } = await readInSlices<{ correlation_id: string; payload: unknown }>([...mailOf.keys()], (slice) =>
    supabase
      .from('processing_history')
      .select('correlation_id, payload')
      .eq('company_id', companyId)
      .eq('event_type', 'AttachmentsTruncated')
      .gte('occurred_at', since)
      .in('correlation_id', slice),
  )
  if (error) fail('truncation read', error)
  // A mail can drop its own parts and a forwarded mail's parts: two records,
  // each counted once (a redelivery records the same drop again).
  const perKind = new Map<string, { mailId: string; count: number }>()
  for (const row of data) {
    const mailId = mailOf.get(row.correlation_id)
    if (mailId === undefined) continue
    const payload = row.payload as { dropped?: unknown; forwarded?: unknown } | null
    const count = payload?.dropped
    const key = `${payload?.forwarded === true ? 'forwarded' : 'own'}:${mailId}`
    if (typeof count === 'number' && count > 0 && !perKind.has(key)) perKind.set(key, { mailId, count })
  }
  const dropped = new Map<string, number>()
  for (const { mailId, count } of perKind.values()) dropped.set(mailId, (dropped.get(mailId) ?? 0) + count)
  return dropped
}

/** The items the copies joined, by id. */
export async function readEarlierItems(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<Map<string, ItemRow>> {
  if (ids.length === 0) return new Map()
  const { data, error } = await readInSlices<ItemRow>(ids, (slice) =>
    supabase
      .from('invoice_inbox_items')
      .select('id, document_id, resend_email_id, status, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, routed_to_arkiv_at')
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) fail('item read', error)
  return new Map(data.map((row) => [row.id, row]))
}

/**
 * Each mail's attachments as it carried them, from its arrival record: id and
 * file name. A mail's key names its door (receivedMailKey): the intake
 * address, a connected mailbox, a saved mail uploaded. Each door's arrivals
 * are read under their own source, so every mail door's files are named.
 */
async function readAttachmentNames(
  supabase: SupabaseClient,
  companyId: string,
  emailIds: string[],
): Promise<Map<string, Array<{ id: string; name: string }>>> {
  if (emailIds.length === 0) return new Map()
  const byDoor = new Map<string, Map<string, string>>()
  for (const key of emailIds) {
    const { door, ref } = receivedMailKeyParts(key)
    const refs = byDoor.get(door) ?? new Map<string, string>()
    refs.set(ref, key)
    byDoor.set(door, refs)
  }
  const names = new Map<string, Array<{ id: string; name: string }>>()
  for (const [door, refs] of byDoor) {
    const { data, error } = await readInSlices<{ source_ref: string; source_meta: unknown }>([...refs.keys()], (slice) =>
      supabase
        .from('arrivals')
        .select('source_ref, source_meta')
        .eq('company_id', companyId)
        .eq('source', door)
        .in('source_ref', slice),
    )
    if (error) fail('arrival read', error)
    for (const row of data) {
      const key = refs.get(row.source_ref)
      const listed = (row.source_meta as { attachments?: unknown } | null)?.attachments
      if (!key || !Array.isArray(listed)) continue
      names.set(
        key,
        listed.flatMap((a: { id?: unknown; filename?: unknown }) =>
          typeof a?.id === 'string' && typeof a?.filename === 'string' && a.filename.trim() !== '' ? [{ id: a.id, name: a.filename }] : [],
        ),
      )
    }
  }
  return names
}

/**
 * Where each earlier item stands, with its document's name: the one reading
 * of where an underlag is now, which the upload answer and the command
 * palette name too (./underlag-place-read.ts).
 */
export async function readPlaces(
  supabase: SupabaseClient,
  companyId: string,
  items: ItemRow[],
): Promise<Map<string, { earlier: EarlierCopy; file_name: string | null }>> {
  if (items.length === 0) return new Map()
  const documentIds = [...new Set(items.map((i) => i.document_id).filter((id): id is string => !!id))]
  const transactionIds = [...new Set(items.map((i) => i.matched_transaction_id).filter((id): id is string => !!id))]
  const [documents, transactions] = await Promise.all([
    readInSlices<DocumentRow>(documentIds, (slice) =>
      supabase.from('document_attachments').select('id, file_name, journal_entry_id').eq('company_id', companyId).in('id', slice),
    ),
    readInSlices<{ id: string; journal_entry_id: string | null }>(transactionIds, (slice) =>
      supabase.from('transactions').select('id, journal_entry_id').eq('company_id', companyId).in('id', slice),
    ),
  ])
  if (documents.error) fail('document read', documents.error)
  if (transactions.error) fail('transaction read', transactions.error)
  const documentOf = new Map(documents.data.map((d) => [d.id, d]))
  const entryOfTransaction = new Map(transactions.data.map((t) => [t.id, t.journal_entry_id]))

  // The verifikat each item may stand on, in the order that names it: its
  // own, its bank row's, its document's.
  const candidatesOf = (item: ItemRow): string[] =>
    [
      item.created_journal_entry_id,
      item.matched_transaction_id ? entryOfTransaction.get(item.matched_transaction_id) : null,
      item.document_id ? documentOf.get(item.document_id)?.journal_entry_id : null,
    ].filter((id): id is string => !!id)
  const entryIds = [...new Set(items.flatMap(candidatesOf))]
  const entries = await readInSlices<{ id: string; voucher_series: string | null; voucher_number: number | null; status: string | null }>(
    entryIds,
    (slice) => supabase.from('journal_entries').select('id, voucher_series, voucher_number, status').eq('company_id', companyId).in('id', slice),
  )
  if (entries.error) fail('entry read', entries.error)
  const entryById = new Map(entries.data.map((e) => [e.id, e]))
  // A reversed or cancelled verifikat no longer books the purchase (withDocumentHold).
  const books = (id: string | null | undefined): id is string => !!id && !SPENT_ENTRY_STATUSES.has(entryById.get(id)?.status ?? '')

  const places = new Map<string, { earlier: EarlierCopy; file_name: string | null }>()
  for (const item of items) {
    const document = item.document_id ? documentOf.get(item.document_id) : undefined
    const transactionEntry = item.matched_transaction_id ? entryOfTransaction.get(item.matched_transaction_id) : null
    const state = duplicateItemState({
      ...item,
      matched_transaction_journal_entry_id: books(transactionEntry) ? transactionEntry : null,
      document_journal_entry_id: books(document?.journal_entry_id) ? document?.journal_entry_id : null,
    })
    // Named only by a posted verifikat with a number: a draft has no label to give.
    const named = candidatesOf(item)
      .map((id) => entryById.get(id))
      .find((e) => e?.status === 'posted' && (e.voucher_number ?? 0) > 0)
    places.set(item.id, {
      file_name: document?.file_name ?? null,
      earlier: {
        inbox_item_id: item.id,
        state,
        document_id: item.document_id,
        journal_entry_id: state === 'booked' && named ? named.id : null,
        voucher: state === 'booked' && named ? formatVoucher(named) : null,
        supplier_invoice_id: item.created_supplier_invoice_id,
      },
    })
  }
  return places
}
