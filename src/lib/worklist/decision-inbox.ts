/**
 * Inkorg, the decision inbox of the Att göra area (behind
 * ATT_GORA_LIST_COMPANY_IDS, lib/env/att-gora-list-switch.ts): the one list
 * of what needs the person (lib/worklist/next-step-list.ts), worked down like
 * a mail inbox. A row opens in focus in place of the list, as Inkommande
 * opens an item, where it is decided through the doors its own page uses; a
 * row that is handled leaves the list and the next one opens.
 *
 * This file holds which stage a row opens on, the order the keys step
 * through and what a key does; the address is decision-inbox-address.ts.
 * Pure: no client, no I/O, no React.
 */
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import { toBookRowDoor, type ToBookDoor, type ToBookRow } from '@/lib/bookkeeping/to-book'
import { inboxItemHref } from '@/lib/inkorg/flag'
import { claimedTransactionIds } from '@/lib/pending-operations/claimed-rows'
import { focusKeyAction, type FocusKeyInput } from '@/lib/inkorg/focus'
import { INTAKE_SOURCE_IDS, type IntakeSourceId } from '@/lib/intake/sources'
import { foldMembers, type NextStepGroup, type NextStepList, type NextStepPlace, type NextStepRow } from './next-step-list'

/**
 * The stage a row opens on, with what the stage reads. Each is the decision the
 * row's own page makes, so nothing is decided here:
 *   - document: Inkommande's opened item (FocusStage), for a document and for
 *     a bank row whose document found for it is decided in Inkommande;
 *   - missing: Saknar underlag's purchase in focus (MissingFocusStage), for a
 *     bank purchase listed under Hitta;
 *   - bank: a bank row and its door (to-book.ts toBookRowDoor): the booking
 *     screen, the match in Bankrader, the existing-verifikat matcher or the
 *     salary run;
 *   - skattekonto: the skattekonto event's booking dialog;
 *   - supplier_invoice: the supplier invoice's payment dialog (Betala), on
 *     the verifikat that already books its payment when one does (Koppla);
 *   - attest: a supplier invoice's attest, the same view as on the invoice;
 *   - question: the question list's answers (Frågor);
 *   - proposal: Att godkänna's review of one proposal;
 *   - task: a letter the inflow sorter made a task, until Klar.
 */
export type DecisionStage =
  | { kind: 'document'; inboxItemId: string }
  | { kind: 'missing'; transactionId: string }
  | { kind: 'bank'; row: ToBookRow; door: Exclude<ToBookDoor, 'inbox' | 'skattekonto'> }
  | { kind: 'skattekonto'; skattekontoId: string }
  | { kind: 'supplier_invoice'; supplierInvoiceId: string; bookedVerifikat: { journalEntryId: string; voucher: string } | null }
  | { kind: 'attest'; supplierInvoiceId: string }
  | { kind: 'question'; questionId: string }
  | { kind: 'proposal'; operationId: string }
  | { kind: 'task'; inboxItemId: string; documentId: string | null }

/** The stage a row opens on; null for a row with nothing to open (never one the list makes). */
export function stageOf(row: NextStepRow): DecisionStage | null {
  const subject = row.subject
  switch (subject.kind) {
    case 'reading':
      return { kind: 'document', inboxItemId: subject.inboxItemId }
    case 'task':
      return { kind: 'task', inboxItemId: subject.inboxItemId, documentId: subject.documentId }
    case 'supplier_invoice':
      return { kind: 'supplier_invoice', supplierInvoiceId: subject.supplierInvoiceId, bookedVerifikat: subject.bookedVerifikat ?? null }
    case 'attest':
      return { kind: 'attest', supplierInvoiceId: subject.supplierInvoiceId }
    case 'question':
      return { kind: 'question', questionId: subject.questionId }
    case 'proposal':
      return { kind: 'proposal', operationId: subject.operationId }
    case 'to_book':
      return toBookPane(subject.row, row.place === 'hitta')
    case 'fold':
      // A fold is not opened: it unfolds in the list, and each of its rows opens as it does on its own.
      return null
  }
}

