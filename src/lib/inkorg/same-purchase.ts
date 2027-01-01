/**
 * Inbox items that read as one purchase (lib/documents/same-purchase-reading.ts
 * holds the rule): the same receipt or invoice that reached the company twice.
 *
 * An open item that reads as a purchase already booked or registered is a
 * copy of it: it is never asked who paid, never matched to a payment and
 * never booked again (lib/inkorg/decision.ts same_purchase_booked). An open
 * item that reads as an older one still open is that one's copy: the older
 * one is the purchase, this one goes (same_purchase_open), on a number, a
 * subject or a minute only, never on a date alone, and never for a half of an invoice and
 * its receipt from one mail (./pairs.ts makes those one purchase already).
 *
 * Read-time only: nothing is merged, moved or deleted here. Where the inflow
 * sorter runs, a copy is taken out as it is read (lib/operations/inbox-copy.ts);
 * this is what the list says about the copies still standing, for every company.
 *
 * Pure: no client, no I/O, no React.
 */
import { itemStage, type StageFields } from '@/lib/documents/inbox-item-state'
import {
  PURCHASE_BASIS_RANK,
  purchaseAmountKey,
  purchaseFingerprint,
  samePurchaseBasis,
  SURE_PURCHASE_BASES,
  type PurchaseFingerprint,
  type SamePurchaseBasis,
} from '@/lib/documents/same-purchase-reading'

/** The item columns the rule reads: a wire row, or the table row a server door reads. */
export type SamePurchaseItem = StageFields & {
  id: string
  created_at?: string | null
  extracted_data?: unknown
  kind_hint?: string | null
  email_subject?: string | null
  resend_email_id?: string | null
}

/** What an open item's row says about the purchase it is a copy of. */
export interface SamePurchase {
  /** The item this one is a copy of. */
  item_id: string
  /** That item is booked or registered (true), or still open in the Inkorg and older (false). */
  booked: boolean
  /** What made them one purchase. */
  basis: SamePurchaseBasis
  /** The number of the verifikat that books it, where a list read it (lib/operations/booked-item-vouchers.ts). */
  voucher?: string
}

/** Booked, registered or routed away: nothing in the Inkorg waits on it. */
function handled(item: SamePurchaseItem): boolean {
  return itemStage(item) === 'booked'
}

/** Older first: created_at, then id, so two reads of one list pick the same original. */
function older(a: SamePurchaseItem, b: SamePurchaseItem): number {
  return String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || a.id.localeCompare(b.id)
}

/**
 * The copies among `items`, by open item id: the purchase each is a copy of.
 * Items that are no copy, items handled already and items routed to Arkiv are
 * absent. `paired` says an item is a half of an invoice and its receipt
 * (./pairs.ts): such a half is never another open item's copy, nor has one.
 */
export function samePurchaseItems(
  items: readonly SamePurchaseItem[],
  options: { paired?: (itemId: string) => boolean } = {},
): Map<string, SamePurchase> {
  const paired = options.paired ?? (() => false)
  const buckets = new Map<string, Array<{ item: SamePurchaseItem; print: PurchaseFingerprint }>>()
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item.id) || item.routed_to_arkiv_at) continue
    seen.add(item.id)
    const print = purchaseFingerprint(item)
    if (!print) continue
    const key = purchaseAmountKey(print)
    buckets.set(key, [...(buckets.get(key) ?? []), { item, print }])
  }

  const out = new Map<string, SamePurchase>()
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue
    for (const { item, print } of bucket) {
      if (handled(item)) continue
      let booked: { other: SamePurchaseItem; basis: SamePurchaseBasis } | null = null
      let earlier: { other: SamePurchaseItem; basis: SamePurchaseBasis } | null = null
      for (const candidate of bucket) {
        const other = candidate.item
        if (other.id === item.id) continue
        const basis = samePurchaseBasis(print, candidate.print)
        if (!basis) continue
        if (handled(other)) {
          const better =
            !booked || PURCHASE_BASIS_RANK[basis] < PURCHASE_BASIS_RANK[booked.basis] || (PURCHASE_BASIS_RANK[basis] === PURCHASE_BASIS_RANK[booked.basis] && older(other, booked.other) < 0)
          if (better) booked = { other, basis }
          continue
        }
        // An older open item, read as the same kind on a sure proof, neither a half of a pair.
        if (!SURE_PURCHASE_BASES.has(basis) || candidate.print.kind !== print.kind) continue
        if (paired(item.id) || paired(other.id) || older(other, item) >= 0) continue
        if (!earlier || older(other, earlier.other) < 0) earlier = { other, basis }
      }
      if (booked) out.set(item.id, { item_id: booked.other.id, booked: true, basis: booked.basis })
      else if (earlier) out.set(item.id, { item_id: earlier.other.id, booked: false, basis: earlier.basis })
    }
  }
  return out
}
