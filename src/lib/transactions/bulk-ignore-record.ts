/**
 * The record of bank rows ignored, or restored, many at a time: one audit_log
 * row per press, with who, when, how many rows, what they add up to and which
 * rows they were. The behandlingshistorik reads it (bulkIgnoreAuditEvent in
 * lib/reports/behandlingshistorik.ts), so a list that suddenly got shorter
 * can be explained by the person whose list it is.
 *
 * One row ignored on its own is recorded as a decision instead
 * (lib/transactions/ignore.ts, suggestion_log); a bulk press is no verdict on
 * what each row was offered, so it writes none. Bank rows set aside as copies
 * of another channel's rows have their own record
 * (lib/transactions/channel-twins.ts).
 *
 * Written with the service role: audit_log has no INSERT policy, so the
 * caller's session client is refused. The service role decides nothing here:
 * the rows are the ones the caller's own client has just changed, under RLS
 * for a session and behind the door's membership check for a key.
 *
 * Ids, dates and sums only, never a bank row's text: audit_log cannot be
 * erased.
 */
import { getActor } from '@/lib/bookkeeping/actor-context'
import { createLogger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'
import { sumBankRows, type BankRowSum } from '@/lib/transactions/bank-row-sums'

const log = createLogger('transactions/bulk-ignore-record')

/**
 * Why the rows were picked, and what `bulk_date` means for each:
 *   - previous_system: booked in the previous system; the last day its books cover.
 *   - books_start: from before the books start here; the first day booked here.
 *   - before_date: one bank account's rows before a chosen date; that date.
 */
export type BulkIgnoreReason = 'previous_system' | 'books_start' | 'before_date'

/** A bank row as the write answers it. */
export interface BulkIgnoredRow {
  id: string
  date: string
  amount: number | string
  currency: string | null
}

/** What a door says about its press; the rows come from the write itself. */
export interface BulkIgnorePress {
  /** The person who pressed or approved; for a key, the person it acts for. */
  userId: string
  reason: BulkIgnoreReason
  date: string
  /** The one bank account the press was narrowed to, when it was. */
  cashAccountId?: string
  /** The agent, key or job that proposed the press, when a proposal carried it: the approver alone would hide it. */
  proposedBy?: BulkIgnoreProposer
}

/** Who staged the proposal, as its pending_operations row names them. */
export interface BulkIgnoreProposer {
  pending_operation_id: string
  /** The person the agent acted for: not always the one who approved. */
  user_id: string
  actor_type: string
  actor_label: string | null
}

/** audit_log.new_state of the record. `bulk_reason` is what tells it from a trigger's row about one bank row. */
export interface BulkIgnoreState {
  is_ignored: boolean
  bulk_reason: BulkIgnoreReason
  bulk_date: string
  cash_account_id: string | null
  row_count: number
  first_date: string
  last_date: string
  sums: BankRowSum[]
  transaction_ids: string[]
  proposed_by?: BulkIgnoreProposer
}

/**
 * Record one press over the rows it changed; nothing for a press that changed
 * none. Never throws: the rows are changed, and a failed record must not
 * answer as a failed press. It is logged at error level with who pressed and
 * the row ids, so a missing record is alertable and can be written afterwards.
 */
export async function recordBulkIgnore(
  companyId: string,
  press: BulkIgnorePress,
  ignored: boolean,
  rows: readonly BulkIgnoredRow[],
): Promise<void> {
  if (rows.length === 0) return
  const context = {
    companyId,
    userId: press.userId,
    reason: press.reason,
    date: press.date,
    ignored,
    count: rows.length,
    transactionIds: rows.map((row) => row.id),
  }
  try {
    const dates = rows.map((row) => row.date).sort()
    const state: BulkIgnoreState = {
      is_ignored: ignored,
      bulk_reason: press.reason,
      bulk_date: press.date,
      cash_account_id: press.cashAccountId ?? null,
      row_count: rows.length,
      first_date: dates[0],
      last_date: dates[dates.length - 1],
      sums: sumBankRows(rows),
      transaction_ids: context.transactionIds,
      ...(press.proposedBy ? { proposed_by: press.proposedBy } : {}),
    }
    const actor = getActor()
    const { error } = await createServiceClient()
      .from('audit_log')
      .insert({
        user_id: press.userId,
        company_id: companyId,
        action: 'UPDATE',
        table_name: 'transactions',
        record_id: null,
        actor_id: press.userId,
        actor_type: actor?.type ?? 'user',
        // A person is named by user_id alone: their label on the approval door is an e-mail.
        actor_label: actor && actor.type !== 'user' ? actor.label ?? null : null,
        old_state: { is_ignored: !ignored },
        new_state: state,
        description: `${ignored ? 'Ignored' : 'Restored'} ${rows.length} bank rows at once (${press.reason}, ${press.date})`,
      })
    if (!error) return
    log.error('audit_log insert failed for a bulk ignore', new Error(error.message ?? 'insert failed'), {
      ...context,
      code: error.code,
    })
  } catch (err) {
    log.error('audit_log insert threw for a bulk ignore', err as Error, context)
  }
}