function toBookPane(row: ToBookRow, missing: boolean): DecisionStage | null {
  const door = toBookRowDoor(row)
  if (door === 'skattekonto') return row.skattekontoId ? { kind: 'skattekonto', skattekontoId: row.skattekontoId } : null
  if (door === 'inbox') return row.inboxItemId ? { kind: 'document', inboxItemId: row.inboxItemId } : null
  if (!row.transactionId) return null
  // Listed under Hitta: Saknar underlag's question, where the document comes from.
  if (missing && door === 'screen') return { kind: 'missing', transactionId: row.transactionId }
  return { kind: 'bank', row, door }
}

/** The places the list shows one at a time, as its tabs: its groups in order, then På väg when anything is on its way. */
export function listPlaces(list: NextStepList): NextStepPlace[] {
  const places: NextStepPlace[] = list.groups.map((entry) => entry.group)
  return list.onTheWay.length > 0 ? [...places, 'pa_vag'] : places
}

/**
 * The place the list shows: the one asked for while it still holds rows, else
 * the first that does (the most urgent group; På väg only when nothing waits).
 * Null for an empty list.
 */
export function shownPlace(list: NextStepList, wanted: NextStepPlace | null): NextStepPlace | null {
  const places = listPlaces(list)
  return wanted !== null && places.includes(wanted) ? wanted : (places[0] ?? null)
}

/** Each place with how many wait there, in the list's order: what the menu's rows and the heading count. */
export function placeCounts(list: NextStepList, proposalCount: number): Array<{ place: NextStepPlace; count: number }> {
  return listPlaces(list).map((place) => ({
    place,
    count: place === 'pa_vag' ? list.onTheWay.length : groupCount(place, placeRows(list, place).length, proposalCount),
  }))
}

/** The place after the shown one that still waits for the person (På väg never): the list's "Nästa". */
export function nextPlace(list: NextStepList, shown: NextStepPlace | null): NextStepPlace | null {
  const waiting = list.groups.map((entry) => entry.group)
  const at = shown === null ? -1 : waiting.indexOf(shown as NextStepGroup)
  return waiting[at + 1] ?? (at > 0 ? waiting[0] : null)
}

/** The rows of one place, in the list's order: what the keys step through while it is shown. */
export function placeRows(list: NextStepList, place: NextStepPlace | null): NextStepRow[] {
  if (place === null) return []
  if (place === 'pa_vag') return list.onTheWay
  return list.groups.find((entry) => entry.group === place)?.rows ?? []
}

/** The rows a key steps through, in the list's order: every group, then På väg while it is unfolded. */
export function rowKeys(list: NextStepList, onTheWayOpen: boolean): string[] {
  const keys = list.groups.flatMap((entry) => entry.rows.map((row) => row.key))
  return onTheWayOpen ? [...keys, ...list.onTheWay.map((row) => row.key)] : keys
}

/** Every row of the list by its key, På väg and the rows of every fold included. */
export function rowsByKey(list: NextStepList): ReadonlyMap<string, NextStepRow> {
  const rows = [...list.groups.flatMap((entry) => entry.rows), ...list.onTheWay]
  return new Map([...rows, ...rows.flatMap(foldMembers)].map((row) => [row.key, row]))
}

/**
 * The keys the list steps through and opens, in its order: each row that
 * opens, and in place of a fold its rows while it is unfolded. A fold itself
 * never opens.
 */
export function openableKeys(rows: readonly NextStepRow[], unfolded: ReadonlySet<string>): string[] {
  return rows.flatMap((row) => (row.subject.kind === 'fold' ? (unfolded.has(row.key) ? foldMembers(row).map((m) => m.key) : []) : [row.key]))
}

