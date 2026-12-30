/**
 * Inbox items that read as one supplier invoice: the same supplier and the
 * same invoice number, and no invoice date that says otherwise.
 *
 * A paper invoice photographed a page at a time arrives as one item per page.
 * Each page is read with the invoice's supplier and number, but the total only
 * on the page that prints it, so the inbox showed two independent invoices:
 * one could be registered with half its content, or both booked (agent
 * feedback 2026-11-06). A supplier's copy or reminder of an invoice already in
 * the inbox is the same invoice too. It is registered or booked once; the
 * other items are its extra pages or copies, an underlag of that booking.
 *
 * Read-time only: nothing is merged, moved or deleted. Each item still open in
 * such a group names the others, and the one of them already registered or
 * booked when there is exactly one, so the list and the agent tools say so
 * before a second booking. An item handled already names nothing. An item
 * whose purchase is booked through its other half (its receipt, by the pair
 * rule) counts as handled for the others: the invoice it reads as is paid
 * and in the books, so a copy of it is never asked to be paid again.
 *
 * The reading decides, never the declared kind: a photo uploaded as a receipt
 * that reads as a supplier invoice is one. An invoice and its receipt are one
 * purchase by the pair rule (./pairs.ts), not by this one: a receipt never
 * joins a group here. Credit notes never do either. A group whose read dates
 * disagree is left alone: a number a supplier reuses is no proof.
 *
 * Pure: no client, no I/O, no React.
 */
import { itemStage, type StageFields } from '@/lib/documents/inbox-item-state'
import { readsAsSameInvoice, supplierInvoiceReadingKey } from '@/lib/documents/same-invoice-reading'

/** The item columns the rule reads: a wire row, or the table row a server door reads. */
export type SameInvoiceItem = StageFields & {
  id: string
  created_at?: string | null
  extracted_data?: unknown
}

/** What an open item's row says about the others read as the same invoice. */
export interface SameInvoice {
  /** The other items read as this invoice, oldest first. */
  item_ids: string[]
  /** The one of them registered as a supplier invoice or booked, when exactly one is. */
  handled_item_id: string | null
  /** The number of the verifikat that one is booked on, where a list read it (lib/operations/booked-item-vouchers.ts). */
  handled_voucher?: string
}

/** Supplier and invoice number as one key for an item (lib/documents/same-invoice-reading.ts). */
function invoiceKey(item: SameInvoiceItem): { key: string; date: string | null } | null {
  return supplierInvoiceReadingKey(item.extracted_data)
}

/** True when two readings are one supplier invoice by this rule (lib/documents/same-invoice-reading.ts). */
export { readsAsSameInvoice }

/** Still waiting in the inbox: the items a person or an agent is about to act on. */
function open(item: SameInvoiceItem): boolean {
  if (item.routed_to_arkiv_at) return false
  return itemStage(item) !== 'booked'
}

/**
 * The same-invoice groups among `items`, by open item id. Items in no group,
 * and items handled already, are absent.
 */
export function sameInvoiceItems(
  items: readonly SameInvoiceItem[],
  options: {
    /** The item's purchase is booked through its other half (./pairs.ts, a booked_companion). */
    bookedPurchase?: (itemId: string) => boolean
  } = {},
): Map<string, SameInvoice> {
  const bookedPurchase = options.bookedPurchase ?? (() => false)
  const groups = new Map<string, Array<{ item: SameInvoiceItem; date: string | null }>>()
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item.id) || item.routed_to_arkiv_at) continue
    seen.add(item.id)
    const read = invoiceKey(item)
    if (!read) continue
    groups.set(read.key, [...(groups.get(read.key) ?? []), { item, date: read.date }])
  }

  const out = new Map<string, SameInvoice>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    if (new Set(group.flatMap((g) => (g.date ? [g.date] : []))).size > 1) continue
    const ordered = [...group].sort(
      (a, b) => String(a.item.created_at ?? '').localeCompare(String(b.item.created_at ?? '')) || a.item.id.localeCompare(b.item.id),
    )
    const handled = ordered.filter((g) => !open(g.item) || bookedPurchase(g.item.id))
    for (const { item } of ordered) {
      if (!open(item)) continue
      const handledOthers = handled.filter((g) => g.item.id !== item.id)
      out.set(item.id, {
        item_ids: ordered.filter((g) => g.item.id !== item.id).map((g) => g.item.id),
        handled_item_id: handledOthers.length === 1 ? handledOthers[0]!.item.id : null,
      })
    }
  }
  return out
}
