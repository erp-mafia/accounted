import type { SupabaseClient } from '@supabase/supabase-js'
import { isPostgresTimestamp } from '@/lib/api/v1/pagination'
import { folderFor, type FolderKey } from '@/lib/arkiv/folders'
import { applyBookedWithoutPersonFilter, committedActorKind } from '@/lib/bookkeeping/voucher-actor'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { duplicateItemState, itemStage, SPENT_ENTRY_STATUSES, type DuplicateItemState } from '@/lib/documents/inbox-item-state'
import { inboxKindLabelKey, resolveInboxKind } from '@/lib/documents/inbox-kind'
import { INBOX_ITEM_SORTED_PLACE, isSortedTask, linkedBySorter } from '@/lib/intake/sorted-place'
import { intakeSourceForInboxItem, intakeSourceFromInboxSource, isIntakeSourceId, type IntakeSourceId } from '@/lib/intake/sources'
import { UUID_RE } from '@/lib/invariants/uuid'
import { readableName } from '@/lib/inkorg/names'
import { entryIdsNamedIn } from '@/lib/suggestion-log/operation'

/**
 * Gjort (Att göra's row, /?vy=gjort behind lib/env/att-gora-list-switch.ts, the one list's switch):
 * everything that was handled, newest first, with what it became and who did
 * it, so "what happened to what I sent?" has one answer. Read only, from the
 * records that already say so; nothing is written for it.
 *
 * Six kinds of row, each read from its own record:
 *   - underlag: an inbox item that is no longer waiting: booked on a
 *     verifikat (its own, its supplier invoice's, its bank row's, or the one
 *     that holds its document), registered as a supplier invoice, saved in
 *     Dokument (Arkiv took it), and, where the inflow sorter is on, a
 *     reminder or a copy it linked to its supplier invoice (with Ångra) or a
 *     letter marked Klar in Att göra. Where it stands is itemStage, the one
 *     reading every list uses; an item matched to a bank row that is not
 *     booked yet still waits, and is left out. Ordered by the item's
 *     updated_at, the last time anything moved it.
 *   - removed: an item taken out of the Inkorg, from its decision row in
 *     suggestion_log (outcome 'dismissed'), which keeps the item as it was.
 *   - duplicate: a file that came in again and joined the earlier copy
 *     (the DocumentDuplicateSkipped event the upload doors append), with
 *     where the earlier copy is.
 *   - booking: a verifikat booked without a person (a rule, the system, an
 *     agent), the verifikat list's own reading (applyBookedWithoutPersonFilter).
 *   - proposal: a proposal decided in Att godkänna, what Gjort listed before.
 *   - attest: a supplier invoice the viewer attested, with Ångra until it is
 *     paid; one they took back is not listed.
 *
 * One record can stand behind two rows: the verifikat an underlag became is
 * also a booking when an agent booked it, and an approved proposal names the
 * verifikat it posted. The underlag row says the most, then the proposal, so
 * a booking named by either is left out, and so is a proposal whose every
 * verifikat is an underlag's.
 *
 * Pages: each kind's newest rows before the cursor, PAGE of each, merged
 * newest first. The page holds only what every kind has been read down to
 * (mergeLatest's floor in components/dashboard/need-model.ts, with ties
 * broken), so nothing is skipped between two pages: the cursor is the last
 * row shown, and every kind reads strictly below it. Every query filters by
 * company_id beside RLS and is bounded; nothing is read per row. Throws on a
 * failed read.
 */

/** How many rows a page shows, and how many each kind reads. */
export const GJORT_PAGE = 30

/** The columns a verifikat is read with wherever a row names one. */
const ENTRY_COLUMNS = 'id, voucher_series, voucher_number, status, committed_actor_type, committed_actor_label, commit_method, committed_by, user_id'

/** An inbox item that may be handled, with every record that can hold it. */
const HANDLED_ITEM_SELECT = `id, user_id, created_at, updated_at, status, source, channel_context, kind_hint, email_subject, extracted_data, document_id, created_journal_entry_id, created_supplier_invoice_id, matched_transaction_id, routed_to_arkiv_at, routed_doc_type, created_entry:journal_entries!created_journal_entry_id(${ENTRY_COLUMNS}), created_si:supplier_invoices!created_supplier_invoice_id(id, registration_entry:journal_entries!registration_journal_entry_id(${ENTRY_COLUMNS})), matched_tx:transactions!matched_transaction_id(journal_entry_id, booked:journal_entries!journal_entry_id(${ENTRY_COLUMNS})), document_hold:document_attachments(file_name, upload_source, doc_type, journal_entry_id, entry:journal_entries!document_attachments_journal_entry_id_fkey(${ENTRY_COLUMNS}))`

/** The same, with the inflow sorter's decision, read only where it is on (lib/env/inflow-sorter-switch.ts). */
const HANDLED_SORTED_ITEM_SELECT = `${HANDLED_ITEM_SELECT}, ${INBOX_ITEM_SORTED_PLACE}`

