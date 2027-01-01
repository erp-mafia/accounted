/**
 * Is Skatteverket's ROT/RUT payout in the books already?
 *
 * A payout is often booked before its begäran is settled: from another copy of
 * its bank row, or as a verifikat by hand. Settling the begäran then books the
 * same payout once more. The settle service (./rot-rut-settle.ts) asks the
 * check the bank rows are booked through right before its verifikat, so every
 * door that books a payout through it asks, with the same word past it: force,
 * bound to the verifikat that was seen. A payout in the same deposit as
 * customer payments is booked by match-batch, behind that door's own guard. When it is the same payment, the
 * begäran is linked to that verifikat instead (./rot-rut-link-voucher.ts) and
 * nothing is booked.
 *
 * A check that cannot be read never stops the payout: a person stands at every
 * one of these doors, and the answer says so.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { BookedDuplicateCandidate, BookingTarget } from '@/lib/transactions/booking-duplicate-detection'
import { runBookingDuplicateGuard } from '@/lib/transactions/booking-duplicate-guard'
import { recordedPaymentTarget, recordPaymentDuplicateBypass } from '@/lib/transactions/recorded-payment-duplicate'

/** The caller's word that the verifikat it names is another payment. */
export interface RotRutPayoutDuplicateOverride {
  force?: boolean
  expected_duplicate_journal_entry_id?: string
}

export type RotRutPayoutDuplicateErrorCode = 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' | 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH'

export interface RotRutPayoutDuplicateRefusal {
  ok: false
  kind: 'code'
  code: RotRutPayoutDuplicateErrorCode
  details: Record<string, unknown>
  /** Names the verifikat; absent, the code's own sentence stands. */
  messageSv?: string
  messageEn?: string
}

export type RotRutPayoutDuplicateAnswer =
  /** dismissed: the verifikat an honoured force goes past. unread: the check could not be made. */
  | { ok: true; dismissed: BookedDuplicateCandidate | null; unread: boolean }
  | RotRutPayoutDuplicateRefusal

/** `new_state.guard` of the audit row: a stable contract the behandlingshistorik labels. */
export const ROT_RUT_PAYOUT_DUPLICATE_GUARD = 'rot_rut_payout_duplicate' as const

/** The payout as the check reads a bank row: its own row, or, settled without one, its date, amount and account. */
export async function rotRutPayoutTarget(
  supabase: SupabaseClient,
  companyId: string,
  payout: { paymentDate: string; amount: number; bankAccount: string; bankRow?: BookingTarget },
): Promise<BookingTarget> {
  return payout.bankRow ?? recordedPaymentTarget(supabase, companyId, { date: payout.paymentDate, amount: payout.amount, account: payout.bankAccount })
}

export async function checkRotRutPayoutDuplicate(
  supabase: SupabaseClient,
  { companyId, userId, log }: { companyId: string; userId: string; log: Logger },
  target: BookingTarget,
  { force, expected_duplicate_journal_entry_id }: RotRutPayoutDuplicateOverride = {},
): Promise<RotRutPayoutDuplicateAnswer> {
  const guard = await runBookingDuplicateGuard(
    supabase,
    companyId,
    userId,
    target,
    { force, expected_duplicate_journal_entry_id },
    log,
    // The payout's own record names the verifikat it booked (recordRotRutPayoutDuplicateBypass).
    { recordDismissal: false },
  )
  if (guard.ok) return { ok: true, dismissed: guard.dismissed ?? null, unread: guard.verdict.kind === 'detection_failed' }
  if (guard.code !== 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE') return { ok: false, kind: 'code', code: guard.code, details: guard.details }

  const { candidate } = guard.details
  const voucher = candidate.voucher_label ? `${candidate.voucher_label} ` : ''
  return {
    ok: false,
    kind: 'code',
    code: guard.code,
    details: { candidate },
    messageSv:
      `Utbetalningen från Skatteverket ser redan ut att vara bokförd på verifikat ${voucher}(${candidate.entry_date}). ` +
      'Är det samma betalning: koppla begäran till det verifikatet, så bokförs den inte två gånger. Är det en annan betalning: gör om bokföringen och bekräfta att den ska bokföras ändå.',
    messageEn:
      `The payout from Skatteverket already appears to be booked on voucher ${voucher}(${candidate.entry_date}). ` +
      'If it is the same payment, link the begäran to that voucher so that it is not booked twice. ' +
      'If it is another payment, send force=true with expected_duplicate_journal_entry_id set to details.candidate.journal_entry_id.',
  }
}

/** The behandlingshistorik of a payout booked past the question, on its first begäran. Never throws: the payout is posted. */
export async function recordRotRutPayoutDuplicateBypass(
  ctx: { companyId: string; userId: string; log: Logger },
  payout: { requestId: string; journalEntryId: string; amount: number; paymentDate: string; bankAccount: string; transactionId?: string },
  dismissed: BookedDuplicateCandidate,
): Promise<void> {
  await recordPaymentDuplicateBypass(
    ctx,
    {
      guard: ROT_RUT_PAYOUT_DUPLICATE_GUARD,
      table_name: 'rot_rut_payout_requests',
      record_id: payout.requestId,
      label: 'ROT/RUT payout',
      journal_entry_id: payout.journalEntryId,
      amount: payout.amount,
      date: payout.paymentDate,
      account: payout.bankAccount,
      transaction_id: payout.transactionId,
    },
    dismissed,
  )
}
