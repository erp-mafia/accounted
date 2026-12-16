/**
 * The date-ahead question (lib/bookkeeping/voucher-dated-ahead.ts) before
 * bank rows are booked without typed lines: one row by category
 * (POST /api/transactions/{id}/categorize) and a new samlingsverifikat of
 * rows (POST /api/transactions/bulk-book). Both post on the rows' own date,
 * which the confirm-before-posting guard of a typed verifikat never sees, so
 * the dashboard's door reads it here and asks the person through the guard's
 * answer (confirmVoucherWarnings). A row from a bank feed is dated by the
 * bank; a row typed in or imported from a file can carry a typo.
 *
 * Staged over MCP the same booking carries the warning as a note on its
 * proposal, and the approval is the click past it. The v1 doors do not ask:
 * an integration books with no person there to confirm (personAdvice in
 * lib/bookkeeping/voucher-warnings-guard.ts).
 *
 * A check that cannot be made is null, logged: it never stops a booking.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { voucherDatedAheadWarning } from '@/lib/bookkeeping/voucher-dated-ahead'
import type { OperationContext } from '@/lib/operations/types'
import { assertTransactionBookable } from './is-booked'
import type { BulkBookInput } from './bulk-book'

/**
 * The warning before one bank row is booked by category, or null: the row is
 * not dated after today, or a posted verifikat already books it (its flags
 * are updated, or the booking is refused, and nothing new is dated). The
 * booked check is read only for a row dated ahead.
 */
export async function categorizeDatedAheadWarning(
  supabase: SupabaseClient,
  companyId: string,
  transactionId: string,
  log: Logger,
): Promise<VoucherWarning | null> {
  try {
    const { data, error } = await supabase
      .from('transactions')
      .select('id, date, journal_entry_id')
      .eq('id', transactionId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) throw new Error(error.message)
    const row = data as { id: string; date?: unknown; journal_entry_id: string | null } | null
    if (!row || typeof row.date !== 'string') return null
    const warning = voucherDatedAheadWarning(row.date)
    if (!warning) return null
    return (await assertTransactionBookable(supabase, companyId, row)).ok ? warning : null
  } catch (err) {
    log.warn('date-ahead check: the bank row could not be read (continuing)', { error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/**
 * The warning before bank rows are booked into a new samlingsverifikat, or
 * null: the rows are linked to a verifikat already posted (which posts
 * nothing), or their one date is not after today. Rows of several dates are
 * the booking's own refusal.
 */
export async function bulkBookDatedAheadWarning(
  ctx: OperationContext,
  body: BulkBookInput,
): Promise<VoucherWarning | null> {
  if (body.existing_journal_entry_id) return null
  const { supabase, companyId, log } = ctx
  try {
    const { data, error } = await supabase
      .from('transactions')
      .select('date')
      .in('id', body.tx_ids)
      .eq('company_id', companyId)
    if (error) throw new Error(error.message)
    const dates = [
      ...new Set(
        ((data ?? []) as Array<{ date?: unknown }>)
          .map((row) => row.date)
          .filter((date): date is string => typeof date === 'string'),
      ),
    ]
    if (dates.length !== 1) return null
    return voucherDatedAheadWarning(dates[0]!)
  } catch (err) {
    log.warn('date-ahead check: the bank rows could not be read (continuing)', {
      txCount: body.tx_ids.length,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}