/** A removal's decision row, with the fields of the item it kept that name it. */
const REMOVED_SELECT = 'id, created_at, actor_type, resolved_by, document_id, removed_source:removed_item->>source, removed_created_at:removed_item->>created_at, removed_user_id:removed_item->>user_id, removed_kind_hint:removed_item->>kind_hint, removed_subject:removed_item->>email_subject, removed_channel:removed_item->channel_context, removed_reading:removed_item->extracted_data, document:document_attachments(file_name, upload_source)'

/** The earlier copy a file joined, and what holds it. */
const EARLIER_ITEM_SELECT = `id, created_at, status, source, channel_context, kind_hint, email_subject, extracted_data, document_id, created_journal_entry_id, created_supplier_invoice_id, matched_transaction_id, routed_to_arkiv_at, created_entry:journal_entries!created_journal_entry_id(${ENTRY_COLUMNS}), document_hold:document_attachments(file_name, journal_entry_id, entry:journal_entries!document_attachments_journal_entry_id_fkey(${ENTRY_COLUMNS}))`

/** A verifikat booked without a person. */
const BOOKING_SELECT = 'id, voucher_series, voucher_number, description, source_type, status, committed_at, committed_actor_type, committed_actor_label, commit_method, committed_by, user_id'

/** The kinds of row, in the order rows of the same moment are listed (last first). */
export const GJORT_KINDS = ['attest', 'booking', 'duplicate', 'proposal', 'removed', 'underlag'] as const
export type GjortKind = (typeof GJORT_KINDS)[number]

/** Who did it: the stored actor columns, and the person they acted for. Null when it was the viewer. */
export interface GjortActor {
  /** user | api_key | mcp_oauth | service_account | agent_chat | cron | system (lib/attribution/format-actor.ts). */
  type: string | null
  label: string | null
  user_id: string | null
}

export type GjortOutcome =
  /** On a verifikat ("Bokförd A218"). */
  | { kind: 'booked'; voucher: string; journal_entry_id: string }
  /** Registered as a supplier invoice. */
  | { kind: 'registered'; supplier_invoice_id: string }
  /** Saved in Dokument, on its folder's shelf. */
  | { kind: 'saved'; folder: FolderKey; document_id: string | null }
  /** Taken out of the Inkorg. */
  | { kind: 'removed'; document_id: string | null }
  /**
   * A reminder or a copy the inflow sorter linked to the supplier invoice it
   * is of, by that invoice's number as read; Ångra puts it back in
   * Inkommande (POST /api/inkorg/items/:id/return).
   */
  | { kind: 'linked'; inbox_item_id: string; supplier_invoice_id: string; role: 'reminder' | 'copy'; number: string | null }
  /** A letter handled outside the books: marked Klar in Att göra; Ångra puts it back there (POST .../handled). */
  | { kind: 'handled'; inbox_item_id: string }
  /** The same file again: where the earlier copy is and when it came. */
  | { kind: 'same_file'; earlier_at: string | null; earlier: DuplicateItemState | null; voucher: string | null }
  /** The viewer attested it; `undoable` while the invoice is unpaid (the door decides). */
  | { kind: 'attested'; supplier_invoice_id: string; undoable: boolean }
  /** A proposal's decision. */
  | { kind: 'decided'; status: 'committed' | 'rejected' | 'failed_partial' | 'unknown' }

export interface GjortProposal {
  id: string
  operation_number: number | null
  title: string
  title_i18n: unknown
}

export interface GjortRow {
  /** `${kind}:${id}`, unique in the list. */
  key: string
  kind: GjortKind
  /** When it was handled: what the list orders and groups by. */
  at: string
  /** The supplier, the file or the verifikat's text; null when nothing names it. */
  name: string | null
  /** An underlag's kind as the Inkorg names it (the inbox_workspace doc_kind_* label). */
  doc_kind: string | null
  /** The door it came through. */
  door: IntakeSourceId | null
  /** When it came in, for an underlag. */
  arrived_at: string | null
  /** The viewer sent it in themselves. */
  sent_by_viewer: boolean
  outcome: GjortOutcome
  /** Who did it; null when it was the viewer or nobody is recorded. */
  actor: GjortActor | null
  /** Where the row opens; null when nothing has an address. */
  href: string | null
  /** A proposal's own fields, for its title and number. */
  proposal: GjortProposal | null
}

export interface GjortPage {
  rows: GjortRow[]
  next_cursor: string | null
}

// ---------------------------------------------------------------------------
// The cursor and the order
// ---------------------------------------------------------------------------

/** A row's place in the list: when, which kind, which record. */
export interface GjortPosition {
  /** The timestamp as the database gave it, so an equality reads the same instant back. */
  at: string
  kind: GjortKind
  id: string
}

const KIND_RANK: Readonly<Record<GjortKind, number>> = Object.fromEntries(GJORT_KINDS.map((kind, i) => [kind, i])) as Record<GjortKind, number>

const isKind = (value: unknown): value is GjortKind => typeof value === 'string' && (GJORT_KINDS as readonly string[]).includes(value)

/**
 * A timestamp as a sortable UTC string with its microseconds: Postgres keeps
 * six fraction digits and a Date three, and rows written in one transaction
 * share their moment to the microsecond. Empty for a value that is no time.
 */
