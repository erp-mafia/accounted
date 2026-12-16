import type { SupabaseClient } from '@supabase/supabase-js'
import { PAYMENT_FEEDS_BOOKED_MAX } from '@accounted/connect-contract'
import { markPaymentFeedBooked, type PaymentFeedsConnectDeps } from './connect-client'
import { PAYMENT_FEED_IMPORT_SOURCE, paymentFeedTransactionExternalId } from './mapping'

/**
 * Tells a provider that takes booked marks which of its rows are booked here,
 * so the list it shows the company of what is left to book agrees with the
 * ledger. A mark says a verifikat exists, nothing about it.
 *
 * The rows are walked in the order they were last changed. A row booked after
 * the walk passed it has changed again and is met later; naming one twice
 * changes nothing at the provider. A row whose booking is undone later keeps
 * its mark there.
 */

/** payment_feed_connections.cursors.booked. */
export interface BookedCursor {
  /** updated_at and id of the last row named. */
  at: string
  id: string
  /** The provider's ids it could not mark yet: named again on the next run. */
  waiting: string[]
}

/** Rows named in one call: room is left for the ones that waited. */
const ROWS_PER_CALL = PAYMENT_FEEDS_BOOKED_MAX / 2

const UUID_RE = /^[0-9a-f-]{36}$/i
/** A timestamp as the database writes it: it goes into a filter as it stands. */
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/

/** The stored cursor; anything that does not read as one is as if nothing was named. */
export function resolveBookedCursor(stored: unknown): BookedCursor | null {
  if (typeof stored !== 'object' || stored === null) return null
  const { at, id, waiting } = stored as Record<string, unknown>
  if (typeof at !== 'string' || !TIMESTAMP_RE.test(at) || typeof id !== 'string' || !UUID_RE.test(id)) return null
  return {
    at,
    id,
    waiting: Array.isArray(waiting) ? waiting.filter((entry): entry is string => typeof entry === 'string' && entry !== '').slice(0, ROWS_PER_CALL) : [],
  }
}

interface BookedRow {
  id: string
  external_id: string | null
  provider_transaction_id: string | null
  updated_at: string
}

export async function markBookedRows(
  admin: SupabaseClient,
  connection: { company_id: string; provider: string; merchant_ref: string },
  handle: string,
  options: {
    cursors: { booked: BookedCursor | null }
    connect?: PaymentFeedsConnectDeps
    /** False once the run has no budget left for another call. */
    mayCall: () => boolean
    save: () => Promise<void>
  },
): Promise<void> {
  const { cursors } = options
  // Only this connection's own rows: the key's head names the provider and the merchant.
  const head = paymentFeedTransactionExternalId(connection.provider, connection.merchant_ref, '', '').slice(0, -1)
  let first = true
  for (;;) {
    const from = cursors.booked
    let query = admin
      .from('transactions')
      .select('id, external_id, provider_transaction_id, updated_at')
      .eq('company_id', connection.company_id)
      .eq('import_source', PAYMENT_FEED_IMPORT_SOURCE)
      .not('journal_entry_id', 'is', null)
    if (from) query = query.or(`updated_at.gt.${from.at},and(updated_at.eq.${from.at},id.gt.${from.id})`)
    const { data, error } = await query.order('updated_at', { ascending: true }).order('id', { ascending: true }).limit(ROWS_PER_CALL)
    if (error) throw new Error(`booked payment feed rows read failed: ${error.message}`)
    const rows = (data ?? []) as BookedRow[]
    const own = rows.flatMap((row) => (row.external_id?.startsWith(head) && row.provider_transaction_id ? [row.provider_transaction_id] : []))
    // What waited is asked again once a run, not once a page.
    const ids = [...new Set([...(first ? (from?.waiting ?? []) : []), ...own])]
    const stillWaiting = first ? [] : (from?.waiting ?? [])
    first = false
    let waiting = stillWaiting
    if (ids.length > 0) {
      if (!options.mayCall()) return
      const answer = await markPaymentFeedBooked(connection.company_id, handle, ids, options.connect)
      waiting = [...new Set([...stillWaiting, ...answer.waiting])].slice(0, ROWS_PER_CALL)
    }
    const last = rows[rows.length - 1]
    if (last) cursors.booked = { at: last.updated_at, id: last.id, waiting }
    else if (from) cursors.booked = { ...from, waiting }
    if (ids.length > 0 || last) await options.save()
    if (rows.length < ROWS_PER_CALL) return
  }
}
