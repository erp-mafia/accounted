/**
 * Is the transfer a payout of utlägg books in the books already?
 *
 * A repayment is often booked before its claims are marked paid: its bank row
 * against 2893, or a verifikat by hand. A payout then books the same transfer
 * once more. Every door that books one asks the check the bank rows are
 * booked through (lib/transactions/booking-duplicate-guard.ts), with the same
 * word past it: force, bound to the verifikat that was seen. When it is the
 * same payment, the claims are linked to that verifikat instead
 * (./expense-payout-link.ts) and nothing is booked.
 *
 * A check that cannot be read never stops a person's payout: the answer says
 * so. The debit of a bank payment, which nobody stands at, then waits
 * (./bank-payment-debit.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { actingAuditActor, skipRequestRecord } from '@/lib/bookkeeping/acting-actor'
import type { Logger } from '@/lib/logger'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { createServiceClient } from '@/lib/supabase/server'
import type { BookedDuplicateCandidate, BookingTarget } from '@/lib/transactions/booking-duplicate-detection'
import { runBookingDuplicateGuard } from '@/lib/transactions/booking-duplicate-guard'

/** The caller's word that the verifikat it names is another payment. */
export interface PayoutDuplicateOverride {
  force?: boolean
  expected_duplicate_journal_entry_id?: string
}

export type PayoutDuplicateRefusal = Extract<OperationOutcome<never>, { ok: false }>

export type PayoutDuplicateAnswer =
  /** dismissed: the verifikat an honoured force goes past. unread: the check could not be made. */
  | { ok: true; dismissed: BookedDuplicateCandidate | null; unread: boolean }
  | PayoutDuplicateRefusal

/** `new_state.guard` of the audit row: a stable contract the behandlingshistorik labels. */
export const EXPENSE_PAYOUT_DUPLICATE_GUARD = 'expense_payout_duplicate' as const

/** A payout recorded without a bank row is no row the check can leave out. */
const NO_BANK_ROW = '00000000-0000-0000-0000-000000000000'

/** The transfer of a payout recorded without its bank row, as the check reads a row. */
export async function recordedPayoutTarget(
  supabase: SupabaseClient,
  companyId: string,
  payout: { payout_date: string; cash_account: string; total_sek: number },
): Promise<BookingTarget> {
  // The bank account, so a payment from another one is not taken for this.
  // None, several or unread: every account's rows count, which can only ask
  // once too often.
  // read-error-ignored: an unread account widens the check, it never hides a duplicate
  const { data } = await supabase
    .from('cash_accounts')
    .select('id')
    .eq('company_id', companyId)
    .eq('ledger_account', payout.cash_account)
    .limit(2)
  const accounts = (data ?? []) as Array<{ id: string }>
  return {
    id: NO_BANK_ROW,
    date: payout.payout_date,
    amount: -payout.total_sek,
    currency: 'SEK',
    cash_account_id: accounts.length === 1 ? accounts[0]!.id : null,
    settlement_account: payout.cash_account,
  }
}

function possibleDuplicate(candidate: BookedDuplicateCandidate): PayoutDuplicateRefusal {
  const voucher = candidate.voucher_label ? `${candidate.voucher_label} ` : ''
  return {
    ok: false,
    code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
    details: { candidate },
    messageSv:
      `Utbetalningen ser redan ut att vara bokförd på verifikat ${voucher}(${candidate.entry_date}). ` +
      'Är det samma betalning: koppla utläggen till det verifikatet, så bokförs den inte två gånger. Är det en annan betalning: gör om utbetalningen och bekräfta att den ska bokföras ändå.',
    messageEn:
      `The payout already appears to be booked on voucher ${voucher}(${candidate.entry_date}). ` +
      'If it is the same payment, link the expense claims to that voucher so that it is not booked twice. ' +
      'If it is another payment, send force=true with expected_duplicate_journal_entry_id set to details.candidate.journal_entry_id.',
  }
}

export async function checkPayoutDuplicate(
  ctx: Pick<OperationContext, 'supabase' | 'companyId' | 'userId'> & { log: Logger },
  target: BookingTarget,
  { force, expected_duplicate_journal_entry_id }: PayoutDuplicateOverride = {},
): Promise<PayoutDuplicateAnswer> {
  const guard = await runBookingDuplicateGuard(
    ctx.supabase,
    ctx.companyId,
    ctx.userId,
    target,
    { force, expected_duplicate_journal_entry_id },
    ctx.log,
    // The payout's own record names the verifikat it booked (recordPayoutDuplicateBypass).
    { recordDismissal: false },
  )
  if (guard.ok) return { ok: true, dismissed: guard.dismissed ?? null, unread: guard.verdict.kind === 'detection_failed' }
  if (guard.code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE') return possibleDuplicate(guard.details.candidate)
  return guard
}

/**
 * Behandlingshistorik (BFNAR 2013:2 punkt 9.16) for a payout booked past the
 * question: which verifikat was named, and by whom. An audit_log row like the
 * other payment guards' (lib/invoices/duplicate-guard-history.ts). Never
 * throws: the payout is posted.
 */
export async function recordPayoutDuplicateBypass(
  { companyId, userId, log }: { companyId: string; userId: string; log: Logger },
  payout: { batch_id: string; journal_entry_id: string; total_sek: number; payout_date: string; cash_account: string; transaction_id?: string },
  dismissed: BookedDuplicateCandidate,
): Promise<void> {
  const failed = (error: Error) =>
    log.error('audit_log insert failed for a payout booked past the duplicate question', error, { companyId, journalEntryId: payout.journal_entry_id })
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
        table_name: 'expense_payout_batches',
        record_id: payout.batch_id,
        old_state: null,
        new_state: {
          guard: EXPENSE_PAYOUT_DUPLICATE_GUARD,
          reason: 'force',
          ...(payout.transaction_id ? { transaction_id: payout.transaction_id } : {}),
          payment_amount: payout.total_sek,
          payment_currency: 'SEK',
          payment_date: payout.payout_date,
          payment_account: payout.cash_account,
          journal_entry_id: payout.journal_entry_id,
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
        description: `Expense payout booked past the duplicate question about voucher ${dismissed.voucher_label || dismissed.journal_entry_id}`,
      })
    if (error) failed(new Error(error.message))
  } catch (err) {
    failed(err as Error)
  }
}