export function instantKey(ts: string): string {
  const ms = Date.parse(ts)
  if (Number.isNaN(ms)) return ''
  const fraction = /T\d{2}:\d{2}:\d{2}\.(\d+)/.exec(ts)?.[1] ?? ''
  return new Date(ms).toISOString().replace('Z', fraction.padEnd(6, '0').slice(3, 6))
}

/** Newest first: by the instant, then the kind, then the id, all descending. Negative when a comes first. */
export function comparePositions(a: GjortPosition, b: GjortPosition): number {
  const ia = instantKey(a.at)
  const ib = instantKey(b.at)
  if (ia !== ib) return ia < ib ? 1 : -1
  if (a.kind !== b.kind) return KIND_RANK[b.kind] - KIND_RANK[a.kind]
  if (a.id === b.id) return 0
  return a.id.toLowerCase() < b.id.toLowerCase() ? 1 : -1
}

export function encodeGjortCursor(position: GjortPosition): string {
  return Buffer.from(JSON.stringify({ t: position.at, k: position.kind, i: position.id }), 'utf8').toString('base64url')
}

/** The position a cursor names, or null for one that does not decode (the list then starts over). */
export function decodeGjortCursor(cursor: string | null | undefined): GjortPosition | null {
  if (!cursor) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    const { t, k, i } = parsed as Record<string, unknown>
    if (typeof t !== 'string' || !isPostgresTimestamp(t) || !isKind(k) || typeof i !== 'string' || !UUID_RE.test(i)) return null
    return { at: t, kind: k, id: i.toLowerCase() }
  } catch {
    // A cursor is client input: one that is not ours means "start over", never a failure worth a trace.
    return null
  }
}

/** The filters the keyset needs; any builder that has them fits, and the same builder comes back. */
interface KeysetQuery {
  lt(column: string, value: string): KeysetQuery
  lte(column: string, value: string): KeysetQuery
  or(filters: string): KeysetQuery
}

/**
 * Narrows one kind's query to the rows after the cursor in the list's order:
 * strictly older, or of the same moment and listed after it (a kind listed
 * later, or the same kind with a lower id).
 */
export function afterCursor<Q extends { [K in keyof KeysetQuery]: unknown }>(
  query: Q,
  kind: GjortKind,
  timeColumn: string,
  idColumn: string,
  cursor: GjortPosition | null,
): Q {
  if (!cursor) return query
  const q = query as unknown as KeysetQuery
  if (KIND_RANK[kind] < KIND_RANK[cursor.kind]) return q.lte(timeColumn, cursor.at) as unknown as Q
  if (KIND_RANK[kind] > KIND_RANK[cursor.kind]) return q.lt(timeColumn, cursor.at) as unknown as Q
  return q.or(`${timeColumn}.lt.${cursor.at},and(${timeColumn}.eq.${cursor.at},${idColumn}.lt.${cursor.id})`) as unknown as Q
}

/** One kind's read: its rows in the list's order, and whether it filled its page (more may lie below). */
export interface KindRead {
  rows: Array<{ position: GjortPosition; row: GjortRow | null }>
  full: boolean
}

/**
 * The page from every kind's read: the rows down to the latest point a full
 * read stopped at (below it a kind may hold rows not read yet), newest first,
 * PAGE of them, and the cursor to go on from. A null row is a record that was
 * read but is not listed (an item still waiting): it still counts for where
 * its kind was read down to.
 */
export function mergeGjortReads(reads: readonly KindRead[], pageSize: number = GJORT_PAGE): { rows: GjortRow[]; next: GjortPosition | null } {
  let floor: GjortPosition | null = null
  for (const read of reads) {
    if (!read.full || read.rows.length === 0) continue
    const last = read.rows.reduce((oldest, r) => (comparePositions(r.position, oldest) > 0 ? r.position : oldest), read.rows[0].position)
    if (!floor || comparePositions(last, floor) < 0) floor = last
  }
  const known = reads
    .flatMap((read) => read.rows)
    .filter((r) => !floor || comparePositions(r.position, floor) <= 0)
    .sort((a, b) => comparePositions(a.position, b.position))
  const listed = known.filter((r): r is { position: GjortPosition; row: GjortRow } => r.row !== null)
  if (listed.length > pageSize) {
    const page = listed.slice(0, pageSize)
    return { rows: page.map((r) => r.row), next: page[page.length - 1].position }
  }
  return { rows: listed.map((r) => r.row), next: floor }
}

// ---------------------------------------------------------------------------
// Shared readings
// ---------------------------------------------------------------------------

/** A to-one embed, which PostgREST answers as an object or a one-element array. */
type Embedded<T> = T | T[] | null | undefined
const one = <T>(embed: Embedded<T>): T | null => (Array.isArray(embed) ? (embed[0] ?? null) : (embed ?? null))

interface EntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  status: string | null
  committed_actor_type: string | null
  committed_actor_label: string | null
  commit_method: string | null
  committed_by: string | null
  user_id: string | null
}

