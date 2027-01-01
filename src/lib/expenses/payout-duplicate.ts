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
 * That check looks at the days around the transfer. An older verifikat is
 * asked about too, with the same answer and the same word past it, when it has
 * repaid exactly what the claims are owed since the last purchase
 * (expense_payout_already_booked holds the rule). A payout asks once: whoever
 * goes past a verifikat near the transfer is not asked about an older one.
 *
 * A check that cannot be read never stops a person's payout: the answer says
 * so. The debit of a bank payment, which nobody stands at, then waits
 * (./bank-payment-debit.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { roundOre } from '@/lib/money'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { BookedDuplicateCandidate, BookingTarget } from '@/lib/transactions/booking-duplicate-detection'
import { runBookingDuplicateGuard } from '@/lib/transactions/booking-duplicate-guard'
import { recordedPaymentTarget, recordPaymentDuplicateBypass } from '@/lib/transactions/recorded-payment-duplicate'

/** The caller's word that the verifikat it names is another payment. */
export interface PayoutDuplicateOverride {
  force?: boolean
  expected_duplicate_journal_entry_id?: string
}

/** What the payout pays, as an older verifikat is looked for. */
export interface PayoutClaims {
  claim_ids: string[]
  payout_date: string
  /** The ledger account of the bank row the payout books; absent when it is recorded without its row. */
  row_account?: string
}

export type PayoutDuplicateRefusal = Extract<OperationOutcome<never>, { ok: false }>

export type PayoutDuplicateAnswer =
  /** dismissed: the verifikat an honoured force goes past. unread: the check, or a part of it, could not be made. */
  | { ok: true; dismissed: BookedDuplicateCandidate | null; unread: boolean }
  | PayoutDuplicateRefusal

/** `new_state.guard` of the audit row: a stable contract the behandlingshistorik labels. */
export const EXPENSE_PAYOUT_DUPLICATE_GUARD = 'expense_payout_duplicate' as const

/** The transfer of a payout recorded without its bank row, as the check reads a row. */
export function recordedPayoutTarget(
  supabase: SupabaseClient,
  companyId: string,
  payout: { payout_date: string; cash_account: string; total_sek: number },
): Promise<BookingTarget> {
  return recordedPaymentTarget(supabase, companyId, { date: payout.payout_date, amount: -payout.total_sek, account: payout.cash_account })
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

type CheckContext = Pick<OperationContext, 'supabase' | 'companyId' | 'userId'> & { log: Logger }

/** The older verifikat that has repaid the claims, if any; 'unread' when it could not be asked. */
async function findOlderRepayment(ctx: CheckContext, payout: PayoutClaims): Promise<BookedDuplicateCandidate | null | 'unread'> {
  try {
    const { data, error } = await ctx.supabase.rpc('expense_payout_already_booked', {
      p_company_id: ctx.companyId,
      p_claim_ids: payout.claim_ids,
      p_payout_date: payout.payout_date,
      p_cash_account: payout.row_account ?? null,
      p_user_id: ctx.userId,
    })
    if (error) throw error
    const [entry] = (data ?? []) as Array<{
      journal_entry_id: string
      entry_date: string
      voucher_series: string | null
      voucher_number: number | null
      description: string | null
      amount_sek: number | string
    }>
    if (!entry) return null
    return {
      transaction_id: null,
      journal_entry_id: entry.journal_entry_id,
      voucher_label: formatVoucher(entry),
      entry_date: entry.entry_date,
      description: entry.description,
      amount: roundOre(Number(entry.amount_sek)),
      account_number: payout.row_account ?? null,
      currency: null,
      amount_in_currency: null,
      amount_verified: true,
      unverified_reason: null,
      repaid_debt: true,
    }
  } catch (err) {
    ctx.log.warn('the older repayments of a payout could not be read for the duplicate check', err as Error)
    return 'unread'
  }
}

export async function checkPayoutDuplicate(
  ctx: CheckContext,
  target: BookingTarget,
  payout: PayoutClaims,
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
  if (guard.ok) {
    if (guard.dismissed) return { ok: true, dismissed: guard.dismissed, unread: false }
    const older = await findOlderRepayment(ctx, payout)
    if (older && older !== 'unread') return possibleDuplicate(older)
    return { ok: true, dismissed: null, unread: older === 'unread' || guard.verdict.kind === 'detection_failed' }
  }
  if (guard.code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE') return possibleDuplicate(guard.details.candidate)
  const { detected_transaction_id, detected_journal_entry_id } = guard.details
  if (detected_transaction_id || detected_journal_entry_id) return guard
  // Nothing is found near the transfer, so the word is about the older verifikat or about none.
  const unread = guard.details.detection_failed === true
  const older = await findOlderRepayment(ctx, payout)
  if (older === 'unread') return { ...guard, details: { detection_failed: true } }
  if (older && older.journal_entry_id === expected_duplicate_journal_entry_id) return { ok: true, dismissed: older, unread }
  if (unread) return guard
  return { ...guard, details: { ...guard.details, detected_journal_entry_id: older?.journal_entry_id ?? null } }
}

/** The behandlingshistorik of a payout booked past the question. Never throws: the payout is posted. */
export async function recordPayoutDuplicateBypass(
  ctx: { companyId: string; userId: string; log: Logger },
  payout: { batch_id: string; journal_entry_id: string; total_sek: number; payout_date: string; cash_account: string; transaction_id?: string },
  dismissed: BookedDuplicateCandidate,
): Promise<void> {
  await recordPaymentDuplicateBypass(
    ctx,
    {
      guard: EXPENSE_PAYOUT_DUPLICATE_GUARD,
      table_name: 'expense_payout_batches',
      record_id: payout.batch_id,
      label: 'Expense payout',
      journal_entry_id: payout.journal_entry_id,
      amount: payout.total_sek,
      date: payout.payout_date,
      account: payout.cash_account,
      transaction_id: payout.transaction_id,
    },
    dismissed,
  )
}
