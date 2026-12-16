import type { SupabaseClient } from '@supabase/supabase-js'
import { PAYMENT_FEEDS_BOOKED_MAX } from '@accounted/connect-contract'
import type { Logger } from '@/lib/logger'
import { markPaymentFeedBooked, type PaymentFeedsConnectDeps } from './connect-client'
import { PAYMENT_FEED_IMPORT_SOURCE, paymentFeedTransactionExternalId } from './mapping'

/**
 * Tells a provider that takes booked marks which of its rows are booked here,
 * so the list it shows the company of what is left to book agrees with the
 * ledger. A mark says a verifikat exists, nothing about it.
 *
 * The rows are walked in the order they were last changed, from a little
 * before where the last walk ended, since a row booked in a transaction that
 * commits late carries an earlier time. A row booked after the walk passed it
 * has changed again and is met later; naming one twice changes nothing at the
 * provider. A row whose booking is undone later keeps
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

/** Rows booked in a transaction that commits late carry an earlier updated_at: every run reads this far back again. Naming a row twice changes nothing. */
const LATE_COMMIT_OVERLAP_MS = 10 * 60 * 1000

const ROW_COLUMNS = 'id, external_id, provider_transaction_id, updated_at'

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
    /** The cash accounts the connection's balances land on: its rows are on these and no others. */
    cashAccountIds: readonly string[]
    connect?: PaymentFeedsConnectDeps
    /** False once the run has no budget left for another call. */
    mayCall: () => boolean
    save: () => Promise<void>
    log?: Logger
  },
): Promise<void> {
  const { cursors } = options
  if (options.cashAccountIds.length === 0) return
  // Only this connection's own rows: on its cash accounts, under its provider and merchant.
  const head = paymentFeedTransactionExternalId(connection.provider, connection.merchant_ref, '', '').slice(0, -1)
  const booked = () =>
    admin
      .from('transactions')
      .select(ROW_COLUMNS)
      .eq('company_id', connection.company_id)
      .eq('import_source', PAYMENT_FEED_IMPORT_SOURCE)
      .in('cash_account_id', [...options.cashAccountIds])
      .not('journal_entry_id', 'is', null)
  const ownIds = (rows: BookedRow[]) => rows.flatMap((row) => (row.external_id?.startsWith(head) && row.provider_transaction_id ? [row.provider_transaction_id] : []))

  // What waited is asked again once a run, and only while it is still booked here.
  let retry: string[] = []
  const waited = cursors.booked?.waiting ?? []
  if (waited.length > 0) {
    const { data, error } = await booked().in('provider_transaction_id', waited)
    if (error) throw new Error(`booked payment feed rows read failed: ${error.message}`)
    retry = ownIds((data ?? []) as BookedRow[])
  }

  const start = cursors.booked ? new Date(Date.parse(cursors.booked.at) - LATE_COMMIT_OVERLAP_MS).toISOString() : null
  let after: { at: string; id: string } | null = null
  let first = true
  for (;;) {
    let query = booked()
    if (after) query = query.or(`updated_at.gt.${after.at},and(updated_at.eq.${after.at},id.gt.${after.id})`)
    else if (start) query = query.gte('updated_at', start)
    const { data, error } = await query.order('updated_at', { ascending: true }).order('id', { ascending: true }).limit(ROWS_PER_CALL)
    if (error) throw new Error(`booked payment feed rows read failed: ${error.message}`)
    const rows = (data ?? []) as BookedRow[]
    const ids = [...new Set([...(first ? retry : []), ...ownIds(rows)])]
    const stillWaiting = first ? [] : (cursors.booked?.waiting ?? [])
    first = false
    let waiting = stillWaiting
    if (ids.length > 0) {
      if (!options.mayCall()) return
      const answer = await markPaymentFeedBooked(connection.company_id, handle, ids, options.connect)
      const all = [...new Set([...stillWaiting, ...answer.waiting])]
      if (all.length > ROWS_PER_CALL) {
        options.log?.warn('payment feed booked marks waiting past the limit are not asked again', { dropped: all.length - ROWS_PER_CALL })
      }
      waiting = all.slice(0, ROWS_PER_CALL)
    }
    const last = rows[rows.length - 1]
    if (last) {
      after = { at: last.updated_at, id: last.id }
      // Never moved back: the overlap reads rows the cursor has already passed.
      const ahead = !cursors.booked || last.updated_at > cursors.booked.at || (last.updated_at === cursors.booked.at && last.id > cursors.booked.id)
      cursors.booked = ahead ? { at: last.updated_at, id: last.id, waiting } : { ...cursors.booked!, waiting }
    } else if (cursors.booked) cursors.booked = { ...cursors.booked, waiting }
    if (ids.length > 0 || last) await options.save()
    if (rows.length < ROWS_PER_CALL) return
  }
}