/** A verifikat that still books what it booked: posted and not reversed or cancelled. */
const live = (entry: EntryRow | null): entry is EntryRow => !!entry && !(entry.status && SPENT_ENTRY_STATUSES.has(entry.status))

/** Who committed a verifikat, or null when it was the viewer. */
export function entryActor(entry: Pick<EntryRow, 'committed_actor_type' | 'committed_actor_label' | 'commit_method' | 'committed_by' | 'user_id'>, viewerId: string): GjortActor | null {
  const person = entry.committed_by ?? entry.user_id
  if (committedActorKind(entry.committed_actor_type, entry.commit_method) === 'person' && person === viewerId) return null
  return { type: entry.committed_actor_type ?? (entry.commit_method === 'api_key' ? 'api_key' : 'user'), label: entry.committed_actor_label, user_id: person }
}

/** Who decided on a decision row, or null when it was the viewer. */
function decisionActor(actorType: string | null, userId: string | null, viewerId: string): GjortActor | null {
  if ((actorType === 'user' || !actorType) && userId === viewerId) return null
  return { type: actorType ?? 'user', label: null, user_id: userId }
}

interface ItemFields {
  source: string | null
  channel_context: { intake_source?: unknown; channel?: unknown } | null
  kind_hint: string | null
  email_subject: string | null
  extracted_data: Record<string, unknown> | null
}

/** The supplier as read, else the mail's subject, else the file's name; set as a person reads it. */
function itemName(item: Pick<ItemFields, 'email_subject' | 'extracted_data'>, fileName: string | null): string | null {
  const supplier = (item.extracted_data?.supplier as { name?: unknown } | undefined)?.name
  const read = typeof supplier === 'string' && supplier.trim() ? supplier.trim() : null
  return readableName(read ?? (item.email_subject?.trim() || null)) ?? (fileName?.trim() || null)
}

/** The Inkorg's kind label key for an item ("doc_kind_receipt"). */
function itemKindKey(item: Pick<ItemFields, 'kind_hint' | 'extracted_data'>): string | null {
  const extracted = (item.extracted_data ?? null) as Parameters<typeof resolveInboxKind>[0]['extracted_data']
  return inboxKindLabelKey(resolveInboxKind({ kind_hint: item.kind_hint, extracted_data: extracted }), extracted ?? {})
}

function itemDoor(item: Pick<ItemFields, 'source' | 'channel_context'>, uploadSource: string | null, fileName: string | null): IntakeSourceId | null {
  return intakeSourceForInboxItem({
    source: item.source,
    channel_context: item.channel_context,
    document_upload_source: uploadSource,
    document_file_name: fileName,
  })
}

const verifikatHref = (id: string) => `/bookkeeping/${id}`
const documentHref = (id: string) => `/arkiv/dokument/${id}`

// ---------------------------------------------------------------------------
// The kinds
// ---------------------------------------------------------------------------

interface ReadContext {
  supabase: SupabaseClient
  companyId: string
  viewerId: string
  cursor: GjortPosition | null
  limit: number
  /** The inflow sorter is on for the company: its links and handled tasks are rows too. */
  sorter: boolean
}

interface HandledItemRow extends ItemFields {
  id: string
  user_id: string | null
  created_at: string
  updated_at: string
  status: string | null
  document_id: string | null
  created_journal_entry_id: string | null
  created_supplier_invoice_id: string | null
  matched_transaction_id: string | null
  routed_to_arkiv_at: string | null
  routed_doc_type: string | null
  created_entry: Embedded<EntryRow>
  created_si: Embedded<{ id: string; registration_entry: Embedded<EntryRow> }>
  matched_tx: Embedded<{ journal_entry_id: string | null; booked: Embedded<EntryRow> }>
  document_hold: Embedded<{ file_name: string | null; upload_source: string | null; doc_type: string | null; journal_entry_id: string | null; entry: Embedded<EntryRow> }>
  /** The sorter's columns, absent where it is off. */
  sorted_as?: string | null
  sort_reason?: string | null
  concerns_supplier_invoice_id?: string | null
  handled_at?: string | null
  handled_by?: string | null
}

/** The invoice number a reminder or a copy names, as read. */
function readNumber(item: Pick<ItemFields, 'extracted_data'>): string | null {
  const number = (item.extracted_data?.invoice as { invoiceNumber?: unknown } | undefined)?.invoiceNumber
  return typeof number === 'string' && number.trim() ? number.trim() : null
}

