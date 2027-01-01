/**
 * What a payment booked outside the categorize doors (a payout of utlägg, a
 * ROT/RUT payout from Skatteverket) needs around the bank rows' duplicate
 * check (./booking-duplicate-guard.ts): the payment as the check reads a row
 * when it has no bank row, and the record of a payment booked past the
 * question.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { actingAuditActor, skipRequestRecord } from '@/lib/bookkeeping/acting-actor'
import type { Logger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'
import type { BookedDuplicateCandidate, BookingTarget } from '@/lib/transactions/booking-duplicate-detection'

/** A payment recorded without a bank row is no row the check can leave out. */
const NO_BANK_ROW = '00000000-0000-0000-0000-000000000000'

/** A payment recorded without its bank row, as the check reads a row. `amount` in kr, signed like a bank row. */
export async function recordedPaymentTarget(
  supabase: SupabaseClient,
  companyId: string,
  payment: { date: string; amount: number; account: string },
): Promise<BookingTarget> {
  // The bank account, so a payment from another one is not taken for this.
  // None, several or unread: every account's rows count, which can only ask
  // once too often.
  // read-error-ignored: an unread account widens the check, it never hides a duplicate
  const { data } = await supabase
    .from('cash_accounts')
    .select('id')
    .eq('company_id', companyId)
    .eq('ledger_account', payment.account)
    .limit(2)
  const accounts = (data ?? []) as Array<{ id: string }>
  return {
    id: NO_BANK_ROW,
    date: payment.date,
    amount: payment.amount,
    currency: 'SEK',
    cash_account_id: accounts.length === 1 ? accounts[0]!.id : null,
    settlement_account: payment.account,
  }
}

/** The payment that was booked past the question, as its audit row names it. */
export interface PaymentBookedPastDuplicate {
  /** `new_state.guard`: a stable contract the behandlingshistorik labels. */
  guard: string
  table_name: string
  record_id: string
  /** The payment in the audit row's English description. */
  label: string
  journal_entry_id: string
  amount: number
  date: string
  account: string
  transaction_id?: string
}

/**
 * Behandlingshistorik (BFNAR 2013:2 punkt 9.16) for a payment booked past the
 * question: which verifikat was named, and by whom. An audit_log row like the
 * other payment guards' (lib/invoices/duplicate-guard-history.ts). Never
 * throws: the payment is posted.
 */
export async function recordPaymentDuplicateBypass(
  { companyId, userId, log }: { companyId: string; userId: string; log: Logger },
  payment: PaymentBookedPastDuplicate,
  dismissed: BookedDuplicateCandidate,
): Promise<void> {
  const failed = (error: Error) =>
    log.error('audit_log insert failed for a payment booked past the duplicate question', error, {
      companyId,
      guard: payment.guard,
      journalEntryId: payment.journal_entry_id,
    })
  const actor = actingAuditActor(userId)
  try {
    const { error } = await createServiceClient()
      .from('audit_log')
      .insert({
        user_id: actor.user_id,
        actor_type: actor.actor_type,
        actor_label: actor.actor_label,
        company_id: companyId,
        action: 'GUARD_BYPASSED',
        table_name: payment.table_name,
        record_id: payment.record_id,
        old_state: null,
        new_state: {
          guard: payment.guard,
          reason: 'force',
          ...(payment.transaction_id ? { transaction_id: payment.transaction_id } : {}),
          payment_amount: payment.amount,
          payment_currency: 'SEK',
          payment_date: payment.date,
          payment_account: payment.account,
          journal_entry_id: payment.journal_entry_id,
          detector_failed: false,
          candidate_count: 1,
          candidates: [
            {
              transaction_id: dismissed.transaction_id,
              date: dismissed.entry_date,
              amount: dismissed.amount,
              match_reason: 'already_booked',
              journal_entry_id: dismissed.journal_entry_id,
              // The verifikat can be in another fiscal year than the one the report reads.
              voucher_label: dismissed.voucher_label || null,
            },
          ],
          ...skipRequestRecord(),
        },
        description: `${payment.label} booked past the duplicate question about voucher ${dismissed.voucher_label || dismissed.journal_entry_id}`,
      })
    if (error) failed(new Error(error.message))
  } catch (err) {
    failed(err as Error)
  }
}
