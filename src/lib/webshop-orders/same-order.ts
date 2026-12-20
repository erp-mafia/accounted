import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import type { WebshopOrder } from '@/types'
import { webshopOrderBookingStatus } from './booking-status'
import { readReleasedWebshopBookings } from './released-booking'

/**
 * One order from two sources. A shop selling through Kustom Checkout gets
 * each sale on the Orders page twice: from its own feed (WooCommerce,
 * Shopify, Nyehandel, or its own system over the API) and from Kustom's settlement
 * report, each row under its own external id. Booking both doubles the
 * revenue and the VAT. A Kustom row and a shop feed's row are the same order
 * when they carry the same order number in the same company.
 *
 * Such an order books from one source only:
 * - from the source that has posted a row of it (through a verifikat that
 *   stands, a storno releases it; an invoice; or a booked row of the
 *   transactions feed the Orders page replaced), so a sale booked from the
 *   Kustom report keeps its returns there and the shop's rows of it are
 *   refused. A row of the other source marked as booked outside the
 *   integration is then the person's way of clearing the copy, not a second
 *   booking;
 * - with nothing posted, from the source with the first row marked as
 *   booked: the person booked the order by hand from that side, and a later
 *   mark on the other side clears a copy or books a return by hand there;
 * - from neither once both have posted a row of it: it is booked twice
 *   already, and a person corrects that first;
 * - with nothing booked or marked, from the shop's feed, as the Kustom upload
 *   already holds a sale the feed has (its rows carry the order's lines and
 *   customer); from Kustom only when every row the feed holds of it is hidden
 *   or voided, where a person, or the store's Bokförs inte här for the
 *   payment method, said that row is not booked.
 *
 * The rule is read at every booking door (assertOrderBookable: the single
 * dialog, bulk, the day booking, v1 and MCP; Skapa faktura) and at the Kustom
 * upload, which holds a sale the rule gives to the shop. Each door that posts
 * reads it again once its own row is claimed or linked, before anything is
 * committed: a row of the other source posted in between, or at the same
 * moment, makes it let go, so two at once can both lose but never both win.
 */

/** The shop feeds a Kustom Checkout sale can also arrive through. */
export const KUSTOM_SHOP_FEEDS: readonly string[] = ['woocommerce', 'shopify', 'nyehandel', 'api']

export type SameOrderSource = 'kustom' | 'shop'

const PLATFORMS_OF: Record<SameOrderSource, readonly string[]> = { kustom: ['kustom'], shop: KUSTOM_SHOP_FEEDS }
const OTHER_SOURCE: Record<SameOrderSource, SameOrderSource> = { kustom: 'shop', shop: 'kustom' }

/** The source a row of `platform` belongs to, or null for a platform no other source repeats (Zettle). */
export function sameOrderSourceOf(platform: string): SameOrderSource | null {
  if (platform === 'kustom') return 'kustom'
  return KUSTOM_SHOP_FEEDS.includes(platform) ? 'shop' : null
}

/** What the rule reads of one row of the order. */
export interface SameOrderRow {
  source: SameOrderSource
  /** Posted: a verifikat that stands, an invoice, or a booked row of the transactions feed. */
  posted: boolean
  /** When the row was marked as booked outside the integration (ISO time), or null. A voided row is closed, not marked. */
  markedAt: string | null
  /** Hidden or voided: a person, or the store's Bokförs inte här, said the row is not booked. */
  closed: boolean
}

/** Why a row of the source does not book: the structured-error code the doors answer with. */
export type SameOrderRefusal =
  | 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE'
  | 'WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES'
  | 'WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED'

/** The earliest mark among the rows (ISO times compare as strings), or null. */
function firstMark(rows: readonly SameOrderRow[]): string | null {
  return rows.reduce<string | null>((first, row) => (row.markedAt !== null && (first === null || row.markedAt < first) ? row.markedAt : first), null)
}

/** Whether a row of `source` may book, given every row of its order number from both sources. Pure. */
export function sameOrderRefusal(source: SameOrderSource, rows: readonly SameOrderRow[]): SameOrderRefusal | null {
  const own = rows.filter((row) => row.source === source)
  const other = rows.filter((row) => row.source !== source)
  if (other.length === 0) return null
  // A posted row outranks a mark.
  const otherPosted = other.some((row) => row.posted)
  const ownPosted = own.some((row) => row.posted)
  if (otherPosted) return ownPosted ? 'WEBSHOP_ORDER_BOOKED_FROM_BOTH_SOURCES' : 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE'
  if (ownPosted) return null
  // Where nothing is posted, a mark decides: the side marked first booked the
  // order by hand, and a later mark on the other side clears a copy or books
  // a return there by hand, not the sale again. The same moment goes to the
  // shop.
  const otherMark = firstMark(other)
  const ownMark = firstMark(own)
  if (otherMark !== null || ownMark !== null) {
    const otherFirst = ownMark === null || (otherMark !== null && (otherMark < ownMark || (otherMark === ownMark && source === 'kustom')))
    return otherFirst ? 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE' : null
  }
  if (source === 'shop' || other.every((row) => row.closed)) return null
  return 'WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED'
}