/** An inbox item that is no longer waiting, and what it became. Null while it still waits. */
export function underlagRow(item: HandledItemRow, viewerId: string): GjortRow | null {
  const createdEntry = one(item.created_entry)
  const supplierInvoice = one(item.created_si)
  const registration = one(supplierInvoice?.registration_entry ?? null)
  const matched = one(item.matched_tx)
  const matchedEntry = one(matched?.booked ?? null)
  const doc = one(item.document_hold)
  const docEntry = one(doc?.entry ?? null)
  const stage = itemStage({
    status: item.status,
    matched_transaction_id: item.matched_transaction_id,
    created_supplier_invoice_id: item.created_supplier_invoice_id,
    created_journal_entry_id: item.created_journal_entry_id,
    matched_transaction_journal_entry_id: live(matchedEntry) ? matchedEntry.id : null,
    document_journal_entry_id: live(docEntry) ? docEntry.id : null,
    routed_to_arkiv_at: item.routed_to_arkiv_at,
  })

  let outcome: GjortOutcome
  let entry: EntryRow | null = null
  let href: string | null
  if (stage === 'booked') {
    if (item.created_supplier_invoice_id && !item.created_journal_entry_id) {
      outcome = { kind: 'registered', supplier_invoice_id: item.created_supplier_invoice_id }
      entry = registration
      href = `/supplier-invoices/${item.created_supplier_invoice_id}`
    } else {
      entry = createdEntry ?? (live(matchedEntry) ? matchedEntry : null) ?? (live(docEntry) ? docEntry : null)
      if (!entry) return null
      outcome = { kind: 'booked', voucher: formatVoucher(entry), journal_entry_id: entry.id }
      href = verifikatHref(entry.id)
    }
  } else if (item.routed_to_arkiv_at && stage !== 'linked') {
    outcome = { kind: 'saved', folder: folderFor(item.routed_doc_type ?? doc?.doc_type ?? null), document_id: item.document_id }
    href = item.document_id ? documentHref(item.document_id) : null
  } else if (stage !== 'linked' && linkedBySorter(item) && item.concerns_supplier_invoice_id) {
    outcome = {
      kind: 'linked',
      inbox_item_id: item.id,
      supplier_invoice_id: item.concerns_supplier_invoice_id,
      role: item.sort_reason?.startsWith('copy_') ? 'copy' : 'reminder',
      number: readNumber(item),
    }
    href = `/supplier-invoices/${item.concerns_supplier_invoice_id}`
  } else if (stage !== 'linked' && isSortedTask(item) && item.handled_at) {
    outcome = { kind: 'handled', inbox_item_id: item.id }
    href = item.document_id ? documentHref(item.document_id) : null
  } else {
    return null
  }
  // Who marked a task Klar, unless it was the viewer.
  const handledBy = outcome.kind === 'handled' && item.handled_by && item.handled_by !== viewerId ? item.handled_by : null

  const fileName = doc?.file_name ?? null
  return {
    key: `underlag:${item.id}`,
    kind: 'underlag',
    at: item.updated_at,
    name: itemName(item, fileName),
    doc_kind: itemKindKey(item),
    door: itemDoor(item, doc?.upload_source ?? null, fileName),
    arrived_at: item.created_at,
    sent_by_viewer: item.user_id === viewerId,
    outcome,
    actor: entry ? entryActor(entry, viewerId) : handledBy ? { type: 'user', label: null, user_id: handledBy } : null,
    href,
    proposal: null,
  }
}

/**
 * Something holds the item or Arkiv took it; a document held by a verifikat alone is the rare item that
 * reaches no column here. Where the sorter is on, a link it made and a task marked Klar count too.
 */
const HELD_COLUMNS = 'created_journal_entry_id.not.is.null,created_supplier_invoice_id.not.is.null,matched_transaction_id.not.is.null,routed_to_arkiv_at.not.is.null'
const HELD_OR_SORTED_COLUMNS = `${HELD_COLUMNS},concerns_supplier_invoice_id.not.is.null,handled_at.not.is.null`