/** The key of the fold a row was gathered into, or null when it stands on its own. */
export function foldKeyOf(list: NextStepList, rowKey: string): string | null {
  for (const row of list.groups.flatMap((entry) => entry.rows)) {
    if (foldMembers(row).some((member) => member.key === rowKey)) return row.key
  }
  return null
}

export type InboxKeyAction = 'next' | 'previous'

/**
 * The list's keys, the Inkorg focus view's own (lib/inkorg/focus.ts) for a
 * list that runs down the page: J or the down arrow to the next row, K or the
 * up arrow to the one before. Enter is the row's own (each row is a button);
 * an open row takes Inkommande's focus keys (focusKeyAction). Nothing while
 * typing, while a dialog or menu is open, or with a modifier held (Cmd+K is
 * the command palette).
 */
export function inboxKeyAction(input: FocusKeyInput): InboxKeyAction | null {
  if (input.targetIsEditable || input.overlayOpen) return null
  if (input.metaKey || input.ctrlKey || input.altKey) return null
  if (input.key === 'ArrowDown') return 'next'
  if (input.key === 'ArrowUp') return 'previous'
  // The left and right arrows and Esc belong to an open row, not to the list.
  if (input.key === 'ArrowLeft' || input.key === 'ArrowRight') return null
  const action = focusKeyAction(input)
  return action === 'back' ? null : action
}

/** The inbox item a row stands for, when it stands for one: a document, a letter, a bank row with its document found. */
export function rowInboxItemId(row: NextStepRow): string | null {
  const subject = row.subject
  if (subject.kind === 'to_book') return subject.row.inboxItemId
  if (subject.kind === 'reading' || subject.kind === 'task') return subject.inboxItemId
  return null
}

/**
 * The list without the rows of these inbox items: a one-click booking held
 * for its Ångra, a receipt on its way onto its invoice's booking. They leave
 * the list at once, as they leave Inkommande's queue, and come back if the
 * booking does.
 */
export function withoutItems(list: NextStepList, itemIds: ReadonlySet<string>): NextStepList {
  if (itemIds.size === 0) return list
  const kept = (row: NextStepRow) => {
    const id = rowInboxItemId(row)
    return id === null || !itemIds.has(id)
  }
  return {
    groups: list.groups.map((entry) => ({ group: entry.group, rows: entry.rows.filter(kept) })).filter((entry) => entry.rows.length > 0),
    onTheWay: list.onTheWay.filter(kept),
  }
}

/**
 * The way in an inbox item came through, as the source picker lists it: the
 * door (lib/inkorg/items.ts doorOf), or for a connected mailbox the mailbox
 * itself (lib/inkorg/items.ts sourceKeyOf), so a company with several sees
 * each one. Null for an item the list has not read.
 */
export type DoorOfItem = (itemId: string) => SourceKey | null

/** A door, or one connected mailbox by its address ("mailbox:ekonomi@foretaget.example"). */
export type SourceKey = IntakeSourceId | `mailbox:${string}`

/** The door a source key belongs to: a mailbox's is the mailbox door. */
export function doorOfSourceKey(key: SourceKey): IntakeSourceId {
  return key.startsWith('mailbox:') ? 'mailbox' : (key as IntakeSourceId)
}

/** The mailbox address a source key names, or null for a door. */
export function mailboxOfSourceKey(key: SourceKey): string | null {
  return key.startsWith('mailbox:') ? key.slice('mailbox:'.length) : null
}

/**
 * The list with only the rows that came in through one way in (a door:
 * Kivra, an upload; or one connected mailbox), as Inkommande's door views
 * list them: the rows that stand for an inbox item from it. A bank row with
 * nothing found for it, a skattekonto event, a question or a proposal came
 * through none. Null keeps every row.
 */
export function fromSource(list: NextStepList, source: SourceKey | null, doorOfItem: DoorOfItem): NextStepList {
  if (source === null) return list
  const kept = (row: NextStepRow) => {
    const id = rowInboxItemId(row)
    return id !== null && doorOfItem(id) === source
  }
  return {
    groups: list.groups.map((entry) => ({ group: entry.group, rows: entry.rows.filter(kept) })).filter((entry) => entry.rows.length > 0),
    onTheWay: list.onTheWay.filter(kept),
  }
}