type StoredRow = Pick<
  WebshopOrder,
  | 'id'
  | 'platform'
  | 'order_number'
  | 'row_type'
  | 'status'
  | 'is_paid'
  | 'journal_entry_id'
  | 'manually_booked_at'
  | 'manually_voided'
  | 'invoice_id'
  | 'hidden_at'
  | 'legacy_transaction_id'
>

const STORED_COLUMNS =
  'id, platform, order_number, row_type, status, is_paid, journal_entry_id, manually_booked_at, manually_voided, invoice_id, hidden_at, legacy_transaction_id'

/** The company's rows of `source` with one of the order numbers. Throws when a read fails. */
async function readSourceRows(
  supabase: SupabaseClient,
  companyId: string,
  source: SameOrderSource,
  orderNumbers: readonly string[],
): Promise<StoredRow[]> {
  const rows: StoredRow[] = []
  for (const numbers of chunk([...orderNumbers], ID_READ_CHUNK)) {
    const page = await fetchAllRows<StoredRow>(({ from, to }) =>
      supabase
        .from('webshop_orders')
        .select(STORED_COLUMNS)
        .eq('company_id', companyId)
        .in('platform', [...PLATFORMS_OF[source]])
        .in('order_number', numbers)
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: StoredRow[] | null; error: { message: string } | null }>,
    )
    // Each row by its own platform, whatever the read was asked for.
    rows.push(...page.filter((row) => sameOrderSourceOf(row.platform) === source && numbers.includes(row.order_number)))
  }
  return rows
}

/**
 * The rows' transactions-feed rows (the inbox before the Orders page) that are
 * booked: such a row booked the order there. An open or ignored one did not.
 * Throws when the read fails.
 */
async function readBookedLegacyTransactions(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly StoredRow[],
): Promise<Set<string>> {
  const ids = Array.from(new Set(rows.map((row) => row.legacy_transaction_id).filter((id): id is string => id !== null)))
  const booked = new Set<string>()
  for (const part of chunk(ids, ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('transactions')
      .select('id, journal_entry_id')
      .eq('company_id', companyId)
      .in('id', part)
    if (error) throw dbError(error, 'webshop order: transactions feed row')
    for (const txn of (data ?? []) as Array<{ id: string; journal_entry_id: string | null }>) {
      if (txn.journal_entry_id) booked.add(txn.id)
    }
  }
  return booked
}

/**
 * Why rows of `source` with these order numbers do not book, by order number
 * (sameOrderRefusal); a number they may book under is absent. The other
 * source is read first, so a company that sells through one source only pays
 * one read. Throws when a read fails: a guess books the order twice or never.
 */
export async function readSameOrderRefusals(
  supabase: SupabaseClient,
  companyId: string,
  source: SameOrderSource,
  orderNumbers: readonly string[],
): Promise<Map<string, SameOrderRefusal>> {
  const refusals = new Map<string, SameOrderRefusal>()
  const numbers = Array.from(new Set(orderNumbers.filter((number) => number !== '')))
  if (numbers.length === 0) return refusals

  const other = await readSourceRows(supabase, companyId, OTHER_SOURCE[source], numbers)
  if (other.length === 0) return refusals
  const shared = Array.from(new Set(other.map((row) => row.order_number)))
  const rows = [...other, ...(await readSourceRows(supabase, companyId, source, shared))]
  const released = await readReleasedWebshopBookings(
    supabase,
    companyId,
    rows.map((row) => row.journal_entry_id),
  )
  const legacyBooked = await readBookedLegacyTransactions(supabase, companyId, rows)

  const byNumber = new Map<string, SameOrderRow[]>()
  for (const row of rows) {
    const status = webshopOrderBookingStatus(row, {
      released: row.journal_entry_id !== null && released.has(row.journal_entry_id),
    })
    // Posted is read from every link, never from the status chip alone,
    // which shows a void or a hide before an invoice or the transactions
    // feed: a hidden or voided row that is posted still books the order.
    const posted =
      status === 'booked' ||
      row.invoice_id !== null ||
      (row.legacy_transaction_id !== null && legacyBooked.has(row.legacy_transaction_id))
    const read: SameOrderRow = {
      source: sameOrderSourceOf(row.platform) as SameOrderSource,
      posted,
      markedAt: !posted && status === 'marked_booked' ? row.manually_booked_at : null,
      closed: !posted && (status === 'hidden' || status === 'voided'),
    }
    byNumber.set(row.order_number, [...(byNumber.get(row.order_number) ?? []), read])
  }
  for (const number of shared) {
    const refusal = sameOrderRefusal(source, byNumber.get(number) ?? [])
    if (refusal) refusals.set(number, refusal)
  }
  return refusals
}

/**
 * Why this one row does not book, or null when it may (readSameOrderRefusals
 * for its order number). Throws when a read fails.
 */
export async function sameOrderRefusalOf(
  supabase: SupabaseClient,
  companyId: string,
  order: Pick<WebshopOrder, 'platform' | 'order_number'>,
): Promise<SameOrderRefusal | null> {
  const source = sameOrderSourceOf(order.platform)
  if (!source || !order.order_number) return null
  const refusals = await readSameOrderRefusals(supabase, companyId, source, [order.order_number])
  return refusals.get(order.order_number) ?? null
}