async function readUnderlag(ctx: ReadContext): Promise<KindRead> {
  const query = ctx.sorter
    ? ctx.supabase.from('invoice_inbox_items').select(HANDLED_SORTED_ITEM_SELECT).eq('company_id', ctx.companyId).or(HELD_OR_SORTED_COLUMNS)
    : ctx.supabase.from('invoice_inbox_items').select(HANDLED_ITEM_SELECT).eq('company_id', ctx.companyId).or(HELD_COLUMNS)
  const { data, error } = await afterCursor(query, 'underlag', 'updated_at', 'id', ctx.cursor)
    .order('updated_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(ctx.limit)
  if (error) throw new Error(`Gjort: inbox items read failed: ${error.message}`)
  const rows = (data ?? []) as unknown as HandledItemRow[]
  return {
    full: rows.length >= ctx.limit,
    rows: rows.map((item) => ({ position: { at: item.updated_at, kind: 'underlag' as const, id: item.id }, row: underlagRow(item, ctx.viewerId) })),
  }
}

interface RemovedDecisionRow {
  id: string
  created_at: string
  actor_type: string | null
  resolved_by: string | null
  document_id: string | null
  removed_source: string | null
  removed_created_at: string | null
  removed_user_id: string | null
  removed_kind_hint: string | null
  removed_subject: string | null
  removed_channel: { intake_source?: unknown; channel?: unknown } | null
  removed_reading: Record<string, unknown> | null
  document: Embedded<{ file_name: string | null; upload_source: string | null }>
}

/** An item taken out of the Inkorg, named from the copy its decision row kept. */
export function removedRow(decision: RemovedDecisionRow, viewerId: string): GjortRow {
  const doc = one(decision.document)
  const fileName = doc?.file_name ?? null
  const item: ItemFields = {
    source: decision.removed_source,
    channel_context: decision.removed_channel,
    kind_hint: decision.removed_kind_hint,
    email_subject: decision.removed_subject,
    extracted_data: decision.removed_reading,
  }
  return {
    key: `removed:${decision.id}`,
    kind: 'removed',
    at: decision.created_at,
    name: itemName(item, fileName),
    doc_kind: itemKindKey(item),
    door: decision.removed_source ? itemDoor(item, doc?.upload_source ?? null, fileName) : null,
    arrived_at: decision.removed_created_at,
    sent_by_viewer: !!decision.removed_user_id && decision.removed_user_id === viewerId,
    outcome: { kind: 'removed', document_id: decision.document_id },
    actor: decisionActor(decision.actor_type, decision.resolved_by, viewerId),
    href: decision.document_id ? documentHref(decision.document_id) : null,
    proposal: null,
  }
}

async function readRemoved(ctx: ReadContext): Promise<KindRead> {
  const query = ctx.supabase
    .from('suggestion_log')
    .select(REMOVED_SELECT)
    .eq('company_id', ctx.companyId)
    .eq('kind', 'inbox_item')
    .eq('outcome', 'dismissed')
  const { data, error } = await afterCursor(query, 'removed', 'created_at', 'id', ctx.cursor)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(ctx.limit)
  if (error) throw new Error(`Gjort: removals read failed: ${error.message}`)
  const rows = (data ?? []) as unknown as RemovedDecisionRow[]
  return {
    full: rows.length >= ctx.limit,
    rows: rows.map((decision) => ({ position: { at: decision.created_at, kind: 'removed' as const, id: decision.id }, row: removedRow(decision, ctx.viewerId) })),
  }
}

interface DuplicateEventRow {
  event_id: string
  occurred_at: string
  actor: { type?: unknown; id?: unknown } | null
  payload: { channel?: unknown; inbox_item_id?: unknown; document_id?: unknown; reason?: unknown } | null
}

interface EarlierItemRow extends ItemFields {
  id: string
  created_at: string
  status: string | null
  document_id: string | null
  created_journal_entry_id: string | null
  created_supplier_invoice_id: string | null
  matched_transaction_id: string | null
  routed_to_arkiv_at: string | null
  created_entry: Embedded<EntryRow>
  document_hold: Embedded<{ file_name: string | null; journal_entry_id: string | null; entry: Embedded<EntryRow> }>
}

/** A file that came in again: named and placed by the earlier copy it joined. */
export function duplicateRow(event: DuplicateEventRow, earlier: EarlierItemRow | null, viewerId: string): GjortRow {
  const doc = one(earlier?.document_hold ?? null)
  const docEntry = one(doc?.entry ?? null)
  const createdEntry = one(earlier?.created_entry ?? null)
  const holder = (live(createdEntry) ? createdEntry : null) ?? (live(docEntry) ? docEntry : null)
  const state = earlier
    ? duplicateItemState({ ...earlier, document_journal_entry_id: live(docEntry) ? docEntry.id : null })
    : null
  const channel = typeof event.payload?.channel === 'string' ? event.payload.channel : null
  const actorId = typeof event.actor?.id === 'string' ? event.actor.id : null
  const byPerson = event.actor?.type === 'user'
  const href =
    state === 'booked' && holder
      ? verifikatHref(holder.id)
      : state === 'booked' && earlier?.created_supplier_invoice_id
        ? `/supplier-invoices/${earlier.created_supplier_invoice_id}`
        : state === 'arkiv' && earlier?.document_id
          ? documentHref(earlier.document_id)
          : earlier
            ? `/inkorg?fokus=${earlier.id}`
            : null
  return {
    key: `duplicate:${event.event_id}`,
    kind: 'duplicate',
    at: event.occurred_at,
    name: earlier ? itemName(earlier, doc?.file_name ?? null) : null,
    doc_kind: earlier ? itemKindKey(earlier) : null,
    // The door the copy came through: the inbox source a door stamps, or a door's own id.
    door: intakeSourceFromInboxSource(channel) ?? (isIntakeSourceId(channel) ? channel : null),
    arrived_at: event.occurred_at,
    sent_by_viewer: byPerson && actorId === viewerId,
    outcome: {
      kind: 'same_file',
      earlier_at: earlier?.created_at ?? null,
      earlier: state,
      voucher: state === 'booked' && holder ? formatVoucher(holder) : null,
    },
    actor: byPerson && actorId && actorId !== viewerId ? { type: 'user', label: null, user_id: actorId } : null,
    href,
    proposal: null,
  }
}

async function readDuplicates(ctx: ReadContext): Promise<KindRead> {
  const query = ctx.supabase
    .from('processing_history')
    .select('event_id, occurred_at, actor, payload')
    .eq('company_id', ctx.companyId)
    .eq('event_type', 'DocumentDuplicateSkipped')
  const { data, error } = await afterCursor(query, 'duplicate', 'occurred_at', 'event_id', ctx.cursor)
    .order('occurred_at', { ascending: false })
    .order('event_id', { ascending: false })
    .limit(ctx.limit)
  if (error) throw new Error(`Gjort: duplicates read failed: ${error.message}`)
  const events = (data ?? []) as unknown as DuplicateEventRow[]
  // A redelivery of the same mail is no news: only a file whose content was already in.
  const listed = events.filter((e) => e.payload?.reason === 'duplicate_content')
  const itemIds = [
    ...new Set(listed.map((e) => e.payload?.inbox_item_id).filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))),
  ]
  const earlier = new Map<string, EarlierItemRow>()
  if (itemIds.length > 0) {
    const { data: items, error: itemsError } = await ctx.supabase
      .from('invoice_inbox_items')
      .select(EARLIER_ITEM_SELECT)
      .eq('company_id', ctx.companyId)
      .in('id', itemIds)
    if (itemsError) throw new Error(`Gjort: earlier copies read failed: ${itemsError.message}`)
    for (const item of (items ?? []) as unknown as EarlierItemRow[]) earlier.set(item.id, item)
  }
  return {
    full: events.length >= ctx.limit,
    rows: events.map((event) => {
      const itemId = typeof event.payload?.inbox_item_id === 'string' ? event.payload.inbox_item_id : null
      return {
        position: { at: event.occurred_at, kind: 'duplicate' as const, id: event.event_id },
        row: event.payload?.reason === 'duplicate_content' ? duplicateRow(event, itemId ? (earlier.get(itemId) ?? null) : null, ctx.viewerId) : null,
      }
    }),
  }
}

