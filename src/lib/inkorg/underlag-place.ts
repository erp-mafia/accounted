import { voucherPageHref } from '@/lib/bookkeeping/voucher-peek'
import { inboxItemHref } from './flag'
import type { EarlierCopy } from './unsaved-arrivals'

/**
 * Where an underlag is now, and the page that shows it there: the one answer
 * to "where did my file go", which the upload's toast (a new file, or one the
 * company already had), Arkiv's upload and the command palette give alike.
 *
 * Pure and client-safe: the reads are ./underlag-place-read.ts.
 *
 *   - voucher: a verifikat holds it, named as the verifikat list names it;
 *   - supplier_invoice: it became a supplier invoice with no verifikat yet;
 *   - booked: booked, with nothing to name (no page leads there);
 *   - inbox: waiting in the Inkorg;
 *   - document: in Dokument, as no underlag to book.
 */
export type UnderlagPlaceKind = 'voucher' | 'supplier_invoice' | 'booked' | 'inbox' | 'document'

export const UNDERLAG_PLACE_KINDS: readonly UnderlagPlaceKind[] = ['voucher', 'supplier_invoice', 'booked', 'inbox', 'document']

export interface UnderlagPlace {
  kind: UnderlagPlaceKind
  /** The verifikat as the list shows it ("A201"), for a voucher place; null otherwise. */
  voucher: string | null
  /** The page that shows it there; null when the company has none (nothing to name, or Dokument while that section is hidden). */
  href: string | null
}

/** What the company's pages are, for the links: read once per request on the server. */
export interface PlaceLinks {
  /** The company's inbox is the new Inkorg page (isInkorgV2Enabled). */
  inkorgV2: boolean
  /** The company sees the Dokument section (isArkivSectionEnabled): its document pages exist. */
  arkivSection: boolean
}

/** A document's own page in Dokument. */
export function documentPageHref(documentId: string): string {
  return `/arkiv/dokument/${documentId}`
}

export function voucherPlace(journalEntryId: string, voucher: string): UnderlagPlace {
  return { kind: 'voucher', voucher, href: voucherPageHref(journalEntryId) }
}

export function inboxPlace(itemId: string, links: PlaceLinks): UnderlagPlace {
  return { kind: 'inbox', voucher: null, href: inboxItemHref(itemId, links.inkorgV2) }
}

export function documentPlace(documentId: string | null, links: PlaceLinks): UnderlagPlace {
  return { kind: 'document', voucher: null, href: documentId && links.arkivSection ? documentPageHref(documentId) : null }
}

/** Where an inbox item stands (its EarlierCopy reading), as a place to send a person. */
export function placeOfEarlierCopy(earlier: EarlierCopy, links: PlaceLinks): UnderlagPlace {
  if (earlier.state === 'booked') {
    if (earlier.journal_entry_id && earlier.voucher) return voucherPlace(earlier.journal_entry_id, earlier.voucher)
    if (earlier.supplier_invoice_id) {
      return { kind: 'supplier_invoice', voucher: null, href: `/supplier-invoices/${earlier.supplier_invoice_id}` }
    }
    return { kind: 'booked', voucher: null, href: null }
  }
  if (earlier.state === 'arkiv') return documentPlace(earlier.document_id, links)
  return inboxPlace(earlier.inbox_item_id, links)
}

/**
 * A place as an answer carried it (the upload route's JSON), or null when it
 * is not one: an older answer without it, or a shape this client does not know.
 */
export function readUnderlagPlace(value: unknown): UnderlagPlace | null {
  if (!value || typeof value !== 'object') return null
  const { kind, voucher, href } = value as Record<string, unknown>
  if (typeof kind !== 'string' || !(UNDERLAG_PLACE_KINDS as readonly string[]).includes(kind)) return null
  return {
    kind: kind as UnderlagPlaceKind,
    voucher: typeof voucher === 'string' && voucher !== '' ? voucher : null,
    // Only a path inside the app: an answer never sends the browser elsewhere.
    href: typeof href === 'string' && href.startsWith('/') && !href.startsWith('//') ? href : null,
  }
}
