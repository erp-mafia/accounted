/**
 * Inkorg, the decision inbox of the Att göra area (behind
 * ATT_GORA_LIST_COMPANY_IDS, lib/env/att-gora-list-switch.ts): the one list
 * of what needs the person (lib/worklist/next-step-list.ts), worked down like
 * a mail inbox. A row opens beside the list, in the pane of its kind, where it
 * is decided through the doors its own page uses; a row that is handled
 * leaves the list and the next one opens.
 *
 * This file holds which pane a row opens in, the order the keys step
 * through and what a key does; the address is decision-inbox-address.ts.
 * Pure: no client, no I/O, no React.
 */
import { toBookRowDoor, type ToBookDoor, type ToBookRow } from '@/lib/bookkeeping/to-book'
import { focusKeyAction, type FocusKeyInput } from '@/lib/inkorg/focus'
import type { NextStepList, NextStepRow } from './next-step-list'

/**
 * The pane a row opens in, with what the pane reads. Each is the decision the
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
 *   - question: the question list's answers (Frågor);
 *   - proposal: Att godkänna's review of one proposal;
 *   - task: a letter the inflow sorter made a task, until Klar.
 */
export type DecisionPane =
  | { kind: 'document'; inboxItemId: string }
  | { kind: 'missing'; transactionId: string }
  | { kind: 'bank'; row: ToBookRow; door: Exclude<ToBookDoor, 'inbox' | 'skattekonto'> }
  | { kind: 'skattekonto'; skattekontoId: string }
  | { kind: 'supplier_invoice'; supplierInvoiceId: string; bookedVerifikat: { journalEntryId: string; voucher: string } | null }
  | { kind: 'question'; questionId: string }
  | { kind: 'proposal'; operationId: string }
  | { kind: 'task'; inboxItemId: string; documentId: string | null }

/** The pane a row opens in; null for a row with nothing to open (never one the list makes). */
export function paneOf(row: NextStepRow): DecisionPane | null {
  const subject = row.subject
  switch (subject.kind) {
    case 'reading':
      return { kind: 'document', inboxItemId: subject.inboxItemId }
    case 'task':
      return { kind: 'task', inboxItemId: subject.inboxItemId, documentId: subject.documentId }
    case 'supplier_invoice':
      return { kind: 'supplier_invoice', supplierInvoiceId: subject.supplierInvoiceId, bookedVerifikat: subject.bookedVerifikat ?? null }
    case 'question':
      return { kind: 'question', questionId: subject.questionId }
    case 'proposal':
      return { kind: 'proposal', operationId: subject.operationId }
    case 'to_book':
      return toBookPane(subject.row, row.place === 'hitta')
  }
}

function toBookPane(row: ToBookRow, missing: boolean): DecisionPane | null {
  const door = toBookRowDoor(row)
  if (door === 'skattekonto') return row.skattekontoId ? { kind: 'skattekonto', skattekontoId: row.skattekontoId } : null
  if (door === 'inbox') return row.inboxItemId ? { kind: 'document', inboxItemId: row.inboxItemId } : null
  if (!row.transactionId) return null
  // Listed under Hitta: Saknar underlag's question, where the document comes from.
  if (missing && door === 'screen') return { kind: 'missing', transactionId: row.transactionId }
  return { kind: 'bank', row, door }
}

/** The rows a key steps through, in the list's order: every group, then På väg while it is unfolded. */
export function rowKeys(list: NextStepList, onTheWayOpen: boolean): string[] {
  const keys = list.groups.flatMap((entry) => entry.rows.map((row) => row.key))
  return onTheWayOpen ? [...keys, ...list.onTheWay.map((row) => row.key)] : keys
}

/** Every row of the list by its key, På väg included. */
export function rowsByKey(list: NextStepList): ReadonlyMap<string, NextStepRow> {
  return new Map([...list.groups.flatMap((entry) => entry.rows), ...list.onTheWay].map((row) => [row.key, row]))
}

export type InboxKeyAction = 'next' | 'previous' | 'close'

/**
 * The inbox's keys, the Inkorg focus view's own (lib/inkorg/focus.ts) for a
 * list that runs down the page: J or the down arrow for the next row, K or
 * the up arrow for the one before, Esc to close the open row. Enter is the
 * row's own: each row is a button. Nothing while typing, while a dialog or
 * menu is open, or with a modifier held (Cmd+K is the command palette).
 */
export function inboxKeyAction(input: FocusKeyInput): InboxKeyAction | null {
  if (input.targetIsEditable || input.overlayOpen) return null
  if (input.metaKey || input.ctrlKey || input.altKey) return null
  if (input.key === 'ArrowDown') return 'next'
  if (input.key === 'ArrowUp') return 'previous'
  // The left and right arrows are the panes' own (a document's pages, a field's caret).
  if (input.key === 'ArrowLeft' || input.key === 'ArrowRight') return null
  const action = focusKeyAction(input)
  return action === 'back' ? 'close' : action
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

/** The key of the row an inbox item stands in, or null when none does. */
export function rowKeyOfItem(list: NextStepList, itemId: string): string | null {
  for (const row of [...list.groups.flatMap((entry) => entry.rows), ...list.onTheWay]) {
    if (rowInboxItemId(row) === itemId) return row.key
  }
  return null
}