interface BookingEntryRow extends EntryRow {
  description: string | null
  source_type: string | null
  committed_at: string
}

/** A verifikat booked without a person. */
export function bookingRow(entry: BookingEntryRow, viewerId: string): GjortRow {
  return {
    key: `booking:${entry.id}`,
    kind: 'booking',
    at: entry.committed_at,
    name: readableName(entry.description?.trim() || null),
    doc_kind: null,
    door: entry.source_type === 'bank_transaction' ? 'bank_feed' : null,
    arrived_at: null,
    sent_by_viewer: false,
    outcome: { kind: 'booked', voucher: formatVoucher(entry), journal_entry_id: entry.id },
    actor: entryActor(entry, viewerId),
    href: verifikatHref(entry.id),
    proposal: null,
  }
}

async function readBookings(ctx: ReadContext): Promise<KindRead> {
  const query = applyBookedWithoutPersonFilter(
    ctx.supabase
      .from('journal_entries')
      .select(BOOKING_SELECT)
      .eq('company_id', ctx.companyId)
      .in('status', ['posted', 'reversed'])
      .not('committed_at', 'is', null),
  )
  const { data, error } = await afterCursor(query, 'booking', 'committed_at', 'id', ctx.cursor)
    .order('committed_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(ctx.limit)
  if (error) throw new Error(`Gjort: bookings read failed: ${error.message}`)
  const rows = (data ?? []) as unknown as BookingEntryRow[]
  return {
    full: rows.length >= ctx.limit,
    rows: rows.map((entry) => ({ position: { at: entry.committed_at, kind: 'booking' as const, id: entry.id }, row: bookingRow(entry, ctx.viewerId) })),
  }
}

interface ProposalOpRow {
  id: string
  operation_number: number | null
  title: string
  title_i18n: unknown
  status: string
  resolved_at: string
  result_data: unknown
}

const DECIDED = ['committed', 'rejected', 'failed_partial', 'unknown'] as const
type Decided = (typeof DECIDED)[number]

/** A decided proposal; a committed one that posted one verifikat opens it. */
export function proposalRow(op: ProposalOpRow): { row: GjortRow; entryIds: string[] } {
  const status: Decided = (DECIDED as readonly string[]).includes(op.status) ? (op.status as Decided) : 'unknown'
  const entryIds = status === 'committed' ? entryIdsNamedIn(op.result_data) : []
  return {
    entryIds,
    row: {
      key: `proposal:${op.id}`,
      kind: 'proposal',
      at: op.resolved_at,
      name: op.title,
      doc_kind: null,
      door: null,
      arrived_at: null,
      sent_by_viewer: false,
      outcome: { kind: 'decided', status },
      actor: null,
      href: entryIds.length === 1 ? verifikatHref(entryIds[0]) : null,
      proposal: { id: op.id, operation_number: op.operation_number, title: op.title, title_i18n: op.title_i18n },
    },
  }
}

async function readProposals(ctx: ReadContext): Promise<KindRead & { entryIdsByRow: Map<string, string[]> }> {
  const query = ctx.supabase
    .from('pending_operations')
    .select('id, operation_number, title, title_i18n, status, resolved_at, result_data')
    .eq('company_id', ctx.companyId)
    .in('status', [...DECIDED])
    .not('resolved_at', 'is', null)
  const { data, error } = await afterCursor(query, 'proposal', 'resolved_at', 'id', ctx.cursor)
    .order('resolved_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(ctx.limit)
  if (error) throw new Error(`Gjort: proposals read failed: ${error.message}`)
  const ops = (data ?? []) as unknown as ProposalOpRow[]
  const entryIdsByRow = new Map<string, string[]>()
  return {
    full: ops.length >= ctx.limit,
    entryIdsByRow,
    rows: ops.map((op) => {
      const { row, entryIds } = proposalRow(op)
      entryIdsByRow.set(row.key, entryIds)
      return { position: { at: op.resolved_at, kind: 'proposal' as const, id: op.id }, row }
    }),
  }
}

interface OwnAttestRow {
  id: string
  decided_at: string
  supplier_invoice_id: string
  invoice: Embedded<{ status: string; paid_amount: number | string | null; bank_entered_at: string | null; supplier: Embedded<{ name: string | null }> }>
}

/** A supplier invoice the viewer attested. */
export function attestRow(attest: OwnAttestRow): GjortRow {
  const invoice = one(attest.invoice)
  return {
    key: `attest:${attest.id}`,
    kind: 'attest',
    at: attest.decided_at,
    name: readableName(one(invoice?.supplier)?.name ?? null),
    doc_kind: 'doc_kind_supplier_invoice',
    door: null,
    arrived_at: null,
    sent_by_viewer: false,
    outcome: {
      kind: 'attested',
      supplier_invoice_id: attest.supplier_invoice_id,
      undoable: !!invoice && ['registered', 'approved', 'overdue'].includes(invoice.status) && Number(invoice.paid_amount ?? 0) === 0 && !invoice.bank_entered_at,
    },
    actor: null,
    href: `/supplier-invoices/${attest.supplier_invoice_id}`,
    proposal: null,
  }
}

async function readOwnAttests(ctx: ReadContext): Promise<KindRead> {
  const query = ctx.supabase
    .from('supplier_invoice_attestations')
    .select('id, decided_at, supplier_invoice_id, invoice:supplier_invoices(status, paid_amount, bank_entered_at, supplier:suppliers(name))')
    .eq('company_id', ctx.companyId)
    .eq('user_id', ctx.viewerId)
    .eq('decision', 'approved')
  const { data, error } = await afterCursor(query, 'attest', 'decided_at', 'id', ctx.cursor)
    .order('decided_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(ctx.limit)
  if (error) throw new Error(`Gjort: attests read failed: ${error.message}`)
  const rows = (data ?? []) as unknown as OwnAttestRow[]
  return {
    full: rows.length >= ctx.limit,
    rows: rows.map((attest) => ({ position: { at: attest.decided_at, kind: 'attest' as const, id: attest.id }, row: attestRow(attest) })),
  }
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

/**
 * One record behind two rows: keep the row that says the most (an underlag,
 * then a proposal). A booking any of them names goes, and so does a proposal
 * whose every verifikat an underlag row shows.
 */
export function withoutEchoes(reads: { underlag: KindRead; proposals: KindRead; entryIdsByRow: ReadonlyMap<string, string[]>; bookings: KindRead }): void {
  const underlagEntries = new Set<string>()
  for (const r of reads.underlag.rows) {
    if (r.row?.outcome.kind === 'booked') underlagEntries.add(r.row.outcome.journal_entry_id.toLowerCase())
  }
  const proposalEntries = new Set<string>()
  for (const r of reads.proposals.rows) {
    if (!r.row) continue
    const ids = reads.entryIdsByRow.get(r.row.key) ?? []
    if (ids.length > 0 && ids.every((id) => underlagEntries.has(id))) r.row = null
    else for (const id of ids) proposalEntries.add(id)
  }
  for (const r of reads.bookings.rows) {
    const id = r.position.id.toLowerCase()
    if (underlagEntries.has(id) || proposalEntries.has(id)) r.row = null
  }
}

/** How many reads one page may take to fill: a stretch of items that still wait shows nothing and is read past. */
const MAX_ROUNDS = 3

export async function readGjortPage(
  supabase: SupabaseClient,
  companyId: string,
  viewerId: string,
  options: { cursor?: string | null; limit?: number; sorter?: boolean } = {},
): Promise<GjortPage> {
  const limit = options.limit ?? GJORT_PAGE
  const rows: GjortRow[] = []
  let cursor = decodeGjortCursor(options.cursor)
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const ctx: ReadContext = { supabase, companyId, viewerId, cursor, limit, sorter: options.sorter === true }
    const [underlag, removed, duplicates, bookings, proposals, attests] = await Promise.all([
      readUnderlag(ctx),
      readRemoved(ctx),
      readDuplicates(ctx),
      readBookings(ctx),
      readProposals(ctx),
      readOwnAttests(ctx),
    ])
    withoutEchoes({ underlag, proposals, entryIdsByRow: proposals.entryIdsByRow, bookings })
    const page = mergeGjortReads([underlag, removed, duplicates, bookings, proposals, attests], limit - rows.length)
    rows.push(...page.rows)
    cursor = page.next
    // Half a page is enough to show; a page that is still short reads on below its cursor.
    if (!cursor || rows.length * 2 >= limit) break
  }
  return { rows, next_cursor: cursor ? encodeGjortCursor(cursor) : null }
}
