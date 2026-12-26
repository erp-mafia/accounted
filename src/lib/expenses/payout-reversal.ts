/**
 * After the storno of a payout of utlägg (source_type expense_payout), or of a
 * correction of one: the claims it paid are unpaid again, so they can be paid
 * out in a new payout, put on a payslip or removed.
 *
 * reverseEntry() (lib/bookkeeping/engine.ts) runs it through the reversal hook
 * list (lib/composition/reversal-hooks.ts). A rättelse of a payout runs no
 * hooks: the claims stay paid, by the corrected verifikat.
 *
 * The rule is the database's (reopen_expense_payout_claims, migration
 * 20261226150000), shared with Radera verifikat on the payout: no claim is
 * reopened while a verifikat of the payout stands. A claim that a bank payment
 * paid stays held by that payment while it is open, so it is not paid a second
 * time (lib/salary/expense-claim-payout-state.ts).
 *
 * Kept free of engine imports so the engine can reach it through the
 * composition seam without a cycle.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'

const log = createLogger('expenses/payout-reversal')

/**
 * Registers the payout's claims again. `payout` is the verifikat the payout
 * was booked with, which names it in source_id; for the storno of a
 * correction, the verifikat it corrects. Never throws: the storno stands
 * either way, so a failure is logged instead.
 */
export async function reopenExpenseClaimsAfterPayoutReversal(
  supabase: SupabaseClient,
  companyId: string,
  payout: { readonly id: string; readonly source_id?: string | null },
): Promise<void> {
  if (!payout.source_id) return
  const { error } = await supabase.rpc('reopen_expense_payout_claims', {
    p_company_id: companyId,
    p_batch_id: payout.source_id,
  })
  if (error) {
    log.error('expense claims still read paid after the storno of their payout', error as unknown as Error, {
      companyId,
      journalEntryId: payout.id,
      payoutBatchId: payout.source_id,
    })
  }
}