/**
 * The ways in the list's rows came through, each with how many rows: the
 * source picker's choices, in the intake order, each connected mailbox on its
 * own (by address) where the doors list the mailbox door.
 */
export function sourcesOf(list: NextStepList, doorOfItem: DoorOfItem): Array<{ source: SourceKey; rows: number }> {
  const counts = new Map<SourceKey, number>()
  for (const row of [...list.groups.flatMap((entry) => entry.rows), ...list.onTheWay]) {
    const id = rowInboxItemId(row)
    const key = id === null ? null : doorOfItem(id)
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const order = (key: SourceKey) => INTAKE_SOURCE_IDS.indexOf(doorOfSourceKey(key))
  return [...counts.keys()]
    .filter((key) => order(key) >= 0)
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((source) => ({ source, rows: counts.get(source) ?? 0 }))
}

/**
 * The inbox item a row may take out of the inbox, several at once, as
 * Inkommande's list lets a person pick them: a document's own row. A bank
 * row is not one, even with its document found: taking the document away
 * would leave the bank row behind, so that is decided on the opened row.
 */
export function removableItemId(row: NextStepRow): string | null {
  return row.subject.kind === 'to_book' && row.subject.row.kind === 'document' ? row.subject.row.inboxItemId : null
}

/** The key of the row an inbox item stands in: its own, or the proposal's that took it in. Null when none does. */
export function rowKeyOfItem(list: NextStepList, itemId: string): string | null {
  const standsIn = (row: NextStepRow) => rowInboxItemId(row) === itemId || row.takenIn.some((taken) => taken.inboxItemId === itemId)
  return [...list.groups.flatMap((entry) => entry.rows), ...list.onTheWay].find(standsIn)?.key ?? null
}

/**
 * How many a group of the list says wait: its rows, and for Godkänn every
 * proposal waiting in Att godkänna, beyond the ones the list read (the queue's
 * own count). The group's heading shows it.
 */
export function groupCount(group: NextStepGroup, rows: number, proposalCount: number): number {
  return group === 'godkann' ? Math.max(rows, proposalCount) : rows
}

/**
 * How many decisions wait in the inbox: the groups' counts as their headings
 * say them, På väg left out. The one number the list and the menu's Inkorg
 * row show.
 */
export function decisionCount(list: NextStepList, proposalCount: number): number {
  return list.groups.reduce((sum, entry) => sum + groupCount(entry.group, entry.rows.length, proposalCount), 0)
}

/** The proposals that would book bank rows (a match to an invoice is confirmed elsewhere, never booked again). */
const BOOKS_BANK_ROWS: ReadonlySet<string> = new Set(['categorize_transaction', 'bulk_book_transactions'])

/**
 * Where a person does a proposal's work themselves instead ("Jag gör det
 * själv"): the editor its affär is decided in, which opens on the same thing
 * the proposal was about. A proposal that would book one bank row: the
 * booking screen on that row, returning to `back`. A proposal that would
 * register a document of the Inkorg: that document in Inkommande, where its
 * invoice form is filled from its reading. Null for any other proposal: it is
 * reviewed in Att godkänna, which has no editor for it.
 */
export function ownWorkHref(
  op: { operation_type: string; params: Record<string, unknown> | null },
  context: { back: string; inkorgV2Enabled: boolean },
): string | null {
  const rows = BOOKS_BANK_ROWS.has(op.operation_type) ? claimedTransactionIds(op.operation_type, op.params) : []
  if (rows.length === 1) return bookingScreenHref({ kind: 'transaction', transactionId: rows[0], account: null }, context.back)
  const item = op.params?.inbox_item_id
  if (typeof item === 'string' && item.length > 0) return inboxItemHref(item, context.inkorgV2Enabled)
  return null
}
