/**
 * The inflow sorter's decision as it is stored on an inbox item, and as the
 * lists read it (lib/intake/sorter.ts decides it; lib/operations/inbox-sort.ts
 * writes it). Kept apart from the sorter, with no import that runs, because
 * client lists read it: Inkommande, Att göra, Gjort and the counts, and
 * through them pages that never sort anything.
 *
 * The columns are on a row only for a company the inflow_sorter switch is on
 * for; without them every reading here answers as if nothing was sorted, so
 * the lists read as before.
 */
import type { SortReason } from './sorter'

/**
 * The sorter's columns as a select fragment (invoice_inbox_items,
 * 20261217160100): read beside an item's own only where the switch is on, so
 * a company switched off reads nothing new. tests/schema/schema-guard.ts
 * reads it as a fragment.
 */
export const INBOX_ITEM_SORTED_PLACE = 'sorted_as, sort_reason, sort_confidence, sorted_at, concerns_supplier_invoice_id, handled_at, handled_by'

export interface SortedItemFields {
  sorted_as?: string | null
  sort_reason?: string | null
  sorted_at?: string | null
  concerns_supplier_invoice_id?: string | null
  handled_at?: string | null
}

/**
 * A person's own place for an item, as it is stored: back in Inkommande by
 * Ångra on a link or Lägg i Inkommande on a task (returnToInbox), or put back
 * from Senast borttagna (restoreInboxItem). The four decision columns are
 * written together, as the table's check asks.
 */
export function returnedByAPerson() {
  return {
    sorted_as: 'inkommande',
    sort_reason: 'person_returned',
    sort_confidence: 'exact',
    sorted_at: new Date().toISOString(),
  } as const
}

/** A person decided the item's place (put it back, or marked its task Klar): the sorter neither takes it out nor sorts it. */
export function placedByAPerson(item: SortedItemFields): boolean {
  return !!item.handled_at || item.sort_reason === 'person_returned'
}

/** The reasons a reminder or a copy is linked by: the links that take an item out of the to-do lists. */
export const LINK_BY_ITSELF_REASONS: ReadonlySet<SortReason> = new Set<SortReason>([
  'reminder_invoice_number',
  'reminder_same_document',
  'copy_invoice_number',
  'copy_same_document',
])

/** A reminder or a copy linked to the supplier invoice it is of: nothing waits on it, Gjort shows it with Ångra. */
export function linkedBySorter(item: SortedItemFields): boolean {
  return item.sorted_as === 'link_invoice' && !!item.concerns_supplier_invoice_id && LINK_BY_ITSELF_REASONS.has(item.sort_reason as SortReason)
}

/** A credit note linked to the invoice its billing reference names: it waits in Bokför, to be credited. */
export function creditLinked(item: SortedItemFields): boolean {
  return item.sorted_as === 'link_invoice' && !!item.concerns_supplier_invoice_id && item.sort_reason === 'credit_billing_reference'
}

/** A task: listed under Hantera in Att göra until a person marks it Klar, never in Inkommande. */
export function isSortedTask(item: SortedItemFields): boolean {
  return item.sorted_as === 'task'
}

/** A task still to handle. */
export function openTask(item: SortedItemFields): boolean {
  return isSortedTask(item) && !item.handled_at
}

/** Out of the inbox's queues by the sorter's decision: a reminder or a copy it linked, and every task. */
export function sortedOutOfInbox(item: SortedItemFields): boolean {
  return linkedBySorter(item) || isSortedTask(item)
}
